// `startSvmFork()`: a Surfnet that forks live Solana devnet or mainnet-beta and runs the live CCIP 2.0 programs, with
// the CommitteeVerifier taken over by local signers so that messages the local committee signs execute.
//
// Everything specific to a cluster (endpoint, chain selectors) and to the CCIP version found there is in this file,
// so a CCIP 1.6 fork can be added next to `readOffRampVersion` without touching the callers.

import { createHash } from "node:crypto";
import anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { resolveArtifacts } from "./artifacts.ts";
import { SEEDS, pda, selectorSeed } from "./constants.ts";
import { ForkTokens } from "./forkTokens.ts";
import { Local } from "./local.ts";
import type { SvmLocal } from "./local.ts";
import { CCIP_PROGRAMS } from "./programs.ts";
import { SvmRuntime } from "./runtime.ts";
import { Sender20 } from "./send20.ts";
import { addressOf, sortedCommittee } from "./signatures.ts";
import { COMMITTEE_SIZE, COMMITTEE_THRESHOLD, loadPrograms } from "./trust.ts";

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

/** The live CCIP 2.0 lane of each cluster: the cluster's selector and the EVM chain messages come from. */
const CLUSTERS = {
  devnet: {
    publicRpcUrl: "https://api.devnet.solana.com",
    rpcUrlEnv: "SOLANA_DEVNET_RPC_URL",
    chainSelector: 16423721717087811551n,
    /** Ethereum Sepolia. */
    sourceChainSelector: 16015286601757825753n,
  },
  "mainnet-beta": {
    publicRpcUrl: "https://api.mainnet-beta.solana.com",
    rpcUrlEnv: "SOLANA_MAINNET_RPC_URL",
    chainSelector: 124615329519749607n,
    /** Ethereum mainnet. */
    sourceChainSelector: 5009297550715157269n,
  },
} as const;

/** Byte offset of the owner in the CommitteeVerifier `Config` account: 8-byte discriminator + 3 bytes of state. */
const COMMITTEE_VERIFIER_OWNER_OFFSET = 11;
const CLOCK_SYSVAR = new PublicKey("SysvarC1ock11111111111111111111111111111111");

/**
 * Version of a deployed CCIP program: calls its `type_version` instruction (returns "<name> <semver>" as return
 * data; the Clock sysvar is an account the instruction takes) in a simulation, so nothing is sent.
 */
async function readOffRampVersion(runtime: SvmRuntime, endpoint: string): Promise<string> {
  const offRamp = new PublicKey(CCIP_PROGRAMS.ccip_offramp);
  const { connection, payer } = runtime;
  let returned: string | undefined;
  try {
    const transaction = new Transaction({
      feePayer: payer.publicKey,
      recentBlockhash: (await connection.getLatestBlockhash()).blockhash,
    }).add(
      new TransactionInstruction({
        programId: offRamp,
        keys: [{ pubkey: CLOCK_SYSVAR, isSigner: false, isWritable: false }],
        data: createHash("sha256").update("global:type_version").digest().subarray(0, 8),
      }),
    );
    transaction.sign(payer);
    const { value } = await connection.simulateTransaction(transaction);
    // Borsh string: u32 length, then UTF-8.
    const data = value.returnData ? Buffer.from(value.returnData.data[0], "base64") : undefined;
    if (data && data.length >= 4) returned = data.subarray(4, 4 + data.readUInt32LE(0)).toString("utf8");
  } catch (error) {
    throw new Error(`startSvmFork: could not read the OffRamp ${offRamp.toBase58()} through ${endpoint}: ${(error as Error).message}`);
  }
  if (!returned) {
    throw new Error(`startSvmFork: no CCIP OffRamp answered \`type_version\` at ${offRamp.toBase58()} through ${endpoint}`);
  }
  return returned;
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
 * Forks `cluster` and returns it as an {@link SvmLocal} that runs the live CCIP 2.0 programs.
 *
 * Nothing is deployed or initialised: the programs are the cluster's own, with their live configuration (including
 * the live source-chain config of the OffRamp and an uncursed RMN Remote). The one change is the trust anchor.
 * To make a message executable without the live committee, the fork takes over the CommitteeVerifier: it rewrites
 * the owner of its `Config` account to the local payer and then calls the program's own `set_signer_config` to
 * install the local committee as the signers of the cluster's EVM source chain. This only changes the fork's own
 * state; the cluster is never written to.
 *
 * `deliver` and `deliverEncoded` work as on `startSvmLocal`, with the cluster's chain selector as destination and
 * its EVM chain (Sepolia on devnet, Ethereum on mainnet-beta) as default source; a message must come from the onRamp
 * the live OffRamp holds for that chain. Deploy the example receiver with `deployProgram`: it does not exist on the
 * cluster.
 *
 * `send` goes through the live Router to the cluster's EVM chain, with the live FeeQuoter and Router configuration
 * untouched (no send setup runs), the live default executor, and the fee in native SOL. Tokens are the cluster's live
 * mints only (classic SPL Token or Token-2022, e.g. CCIP-BnM on devnet): `send({ token })` needs the mint in the live
 * token admin registry with a pool chain config for the EVM chain, and burns through the live pool. `mintTokens` and
 * `createTokenAccount` write the wallet's token account with the `surfnet_setTokenAccount` cheatcode, the one
 * cheatcode that is not the trust anchor: the cluster has no faucet, and only the pool can mint. `createBurnMintToken`,
 * `linkToken` and `linkedMint` throw, and so does `deliver({ token })` (a live pool has no index from an EVM token to
 * its mint): use `routeForkToSvm` or `deliverEncoded` for tokens that arrive.
 *
 * Throws if the cluster is unreachable or its OffRamp is not CCIP 2.x (CCIP 1.6 forks are not supported yet).
 */
export async function startSvmFork(options: SvmForkOptions): Promise<SvmLocal> {
  const cluster = CLUSTERS[options.cluster];
  if (!cluster) throw new Error(`startSvmFork: cluster must be "devnet" or "mainnet-beta", got ${JSON.stringify(options.cluster)}`);
  const rpcUrl = options.rpcUrl ?? (process.env[cluster.rpcUrlEnv] || cluster.publicRpcUrl);
  // Only the origin is named in errors: provider endpoints often carry an API key in the path or query.
  const endpoint = new URL(rpcUrl).origin;

  await assertReachable(rpcUrl, endpoint);
  const bundleDir = await resolveArtifacts();
  const runtime = SvmRuntime.startFork(rpcUrl);
  try {
    const version = await readOffRampVersion(runtime, endpoint);
    if (!/ 2\.\d+\.\d+/.test(version)) {
      throw new Error(`startSvmFork: the ${options.cluster} OffRamp reports "${version}"; only CCIP 2.x forks are supported`);
    }
    const programs = loadPrograms(runtime, bundleDir);
    await takeOverCommitteeVerifier(runtime, programs, cluster.sourceChainSelector);
    const tokens = new ForkTokens({
      runtime,
      router: programs.router,
      routerId: new PublicKey(CCIP_PROGRAMS.ccip_router),
      destChainSelector: cluster.sourceChainSelector,
      cluster: options.cluster,
    });
    const sender = await Sender20.createFork(runtime, programs, bundleDir, tokens, cluster.sourceChainSelector);
    return new Local(runtime, bundleDir, programs, tokens, sender, {
      chainSelector: cluster.chainSelector,
      defaultSourceChainSelector: cluster.sourceChainSelector,
    });
  } catch (error) {
    runtime.stop();
    throw error;
  }
}

/** Makes the local payer the CommitteeVerifier's owner and the local committee its signers for `sourceChainSelector`. */
async function takeOverCommitteeVerifier(
  runtime: SvmRuntime,
  programs: ReturnType<typeof loadPrograms>,
  sourceChainSelector: bigint,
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

  const instruction = await programs.committeeVerifier.methods
    .setSignerConfig({
      sourceChainSelector: new BN(sourceChainSelector.toString()),
      threshold: COMMITTEE_THRESHOLD,
      signers: sortedCommittee(COMMITTEE_SIZE).map((key) => Array.from(Buffer.from(addressOf(key).slice(2), "hex"))),
    })
    .accounts({
      config,
      authority: runtime.payer.publicKey,
      remoteChainConfig: pda([Buffer.from(SEEDS.remoteChain), selectorSeed(sourceChainSelector)], verifier),
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  await runtime.sendAndConfirm(new Transaction().add(instruction));
}
