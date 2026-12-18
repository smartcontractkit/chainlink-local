// `startSvmFork()`: a Surfnet that forks live Solana devnet or mainnet-beta and runs the live CCIP programs: the
// CCIP 2.0 lanes, with the CommitteeVerifier taken over by local signers, and the CCIP 1.6 lanes, with the 1.6
// OffRamp's OCR3 signers taken over, so that messages the local committee signs execute.
//
// Everything specific to a cluster (endpoint, chain selectors, its EVM chains) is in this file. Which CCIP version
// each chain's lane runs, in each direction, is read from the live accounts when the fork starts. `SvmForkLanes`
// routes each call to the 2.0 or the 1.6 implementation by the EVM chain it names.

import { createHash } from "node:crypto";
import anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, type Connection, type Keypair } from "@solana/web3.js";
import { resolveArtifacts } from "./artifacts.ts";
import { SEEDS, pda, selectorSeed } from "./constants.ts";
import { ForkTokens, ForkTokens16 } from "./forkTokens.ts";
import { Local } from "./local.ts";
import type { DeliverEncodedOptions, DeliverOptions, DeliverResult, RetryOptions, RetryResult, SvmLocal } from "./local.ts";
import { Local16, type EvmToSvmMessage } from "./local16.ts";
import { CCIP_PROGRAMS, CCIP_PROGRAMS_1_6 } from "./programs.ts";
import { rememberDeliveredToSolana } from "./route.ts";
import { SvmRuntime } from "./runtime.ts";
import { Sender16 } from "./send16.ts";
import { Sender20 } from "./send20.ts";
import type { SentMessagesOptions, SvmSendInstructionOptions, SvmSendOptions, SvmSentMessage } from "./send.ts";
import { addressOf, sortedCommittee } from "./signatures.ts";
import type { BurnMintToken, LinkTokenOptions } from "./tokens.ts";
import { COMMITTEE_SIZE, COMMITTEE_THRESHOLD, loadPrograms, type AnchorProgram } from "./trust.ts";
import { COMMIT_CONFIG_DIGEST, EXECUTION_CONFIG_DIGEST, F_1_6, committee16, loadPrograms16, type CcipPrograms16 } from "./trust16.ts";

const { BN } = anchor;

export type SvmCluster = "devnet" | "mainnet-beta";

export interface SvmForkOptions {
  cluster: SvmCluster;
  /**
   * Endpoint of the cluster to fork. Default: the `SOLANA_DEVNET_RPC_URL` / `SOLANA_MAINNET_RPC_URL` environment
   * variable when set, else the cluster's public endpoint (rate limited: use your own for repeated runs).
   */
  rpcUrl?: string;
}

/** An EVM chain that can have a live lane to the cluster. */
interface ForkChain {
  chain: string;
  selector: bigint;
}

type LaneVersion = "2.0" | "1.6";

/** The CCIP versions the live programs run for one EVM chain, 2.0 first; an empty list is no lane in that direction. */
interface ForkLane extends ForkChain {
  /** EVM -> Solana: the OffRamps with an enabled source config for the chain (2.0 also needs the verifier's config). */
  toSolana: LaneVersion[];
  /** Solana -> EVM: the Router's destination configs for the chain whose FeeQuoter config is enabled. */
  fromSolana: LaneVersion[];
}

/** The EVM chains of each cluster. The first is the default of `deliver` and `send`. */
const CLUSTERS = {
  devnet: {
    publicRpcUrl: "https://api.devnet.solana.com",
    rpcUrlEnv: "SOLANA_DEVNET_RPC_URL",
    chainSelector: 16423721717087811551n,
    chains: [
      { chain: "Ethereum Sepolia", selector: 16015286601757825753n },
      { chain: "Arbitrum Sepolia", selector: 3478487238524512106n },
      { chain: "Base Sepolia", selector: 10344971235874465080n },
      { chain: "BNB Chain testnet", selector: 13264668187771770619n },
    ],
  },
  "mainnet-beta": {
    publicRpcUrl: "https://api.mainnet-beta.solana.com",
    rpcUrlEnv: "SOLANA_MAINNET_RPC_URL",
    chainSelector: 124615329519749607n,
    chains: [
      { chain: "Ethereum", selector: 5009297550715157269n },
      { chain: "Arbitrum", selector: 4949039107694359620n },
      { chain: "Base", selector: 15971525489660198786n },
      { chain: "BNB Chain", selector: 11344663589394136015n },
    ],
  },
} as const satisfies Record<SvmCluster, { publicRpcUrl: string; rpcUrlEnv: string; chainSelector: bigint; chains: readonly ForkChain[] }>;

/** Byte offset of the owner in the CommitteeVerifier `Config` account: 8-byte discriminator + 3 bytes of state. */
const COMMITTEE_VERIFIER_OWNER_OFFSET = 11;
/** Byte offset of the owner in the 1.6 OffRamp `Config` account. */
const OFFRAMP_16_OWNER_OFFSET = 40;
const CLOCK_SYSVAR = new PublicKey("SysvarC1ock11111111111111111111111111111111");

/**
 * Version of a deployed CCIP OffRamp: calls its `type_version` instruction (returns "<name> <semver>" as return data;
 * 2.x takes the Clock sysvar as an account, 1.6 no account) in a simulation, so nothing is sent. Undefined when no
 * program answers.
 */
async function readOffRampVersion(runtime: SvmRuntime, endpoint: string, offRamp: PublicKey): Promise<string | undefined> {
  const { connection, payer } = runtime;
  try {
    for (const keys of [[{ pubkey: CLOCK_SYSVAR, isSigner: false, isWritable: false }], []]) {
      const transaction = new Transaction({
        feePayer: payer.publicKey,
        recentBlockhash: (await connection.getLatestBlockhash()).blockhash,
      }).add(
        new TransactionInstruction({
          programId: offRamp,
          keys,
          data: createHash("sha256").update("global:type_version").digest().subarray(0, 8),
        }),
      );
      transaction.sign(payer);
      const { value } = await connection.simulateTransaction(transaction);
      // Borsh string: u32 length, then UTF-8.
      const data = value.returnData ? Buffer.from(value.returnData.data[0], "base64") : undefined;
      if (data && data.length >= 4) return data.subarray(4, 4 + data.readUInt32LE(0)).toString("utf8");
    }
  } catch (error) {
    throw new Error(`startSvmFork: could not read the OffRamp ${offRamp.toBase58()} through ${endpoint}: ${(error as Error).message}`);
  }
  return undefined;
}

/**
 * Booting a forking Surfnet blocks the process (synchronously, for minutes) when the remote does not answer, so an
 * unreachable endpoint is detected first with one cheap request and a short timeout.
 */
async function assertReachable(rpcUrl: string, endpoint: string): Promise<void> {
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json()) as { error?: unknown };
    if (!response.ok || body.error) throw new Error(`HTTP ${response.status} ${JSON.stringify(body.error ?? "")}`);
  } catch (error) {
    throw new Error(`startSvmFork: the Solana RPC endpoint ${endpoint} is unreachable or refused the request: ${(error as Error).message}`);
  }
}

/**
 * The CCIP versions of each chain's live lanes, from the accounts the programs check: EVM -> Solana runs on an OffRamp
 * whose source config for the chain is enabled (on 2.0 the CommitteeVerifier also needs the chain's config); Solana ->
 * EVM on a version the Router has a destination config for and the FeeQuoter has the chain enabled on (the 2.0 send
 * reads the FeeQuoter's `dest_chain_v2`, the 1.6 send its `dest_chain`). `programs16` is undefined when the cluster
 * has no 1.6 OffRamp. Exported for its tests.
 */
export async function readLanes(
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  chains: readonly ForkChain[],
  programs: Pick<ReturnType<typeof loadPrograms>, "offRamp" | "feeQuoter">,
  programs16: Pick<CcipPrograms16, "offRamp"> | undefined,
): Promise<ForkLane[]> {
  const offRamp = new PublicKey(CCIP_PROGRAMS.ccip_offramp);
  const offRamp16 = new PublicKey(CCIP_PROGRAMS_1_6.ccip_offramp);
  const verifier = new PublicKey(CCIP_PROGRAMS.committee_verifier);
  const router = new PublicKey(CCIP_PROGRAMS.ccip_router);
  const feeQuoter = new PublicKey(CCIP_PROGRAMS.fee_quoter);
  const lanes: ForkLane[] = [];
  for (const chain of chains) {
    const seed = selectorSeed(chain.selector);
    const [source, verifierConfig, source16, destination, destination16, fees, fees16] = await connection.getMultipleAccountsInfo([
      pda([Buffer.from(SEEDS.sourceChain), seed], offRamp),
      pda([Buffer.from(SEEDS.remoteChain), seed], verifier),
      pda([Buffer.from(SEEDS.sourceChain), seed], offRamp16),
      pda([Buffer.from("dest_chain_state_v2"), seed], router),
      pda([Buffer.from("dest_chain_state"), seed], router),
      pda([Buffer.from("dest_chain_v2"), seed], feeQuoter),
      pda([Buffer.from("dest_chain"), seed], feeQuoter),
    ]);
    const enabled = (program: AnchorProgram, account: string, info: { data: Buffer } | null) =>
      info !== null && program.coder.accounts.decode(account, info.data).config.isEnabled === true;
    const toSolana: LaneVersion[] = [];
    const fromSolana: LaneVersion[] = [];
    if (verifierConfig && enabled(programs.offRamp, "sourceChain", source)) toSolana.push("2.0");
    if (programs16 && enabled(programs16.offRamp, "sourceChain", source16)) toSolana.push("1.6");
    // One FeeQuoter program serves both versions; the 2.0 IDL decodes both of its destination accounts.
    if (destination && enabled(programs.feeQuoter, "destChainV2", fees)) fromSolana.push("2.0");
    if (programs16 && destination16 && enabled(programs.feeQuoter, "destChain", fees16)) fromSolana.push("1.6");
    lanes.push({ ...chain, toSolana, fromSolana });
  }
  return lanes;
}

/** A fork: an {@link SvmLocal} that also serves the cluster's CCIP 1.6 lanes. */
export interface SvmFork extends SvmLocal {
  /**
   * Runs a CCIP 1.6 message as its EVM OnRamp emitted it (`CCIPMessageSent`) through the live 1.6 OffRamp: commits a
   * one-message root with the live onRamp, the message's id and sequence number, and executes it with the compute
   * units of its `extraArgs`. Recorded like a `deliver`, so `retry(messageId)` works. The live 1.6 OffRamp must have the
   * message's source chain enabled, and the sequence number must be the one it expects next. A CCIP 2.0 message (an
   * `encodedMessage`) runs with `deliverEncoded`.
   */
  deliverEvmMessage(message: EvmToSvmMessage): Promise<DeliverResult>;
}

/**
 * Forks `cluster` and returns it as an {@link SvmFork} that runs the live CCIP programs, on the lanes to and from its
 * EVM chains (Ethereum Sepolia, Arbitrum Sepolia, Base Sepolia and BNB Chain testnet on devnet; Ethereum, Arbitrum,
 * Base and BNB Chain on mainnet-beta). Which CCIP version each lane runs is read from the live accounts when the fork
 * starts, per direction: to Solana, CCIP 2.0 when the 2.0 OffRamp has the chain enabled, else 1.6; from Solana, CCIP
 * 2.0 when the Router has a 2.0 destination config for the chain and the FeeQuoter has its 2.0 config enabled, else
 * 1.6 on the same terms.
 *
 * Nothing is deployed or initialised: the programs are the cluster's own, with their live configuration (including
 * the live source-chain configs of the OffRamps and an uncursed RMN Remote). The one change is the trust anchor. To
 * make a message executable without the live committee, the fork takes over the signers: it rewrites the owner of the
 * CommitteeVerifier `Config` (2.0) and of the 1.6 OffRamp `Config` to the local payer, then calls the programs' own
 * `set_signer_config` (for every CCIP 2.0 source chain, whose config is first topped up to the fork's rent minimum) and
 * `set_ocr_config` to install the local committee. This only changes the fork's own state; the cluster is never
 * written to.
 *
 * `deliver` and `deliverEncoded` work as on `startSvmLocal`, with the cluster's chain selector as destination. The
 * source is `sourceChainSelector`, by default the first chain above; a chain whose lane runs CCIP 1.6 runs the message
 * through the 1.6 OffRamp (`commit`, then `execute`), and `retry(messageId)` follows the lane the message was delivered
 * on. A message must come from the onRamp the live OffRamp holds for that chain. `deliverEvmMessage` delivers a message
 * as an EVM OnRamp emitted it. A selector that is not one of the cluster's lanes throws and lists the supported chains.
 * Deploy your own receiver with `deployProgram`: the cluster does not have it.
 *
 * `send` goes through the live Router to `destChainSelector` (default: the first chain above), with the live FeeQuoter
 * and Router configuration untouched (no send setup runs), and the fee in native SOL. A 1.6 send is out-of-order, as the
 * live destination configs require (nonce 0); a 2.0 send uses the live default executor. Tokens are the cluster's live
 * mints only (classic SPL Token or Token-2022, e.g. CCIP-BnM on devnet): `send({ token })` needs the mint in the live
 * token admin registry with a pool chain config for the chain, and burns through the live pool. `mintTokens` and
 * `createTokenAccount` write the wallet's token account with the `surfnet_setTokenAccount` cheatcode, the one
 * cheatcode that is not the trust anchor: the cluster has no faucet, and only the pool can mint. `createBurnMintToken`,
 * `linkToken` and `linkedMint` throw, and so does `deliver({ token })` (a live pool has no index from an EVM token to
 * its mint): use `routeForkToSvm`, `deliverEncoded` or `deliverEvmMessage` for tokens that arrive.
 *
 * Throws if the cluster is unreachable or its CCIP 2.0 OffRamp is not 2.x.
 */
export async function startSvmFork(options: SvmForkOptions): Promise<SvmFork> {
  const cluster = CLUSTERS[options.cluster];
  if (!cluster) throw new Error(`startSvmFork: cluster must be "devnet" or "mainnet-beta", got ${JSON.stringify(options.cluster)}`);
  const rpcUrl = options.rpcUrl ?? (process.env[cluster.rpcUrlEnv] || cluster.publicRpcUrl);
  // Only the origin is named in errors: provider endpoints often carry an API key in the path or query.
  const endpoint = new URL(rpcUrl).origin;
  const defaultChain = cluster.chains[0];

  await assertReachable(rpcUrl, endpoint);
  const bundleDir = await resolveArtifacts();
  const runtime = SvmRuntime.startFork(rpcUrl);
  try {
    const version = await readOffRampVersion(runtime, endpoint, new PublicKey(CCIP_PROGRAMS.ccip_offramp));
    if (!version) {
      throw new Error(`startSvmFork: no CCIP OffRamp answered \`type_version\` at ${CCIP_PROGRAMS.ccip_offramp} through ${endpoint}`);
    }
    if (!/ 2\.\d+\.\d+/.test(version)) {
      throw new Error(`startSvmFork: the ${options.cluster} OffRamp reports "${version}"; only CCIP 2.x forks are supported`);
    }
    const programs = loadPrograms(runtime, bundleDir);
    // The CCIP 1.6 OffRamp serves the 1.6 lanes. A cluster whose 1.6 OffRamp is not 1.6.x only has 2.0 lanes.
    const version16 = await readOffRampVersion(runtime, endpoint, new PublicKey(CCIP_PROGRAMS_1_6.ccip_offramp));
    const programs16 = version16 && / 1\.6\.\d+/.test(version16) ? loadPrograms16(runtime, await resolveArtifacts({ ccipVersion: "1.6" })) : undefined;
    const lanes = await readLanes(runtime.connection, cluster.chains, programs, programs16);

    await takeOverCommitteeVerifier(
      runtime,
      programs,
      lanes.filter((lane) => lane.toSolana.includes("2.0")).map((lane) => lane.selector),
    );
    const tokens = new ForkTokens({
      runtime,
      router: programs.router,
      routerId: new PublicKey(CCIP_PROGRAMS.ccip_router),
      destChainSelector: defaultChain.selector,
      cluster: options.cluster,
    });
    const sender = await Sender20.createFork(runtime, programs, bundleDir, tokens, defaultChain.selector);
    const local20 = new Local(runtime, bundleDir, programs, tokens, sender, {
      chainSelector: cluster.chainSelector,
      defaultSourceChainSelector: defaultChain.selector,
    });

    let local16: Local16 | undefined;
    if (programs16) {
      await takeOverOffRamp16(runtime, programs16);
      const tokens16 = new ForkTokens16({
        runtime,
        router: programs.router,
        routerId: new PublicKey(CCIP_PROGRAMS.ccip_router),
        destChainSelector: (lanes.find((lane) => lane.fromSolana.includes("1.6")) ?? defaultChain).selector,
        cluster: options.cluster,
      });
      // The LINK mint the live Router and FeeQuoter validate every send against.
      const { linkTokenMint } = await programs16.router.account.config.fetch(pda([Buffer.from(SEEDS.config)], new PublicKey(CCIP_PROGRAMS_1_6.ccip_router)));
      const sender16 = await Sender16.createFork(runtime, programs16, tokens16, linkTokenMint);
      local16 = new Local16(runtime, programs16, tokens16, sender16, { chainSelector: cluster.chainSelector, fork: true });
    }
    return new SvmForkLanes(local20, local16, options.cluster, lanes);
  } catch (error) {
    runtime.stop();
    throw error;
  }
}

/** The 2.0 and 1.6 lanes of one fork behind one {@link SvmLocal}: each call goes to the lane of the EVM chain it names. */
class SvmForkLanes implements SvmFork {
  readonly ccipVersion = "2.0" as const;
  readonly connection: Connection;
  readonly payer: Keypair;
  readonly ccip: SvmLocal["ccip"];
  /** Solana message ids that were delivered through the 1.6 lanes, for `retry`. */
  private readonly delivered16 = new Set<string>();

  private readonly local20: Local;
  private readonly local16: Local16 | undefined;
  private readonly cluster: SvmCluster;
  private readonly lanes: readonly ForkLane[];

  constructor(local20: Local, local16: Local16 | undefined, cluster: SvmCluster, lanes: readonly ForkLane[]) {
    this.local20 = local20;
    this.local16 = local16;
    this.cluster = cluster;
    this.lanes = lanes;
    this.connection = local20.connection;
    this.payer = local20.payer;
    this.ccip = local20.ccip;
  }

  deployProgram(soPath: string, programId: PublicKey | string): Promise<void> {
    return this.local20.deployProgram(soPath, programId);
  }

  createBurnMintToken(options?: { decimals?: number }): Promise<BurnMintToken> {
    return this.local20.createBurnMintToken(options);
  }

  linkToken(token: { mint: PublicKey }, options: LinkTokenOptions): Promise<void> {
    return this.local20.linkToken(token, options);
  }

  linkedMint(evmToken: string): PublicKey | undefined {
    return this.local20.linkedMint(evmToken);
  }

  createTokenAccount(mint: PublicKey, owner: PublicKey): Promise<PublicKey> {
    return this.local20.createTokenAccount(mint, owner);
  }

  tokenBalance(mint: PublicKey, owner: PublicKey): Promise<bigint> {
    return this.local20.tokenBalance(mint, owner);
  }

  mintTokens(mint: PublicKey, owner: PublicKey, amount: bigint): Promise<PublicKey> {
    return this.local20.mintTokens(mint, owner, amount);
  }

  async deliver(options: DeliverOptions): Promise<DeliverResult> {
    const { lane, version } = this.laneOf(options.sourceChainSelector ?? this.lanes[0].selector, "toSolana", "deliver");
    if (version === "2.0") return this.local20.deliver({ ...options, sourceChainSelector: lane.selector });
    const result = await this.lanes16("deliver").deliver({ ...options, sourceChainSelector: lane.selector });
    this.delivered16.add(result.messageId);
    return result;
  }

  deliverEncoded(encodedMessage: Uint8Array, options?: DeliverEncodedOptions): Promise<DeliverResult> {
    return this.local20.deliverEncoded(encodedMessage, options);
  }

  async deliverEvmMessage(message: EvmToSvmMessage): Promise<DeliverResult> {
    const { lane } = this.laneOf(message.sourceChainSelector, "toSolana", "deliverEvmMessage");
    if (!lane.toSolana.includes("1.6")) {
      throw new Error(
        `deliverEvmMessage: the live CCIP 1.6 OffRamp has no lane from ${lane.chain}, which runs CCIP 2.0; deliver its messages with deliverEncoded`,
      );
    }
    const result = await this.lanes16("deliverEvmMessage").deliverEvmMessage(message);
    this.delivered16.add(result.messageId);
    // The Solana id is the OnRamp's id, so `retryToSvm(svm, message.messageId)` finds it.
    rememberDeliveredToSolana(this, message.messageId, result.messageId);
    return result;
  }

  async retry(messageId: string, options?: RetryOptions): Promise<RetryResult> {
    return this.delivered16.has(messageId) ? this.lanes16("retry").retry(messageId, options) : this.local20.retry(messageId, options);
  }

  async send(options: SvmSendOptions): Promise<SvmSentMessage> {
    const { lane, version } = this.laneOf(options.destChainSelector ?? this.lanes[0].selector, "fromSolana", "send");
    const send = { ...options, destChainSelector: lane.selector };
    return version === "2.0" ? this.local20.send(send) : this.lanes16("send").send(send);
  }

  async sendInstruction(options: SvmSendInstructionOptions): Promise<TransactionInstruction> {
    const { lane, version } = this.laneOf(options.destChainSelector ?? this.lanes[0].selector, "fromSolana", "sendInstruction");
    const send = { ...options, destChainSelector: lane.selector };
    return version === "2.0" ? this.local20.sendInstruction(send) : this.lanes16("sendInstruction").sendInstruction(send);
  }

  /** The messages of both lanes: the Router's transactions are read once per lane, then ordered by slot. */
  async sentMessages(options?: SentMessagesOptions): Promise<SvmSentMessage[]> {
    const lists = [await this.local20.sentMessages(options), ...(this.local16 ? [await this.local16.sentMessages(options)] : [])];
    const messages = lists.flat();
    if (lists.filter((list) => list.length > 0).length < 2) return messages;
    const slots = new Map<string, number>();
    for (const { signature } of messages) {
      slots.set(signature, (await this.connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))?.slot ?? 0);
    }
    return messages.sort((a, b) => slots.get(a.signature)! - slots.get(b.signature)!);
  }

  sendAndConfirm(transaction: Transaction, signers?: Keypair[]): Promise<string> {
    return this.local20.sendAndConfirm(transaction, signers);
  }

  stop(): void {
    this.local20.stop();
  }

  /** The lane of `selector` in `direction`, and the version it runs: 2.0 when the live programs have both. */
  private laneOf(selector: bigint, direction: "toSolana" | "fromSolana", action: string): { lane: ForkLane; version: LaneVersion } {
    const lane = this.lanes.find((candidate) => candidate.selector === selector);
    if (!lane || lane[direction].length === 0) {
      const supported = this.lanes
        .filter((candidate) => candidate[direction].length > 0)
        .map((candidate) => `${candidate.chain} (${candidate.selector}, CCIP ${candidate[direction][0]})`)
        .join(", ");
      const way = direction === "toSolana" ? "to" : "from";
      throw new Error(`${action}: chain selector ${selector} has no lane ${way} the ${this.cluster} fork; supported chains: ${supported}`);
    }
    return { lane, version: lane[direction][0] };
  }

  private lanes16(action: string): Local16 {
    if (!this.local16) throw new Error(`${action}: this fork has no CCIP 1.6 lanes`);
    return this.local16;
  }
}

/** Makes the local payer the CommitteeVerifier's owner and the local committee its signers for each source chain. */
async function takeOverCommitteeVerifier(
  runtime: SvmRuntime,
  programs: ReturnType<typeof loadPrograms>,
  sourceChainSelectors: bigint[],
): Promise<void> {
  const verifier = new PublicKey(CCIP_PROGRAMS.committee_verifier);
  const config = pda([Buffer.from(SEEDS.config)], verifier);
  const account = await runtime.connection.getAccountInfo(config);
  if (!account) throw new Error(`startSvmFork: the CommitteeVerifier config ${config.toBase58()} does not exist on the cluster`);

  const liveOwner: PublicKey = programs.committeeVerifier.coder.accounts.decode("config", account.data).owner;
  const data = Buffer.from(account.data);
  if (!data.subarray(COMMITTEE_VERIFIER_OWNER_OFFSET, COMMITTEE_VERIFIER_OWNER_OFFSET + 32).equals(liveOwner.toBuffer())) {
    throw new Error("startSvmFork: the CommitteeVerifier config layout differs from the pinned IDL (owner is not at byte 11)");
  }
  runtime.payer.publicKey.toBuffer().copy(data, COMMITTEE_VERIFIER_OWNER_OFFSET);
  await runtime.setAccount(config, { data });

  const signers = sortedCommittee(COMMITTEE_SIZE).map((key) => Array.from(Buffer.from(addressOf(key).slice(2), "hex")));
  for (const sourceChainSelector of sourceChainSelectors) {
    const remoteChainConfig = pda([Buffer.from(SEEDS.remoteChain), selectorSeed(sourceChainSelector)], verifier);
    // A live account can hold the cluster's rent minimum, which can be below the fork's: `set_signer_config` reallocs
    // it to the local committee and fails unless it holds the fork's rent minimum.
    const remote = await runtime.connection.getAccountInfo(remoteChainConfig);
    if (remote) {
      const rent = await runtime.connection.getMinimumBalanceForRentExemption(remote.data.length);
      if (remote.lamports < rent) await runtime.setAccount(remoteChainConfig, { lamports: BigInt(rent) });
    }
    const instruction = await programs.committeeVerifier.methods
      .setSignerConfig({ sourceChainSelector: new BN(sourceChainSelector.toString()), threshold: COMMITTEE_THRESHOLD, signers })
      .accounts({ config, authority: runtime.payer.publicKey, remoteChainConfig, systemProgram: SystemProgram.programId })
      .instruction();
    await runtime.sendAndConfirm(new Transaction().add(instruction));
  }
}

/**
 * Makes the local payer the 1.6 OffRamp's owner and the local committee its commit signers (F = 1, the payer the only
 * transmitter), and the payer the only transmitter of execution, with the program's own `set_ocr_config`.
 */
async function takeOverOffRamp16(runtime: SvmRuntime, programs: CcipPrograms16): Promise<void> {
  const offRamp = new PublicKey(CCIP_PROGRAMS_1_6.ccip_offramp);
  const config = pda([Buffer.from(SEEDS.config)], offRamp);
  const account = await runtime.connection.getAccountInfo(config);
  if (!account) throw new Error(`startSvmFork: the 1.6 OffRamp config ${config.toBase58()} does not exist on the cluster`);

  const liveOwner: PublicKey = programs.offRamp.coder.accounts.decode("config", account.data).owner;
  const data = Buffer.from(account.data);
  if (!data.subarray(OFFRAMP_16_OWNER_OFFSET, OFFRAMP_16_OWNER_OFFSET + 32).equals(liveOwner.toBuffer())) {
    throw new Error("startSvmFork: the 1.6 OffRamp config layout differs from the pinned IDL (owner is not at byte 40)");
  }
  runtime.payer.publicKey.toBuffer().copy(data, OFFRAMP_16_OWNER_OFFSET);
  await runtime.setAccount(config, { data });

  const authority = runtime.payer.publicKey;
  const accounts = { config, state: pda([Buffer.from("state")], offRamp), authority };
  const signers = committee16().map((key) => Array.from(Buffer.from(addressOf(key).slice(2), "hex")));
  const transaction = new Transaction().add(
    await programs.offRamp.methods
      .setOcrConfig({ commit: {} }, { configDigest: [...COMMIT_CONFIG_DIGEST], f: F_1_6, n: 0, isSignatureVerificationEnabled: 0 }, signers, [authority])
      .accounts(accounts)
      .instruction(),
    await programs.offRamp.methods
      .setOcrConfig({ execution: {} }, { configDigest: [...EXECUTION_CONFIG_DIGEST], f: F_1_6, n: 0, isSignatureVerificationEnabled: 0 }, [], [authority])
      .accounts(accounts)
      .instruction(),
  );
  await runtime.sendAndConfirm(transaction);
}
