// `startSvmLocal()`: a local Solana chain with the real CCIP 2.0 programs, and `deliver()` to run an
// EVM-originated message through the real OffRamp into a receiver program.
//
// Ported in part from the prototype by Stefano Magini (magiodev-cll/chainlink-local, feat/svm-local,
// src/ccip-svm/src/simulator.ts, `deliver`): message construction, signing, the staged resolution and
// the v0 transaction with a lookup table. The lookup table is written with a cheatcode instead of
// being created and extended with transactions.

import fs from "node:fs";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
} from "@solana/web3.js";
import anchor from "@anchor-lang/core";
import { readIdl, resolveArtifacts, type CcipVersion } from "./artifacts.ts";
import { decodeMessage, encodeDestBlob, encodeMessage, encodeTokenTransfer, messageId } from "./codec.ts";
import {
  EVM_CHAIN_SELECTOR,
  SEEDS,
  SVM_CHAIN_SELECTOR,
  pda,
  selectorSeed,
} from "./constants.ts";
import { DEFAULT_COMPUTE_UNITS, checkDeliverOptions, checkRetryComputeUnits, describeFailure, sendForOutcome, writeLookupTable } from "./execution.ts";
import { startSvmLocal16 } from "./local16.ts";
import { CCIP_PROGRAMS, deployCcipPrograms } from "./programs.ts";
import { resolveAccounts } from "./resolver.ts";
import { SvmRuntime } from "./runtime.ts";
import { Sender20 } from "./send20.ts";
import type { SentMessagesOptions, SvmSendInstructionOptions, SvmSendOptions, SvmSentMessage } from "./send.ts";
import { TokenSupport, encodeDecimals, type BurnMintToken, type DeliverToken, type LinkTokenOptions, type TokenOps } from "./tokens.ts";
import { COMMITTEE_SIZE, COMMITTEE_THRESHOLD, initializeTrustLayer, loadPrograms } from "./trust.ts";
import { signVerifierResults, sortedCommittee } from "./signatures.ts";

const { BN } = anchor;

/** Placeholder onRamp that `trust.ts` registers at startup, until a real one replaces it; and the default sender. */
const LOCAL_ON_RAMP = Buffer.alloc(20, 1);
const DEFAULT_SENDER = Buffer.alloc(20, 2);

export interface DeliverOptions {
  /**
   * Program that receives the message through `ccip_receive`. Must be deployed. Absent = a token-only delivery
   * (`token` is then required, and `receiverAccounts`, `receiverWritableBitmap` and `data` must be left out).
   */
  receiverProgram?: PublicKey;
  /** Accounts the receiver needs after the fixed CCIP ones, in the order the receiver expects. Default none. */
  receiverAccounts?: PublicKey[];
  /** Bit i set = `receiverAccounts[i]` is writable. Default 0. */
  receiverWritableBitmap?: bigint;
  /** Message payload. A string is sent as its UTF-8 bytes. Default empty. */
  data?: string | Uint8Array;
  /**
   * Tokens delivered with the message: `amount` of a token linked with `linkToken`, in the EVM token's smallest
   * units, minted to `receiver`'s associated token account. See the README for decimals and for the account
   * creation difference between CCIP versions.
   */
  token?: DeliverToken;
  /** Source-chain sender address bytes. Default: a fixed 20-byte address. */
  sender?: Uint8Array;
  /** Default: the EVM selector (Ethereum Sepolia). */
  sourceChainSelector?: bigint;
  /** Default: auto-increment, so identical calls get distinct message ids. */
  messageNumber?: bigint;
  /**
   * Compute-unit limit of the execution transaction. Default 200,000, or 500,000 when a token is delivered (a token
   * delivery used 203,000 to 273,000 in measurements). Not capped here: a CCIP 2.0 lane
   * accepts up to 3,000,000 at send time, and what the runtime does with more is returned in the result.
   */
  computeUnits?: number;
  /**
   * 20-byte address of the source chain's OnRamp (for messages from `CCIPLocalRouter`, the router address).
   * Like a live lane, the OffRamp accepts one onRamp per source chain. It is a placeholder at startup, and the
   * first explicit `onRampAddress` replaces it. A message from any other onRamp runs and fails on Solana.
   * Default: the onRamp the source chain currently accepts.
   */
  onRampAddress?: Uint8Array;
}

export interface DeliverResult {
  /** `0x`-prefixed keccak256 of the encoded message. */
  messageId: string;
  state: "Success" | "Failure";
  computeUnitsUsed: number;
  logs: string[];
  /** Readable reason when `state` is `Failure`. */
  error?: string;
}

export interface DeliverEncodedOptions {
  /** Compute-unit limit of the execution transaction. Default 200,000. */
  computeUnits?: number;
}

/** What `svm.retry` returns: `alreadyExecuted: true` when the message had already succeeded and nothing ran. */
export type RetryResult = DeliverResult & { alreadyExecuted?: boolean };

export interface RetryOptions {
  /**
   * Compute-unit limit of the retry transaction, up to Solana's 1,400,000 (more throws). Default: the limit the
   * first attempt used. It does not change the message: its `computeUnits` stay as signed and keep its id.
   */
  computeUnits?: number;
}

export interface SvmLocalOptions {
  /**
   * Which CCIP lane the local Solana chain runs. "2.0" (default) deploys the CCIP 2.0 programs and delivers
   * through `execute_v2` with a CommitteeVerifier signature. "1.6" deploys the CCIP 1.6 programs and delivers
   * through the OffRamp's `commit` (OCR3 signatures) and `execute`.
   */
  ccipVersion?: CcipVersion;
}

export interface SvmLocal {
  /** The lane version chosen at start. */
  readonly ccipVersion: CcipVersion;
  connection: Connection;
  payer: Keypair;
  ccip: { router: PublicKey; offRamp: PublicKey; chainSelector: bigint };
  /** Loads a compiled program (`.so`) at `programId`, with the payer as upgrade authority. */
  deployProgram(soPath: string, programId: PublicKey | string): Promise<void>;
  /**
   * Makes a token on the local chain: an SPL mint (`decimals`, default 9) whose mint authority is the real BurnMint
   * pool, registered in the real Router. The pool program is deployed on the first call. Classic SPL Token only.
   * Throws on a fork: use a live mint (e.g. CCIP-BnM on devnet).
   */
  createBurnMintToken(options?: { decimals?: number }): Promise<BurnMintToken>;
  /** Connects the token to an EVM token, so `deliver({ token })` can mint it. Throws if either side is already linked, and on a fork. */
  linkToken(token: { mint: PublicKey }, options: LinkTokenOptions): Promise<void>;
  /** The Solana mint linked to `evmToken` (case-insensitive), if any. */
  linkedMint(evmToken: string): PublicKey | undefined;
  /** Creates the associated token account of `owner` for `mint` and returns its address. An existing one is left untouched. */
  createTokenAccount(mint: PublicKey, owner: PublicKey): Promise<PublicKey>;
  /** Balance of the associated token account of `owner` for `mint`, in the mint's smallest units; 0n if it does not exist. */
  tokenBalance(mint: PublicKey, owner: PublicKey): Promise<bigint>;
  /**
   * Adds `amount` (mint decimals) to the associated token account of `owner`, creating it if needed, and to the mint's
   * supply, so the tokens can be sent. Returns the account. Works for classic SPL Token and Token-2022 mints.
   * On a fork it is the one cheatcode (`surfnet_setTokenAccount`) a live mint needs: the cluster has no faucet, and
   * only the pool can mint. The balance is added to the live one, and the supply is raised only if it is below the new
   * balance.
   */
  mintTokens(mint: PublicKey, owner: PublicKey, amount: bigint): Promise<PublicKey>;
  /** Runs a message through the real OffRamp. Whatever Solana does is returned; only harness misuse throws. */
  deliver(options: DeliverOptions): Promise<DeliverResult>;
  /**
   * Runs an already encoded CCIP 2.0 message (`MessageV1`, e.g. the `encodedMessage` of a live OnRamp event) through the
   * real OffRamp: signs its id (`keccak256(encodedMessage)`) with the local committee and sends `execute_v2`. Nothing in
   * the message is changed; whatever Solana does is returned, and only an undecodable message throws. It is recorded
   * like a `deliver`, so `svm.retry(result.messageId)` works. Needs the local committee to be the CommitteeVerifier's
   * signer for the message's source chain (always true on `startSvmLocal` for the EVM selector and on `startSvmFork`
   * for the cluster's EVM chain). `computeUnits` is the transaction limit (default 200,000). Throws on CCIP 1.6.
   */
  deliverEncoded(encodedMessage: Uint8Array, options?: DeliverEncodedOptions): Promise<DeliverResult>;
  /**
   * Executes again a message `deliver` returned (`messageId`) that failed, with the same message and proofs: nothing
   * is signed again and the id stays. On 2.0 it is `execute_v2` again; on 1.6 it is `manually_execute`, with the
   * Surfnet clock moved past `enable_manual_execution_after` as the time a user would wait. Fix the cause first
   * (receiver state, a deployed program, `options.computeUnits`). A message that already succeeded is not executed
   * again: the result is `Success` with `alreadyExecuted: true`. Throws for an id this `SvmLocal` did not deliver.
   */
  retry(messageId: string, options?: RetryOptions): Promise<RetryResult>;
  /**
   * Sends a message to an EVM address through the real Router (`ccip_send` on 1.6, `ccip_send_v2` on 2.0), paid in
   * native SOL, and returns it as the Router emitted it. Throws on misuse (an unlinked mint) and when the
   * transaction fails. On a fork it goes to the cluster's EVM chain through the live configuration, with the live
   * default executor, and `token` must be a live mint the live lane supports (see `startSvmFork`).
   */
  send(options: SvmSendOptions): Promise<SvmSentMessage>;
  /**
   * The Router instruction `send` would run, for a sender that signs elsewhere, such as your program's PDA signing it
   * through CPI: the account list (the sender marked as signer, its fee in native SOL) and the data. Nothing is sent.
   * Forward the accounts and the data to the Router from your program; `sentMessages({ signature })` then returns the
   * message, ready for `routeFromSvm`. Same checks as `send`.
   */
  sendInstruction(options: SvmSendInstructionOptions): Promise<TransactionInstruction>;
  /**
   * The messages sent through the Router: in one transaction (`signature`), or in all Router transactions after
   * `afterSignature` (default: since start), oldest first.
   */
  sentMessages(options?: SentMessagesOptions): Promise<SvmSentMessage[]>;
  /** Signs with the payer plus `signers`, sends and waits for confirmation. Returns the signature. */
  sendAndConfirm(transaction: Transaction, signers?: Keypair[]): Promise<string>;
  /** Stops the Surfnet. Safe to call more than once. */
  stop(): void;
}

/** Boots a Surfnet, deploys the pinned CCIP programs of `ccipVersion` (default "2.0") and initialises them with local keys. */
export async function startSvmLocal(options: SvmLocalOptions = {}): Promise<SvmLocal> {
  const ccipVersion = options.ccipVersion ?? "2.0";
  if (ccipVersion === "1.6") return startSvmLocal16();
  if (ccipVersion !== "2.0") throw new Error(`startSvmLocal: ccipVersion must be "2.0" or "1.6", got ${JSON.stringify(ccipVersion)}`);
  const bundleDir = await resolveArtifacts();
  const runtime = SvmRuntime.start();
  try {
    await deployCcipPrograms(runtime, bundleDir);
    const programs = loadPrograms(runtime, bundleDir);
    await initializeTrustLayer(runtime, programs);
    const tokens = new TokenSupport({ runtime, ccipVersion: "2.0", bundleDir, router: programs.router, offRamp: new PublicKey(CCIP_PROGRAMS.ccip_offramp) });
    const sender = await Sender20.create(runtime, programs, bundleDir, tokens);
    return new Local(runtime, bundleDir, programs, tokens, sender);
  } catch (error) {
    runtime.stop();
    throw error;
  }
}

/** What `retry` needs to run a delivered message again: it is signed once and never changes. */
interface Delivered20 {
  encodedMessage: Buffer;
  verifierResults: Buffer;
  /** For the failure reason. Undefined for a token-only message. */
  receiver: PublicKey | undefined;
  /** Compute-unit limit of the first attempt, the default for a retry. */
  computeUnits: number;
}

/**
 * What differs between the local chain and a fork of a live cluster. Everything else is the same CCIP 2.0 execution.
 */
export interface LaneConfig {
  /** Chain selector of the Solana chain the OffRamp runs on: the message's destination. */
  chainSelector: bigint;
  /** Source chain `deliver` uses when no `sourceChainSelector` is given. */
  defaultSourceChainSelector: bigint;
}

const LOCAL_LANE: LaneConfig = { chainSelector: SVM_CHAIN_SELECTOR, defaultSourceChainSelector: EVM_CHAIN_SELECTOR };

/** Not exported from the package index: `startSvmLocal` and `startSvmFork` construct it. */
export class Local implements SvmLocal {
  readonly ccipVersion = "2.0" as const;
  readonly connection: Connection;
  readonly payer: Keypair;
  readonly ccip: { router: PublicKey; offRamp: PublicKey; chainSelector: bigint };
  private readonly lane: LaneConfig;
  private nextMessageNumber = 1n;
  /** Per Solana message id. */
  private readonly delivered = new Map<string, Delivered20>();
  /** The one onRamp the OffRamp accepts, per source chain selector. */
  private readonly laneOnRamps = new Map<bigint, Buffer>();
  private readonly runtime: SvmRuntime;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly offRamp: any;
  private readonly tokens: TokenOps;
  private readonly sender: Sender20;
  private readonly offRampIdl: { instructions: { name: string; discriminator: number[] }[] };

  constructor(
    runtime: SvmRuntime,
    bundleDir: string,
    programs: ReturnType<typeof loadPrograms>,
    tokens: TokenOps,
    sender: Sender20,
    lane: LaneConfig = LOCAL_LANE,
  ) {
    this.lane = lane;
    this.ccip = {
      router: new PublicKey(CCIP_PROGRAMS.ccip_router),
      offRamp: new PublicKey(CCIP_PROGRAMS.ccip_offramp),
      chainSelector: lane.chainSelector,
    };
    this.runtime = runtime;
    this.offRamp = programs.offRamp;
    this.tokens = tokens;
    this.sender = sender;
    this.connection = runtime.connection;
    this.payer = runtime.payer;
    this.offRampIdl = readIdl(bundleDir, "ccip_offramp") as never;
  }

  async deployProgram(soPath: string, programId: PublicKey | string): Promise<void> {
    if (!fs.existsSync(soPath)) throw new Error(`deployProgram: ${soPath} does not exist`);
    const id = new PublicKey(programId);
    await this.runtime.writeProgram(id, fs.readFileSync(soPath));
    await this.runtime.setProgramAuthority(id, this.payer.publicKey);
  }

  createBurnMintToken(options?: { decimals?: number }): Promise<BurnMintToken> {
    return this.tokens.createBurnMintToken(options);
  }

  linkToken(token: { mint: PublicKey }, options: LinkTokenOptions): Promise<void> {
    return this.tokens.linkToken(token, options);
  }

  linkedMint(evmToken: string): PublicKey | undefined {
    return this.tokens.linkedMint(evmToken);
  }

  createTokenAccount(mint: PublicKey, owner: PublicKey): Promise<PublicKey> {
    return this.tokens.createTokenAccount(mint, owner);
  }

  tokenBalance(mint: PublicKey, owner: PublicKey): Promise<bigint> {
    return this.tokens.tokenBalance(mint, owner);
  }

  mintTokens(mint: PublicKey, owner: PublicKey, amount: bigint): Promise<PublicKey> {
    return this.tokens.mintTokens(mint, owner, amount);
  }

  send(options: SvmSendOptions): Promise<SvmSentMessage> {
    return this.sender.send(options);
  }

  sendInstruction(options: SvmSendInstructionOptions): Promise<TransactionInstruction> {
    return this.sender.sendInstruction(options);
  }

  sentMessages(options?: SentMessagesOptions): Promise<SvmSentMessage[]> {
    return this.sender.sentMessages(options);
  }

  sendAndConfirm(transaction: Transaction, signers: Keypair[] = []): Promise<string> {
    return this.runtime.sendAndConfirm(transaction, signers);
  }

  stop(): void {
    this.runtime.stop();
  }

  async deliver(options: DeliverOptions): Promise<DeliverResult> {
    const { computeUnits, receiverAccounts, receiverWritableBitmap, data } = checkDeliverOptions(options);
    const token = options.token ? this.tokens.resolve(options.token) : undefined;
    const sourceChainSelector = options.sourceChainSelector ?? this.lane.defaultSourceChainSelector;
    const onRampAddress = await this.laneOnRamp(sourceChainSelector, options.onRampAddress);

    const messageNumber = options.messageNumber ?? this.nextMessageNumber++;
    const encodedMessage = encodeMessage({
      sourceChainSelector,
      destChainSelector: this.ccip.chainSelector,
      messageNumber,
      executionGasLimit: computeUnits,
      ccipReceiveGasLimit: options.receiverProgram ? computeUnits : 0,
      onRampAddress,
      offRampAddress: this.ccip.offRamp.toBuffer(),
      sender: options.sender ?? DEFAULT_SENDER,
      // A token-only message has a zero receiver, as the executor sends it.
      receiver: options.receiverProgram?.toBuffer() ?? Buffer.alloc(32),
      // useAta 0 = DeriveAtaAndCreate: the OffRamp creates the receiver's associated token account.
      destBlob: encodeDestBlob({ accounts: receiverAccounts, accountIsWritableBitmap: receiverWritableBitmap, useAta: 0 }),
      tokenTransfer: token && encodeTokenTransfer({
        amount: token.amount,
        sourcePool: token.evmPool,
        sourceToken: token.evmToken,
        destToken: token.mint,
        tokenReceiver: token.receiver,
        extraData: encodeDecimals(token.evmDecimals),
      }),
      data,
    });
    return this.signAndRun(encodedMessage, options.receiverProgram, computeUnits);
  }

  async deliverEncoded(encodedMessage: Uint8Array, options: DeliverEncodedOptions = {}): Promise<DeliverResult> {
    const computeUnits = options.computeUnits ?? DEFAULT_COMPUTE_UNITS;
    if (!Number.isInteger(computeUnits) || computeUnits < 0) {
      throw new Error(`deliverEncoded: computeUnits must be a non-negative integer, got ${computeUnits}`);
    }
    let receiverBytes: Uint8Array;
    try {
      receiverBytes = decodeMessage(encodedMessage).receiver;
    } catch (error) {
      throw new Error(`deliverEncoded: not a CCIP 2.0 MessageV1: ${(error as Error).message}`);
    }
    // A zero receiver is a token-only message; any other length is left to the OffRamp to reject.
    const receiver = receiverBytes.length === 32 && receiverBytes.some((byte) => byte !== 0) ? new PublicKey(receiverBytes) : undefined;
    return this.signAndRun(Buffer.from(encodedMessage), receiver, computeUnits);
  }

  /** Signs the message id with the local committee, records the message for `retry` and executes it. */
  private async signAndRun(encodedMessage: Buffer, receiver: PublicKey | undefined, computeUnits: number): Promise<DeliverResult> {
    const id = "0x" + messageId(encodedMessage).toString("hex");
    const verifierResults = signVerifierResults(messageId(encodedMessage), sortedCommittee(COMMITTEE_SIZE), COMMITTEE_THRESHOLD);
    const record: Delivered20 = { encodedMessage, verifierResults, receiver, computeUnits };
    this.delivered.set(id, record);
    return this.runExecution(id, record, computeUnits);
  }

  async retry(messageId: string, options: RetryOptions = {}): Promise<RetryResult> {
    const record = this.delivered.get(messageId);
    if (!record) throw new Error(`retry: message ${messageId} was not delivered by this SvmLocal`);
    const computeUnits = checkRetryComputeUnits(options.computeUnits, record.computeUnits);
    // The OffRamp stores only a success (a failed transaction rolls back), so the state account existing means executed.
    const state = pda([Buffer.from("message_exec_state"), Buffer.from(messageId.slice(2), "hex")], this.ccip.offRamp);
    if (await this.connection.getAccountInfo(state, "confirmed")) {
      return { messageId, state: "Success", computeUnitsUsed: 0, logs: [], alreadyExecuted: true };
    }
    return this.runExecution(messageId, record, computeUnits);
  }

  /** Resolves the accounts for the message as they are now and sends `execute_v2`, with `computeUnits` as the transaction's limit. */
  private async runExecution(messageId: string, record: Delivered20, computeUnits: number): Promise<DeliverResult> {
    const { encodedMessage, verifierResults } = record;
    const instructionData = (resolutionMetadata: Uint8Array): Buffer =>
      this.offRamp.coder.instruction.encode("executeV2", {
        params: {
          execInputs: {
            encodedMessage,
            ccvs: [new PublicKey(CCIP_PROGRAMS.committee_verifier)],
            verifierResults: [verifierResults],
          },
          resolutionMetadata: Buffer.from(resolutionMetadata),
        },
      });

    const resolved = await resolveAccounts({
      connection: this.connection,
      programId: this.ccip.offRamp,
      idl: this.offRampIdl,
      payer: this.payer.publicKey,
      config: pda([Buffer.from(SEEDS.config)], this.ccip.offRamp),
      ixData: instructionData(new Uint8Array(0)),
    });
    const execute = new TransactionInstruction({
      programId: this.ccip.offRamp,
      keys: resolved.accounts,
      data: instructionData(resolved.metadata),
    });

    // The resolved account list does not fit a legacy transaction, so the accounts go in a lookup table.
    const lookupTable = await writeLookupTable(this.runtime, resolved.accounts.map((account) => account.pubkey));
    const message = new TransactionMessage({
      payerKey: this.payer.publicKey,
      recentBlockhash: (await this.connection.getLatestBlockhash()).blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), execute],
    }).compileToV0Message([lookupTable]);
    const transaction = new VersionedTransaction(message);
    transaction.sign([this.payer]);

    const outcome = await sendForOutcome(this.runtime, transaction);
    return {
      messageId,
      state: outcome.err === null ? "Success" : "Failure",
      computeUnitsUsed: outcome.computeUnitsUsed,
      logs: outcome.logs,
      ...(outcome.err === null ? {} : { error: describeFailure(outcome.err, outcome.logs, outcome.computeUnitsUsed, computeUnits, record.receiver) }),
    };
  }

  /**
   * Returns the onRamp a message from `sourceChainSelector` carries. The OffRamp accepts exactly one onRamp
   * per source chain, as on a live lane: the placeholder from startup until the first explicit `requested`
   * onRamp replaces it, through the OffRamp's own admin instruction (`update_source_chain_config`).
   * After that, a different `requested` onRamp is returned as is, and the real OffRamp rejects the message.
   */
  private async laneOnRamp(sourceChainSelector: bigint, requested?: Uint8Array): Promise<Buffer> {
    const sourceChain = pda([Buffer.from(SEEDS.sourceChain), selectorSeed(sourceChainSelector)], this.ccip.offRamp);
    let accepted = this.laneOnRamps.get(sourceChainSelector);
    if (!accepted) {
      const state = await this.offRamp.account.sourceChain.fetchNullable(sourceChain, "confirmed");
      if (!state) {
        throw new Error(`deliver: source chain ${sourceChainSelector} is not configured; only ${this.lane.defaultSourceChainSelector} is`);
      }
      const [entry] = state.config.onRamps as { bytes: number[]; len: number }[];
      accepted = Buffer.from(entry.bytes.slice(0, entry.len));
      this.laneOnRamps.set(sourceChainSelector, accepted);
    }
    if (requested === undefined) return accepted;
    const onRamp = Buffer.from(requested);
    if (!accepted.equals(LOCAL_ON_RAMP) || onRamp.equals(accepted)) return onRamp;

    const state = await this.offRamp.account.sourceChain.fetch(sourceChain, "confirmed");
    const padded = Buffer.alloc(64);
    onRamp.copy(padded);
    const update = await this.offRamp.methods
      .updateSourceChainConfig({
        sourceChainSelector: new BN(sourceChainSelector.toString()),
        sourceChainConfig: { ...state.config, onRamps: [{ bytes: Array.from(padded), len: onRamp.length }] },
      })
      .accounts({
        sourceChain,
        config: pda([Buffer.from(SEEDS.config)], this.ccip.offRamp),
        authority: this.payer.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    await this.runtime.sendAndConfirm(new Transaction().add(update));
    this.laneOnRamps.set(sourceChainSelector, onRamp);
    return onRamp;
  }
}
