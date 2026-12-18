// `startSvmLocal({ ccipVersion: "1.6" })`: a local Solana chain with the real CCIP 1.6 programs, and `deliver()`
// that runs an EVM-originated message through the real OffRamp `commit` and `execute`.
//
// A live 1.6 lane has a commit DON that signs a Merkle root and an execution DON that submits the message
// with its proof. Locally the harness plays both: the commit is signed by 2 of 4 local keys (OCR3, F = 1) and
// both transactions are sent by the one configured transmitter, the payer. The message is a one-leaf tree.

import fs from "node:fs";
import { getBytes } from "ethers";
import anchor from "@anchor-lang/core";
import {
  ComputeBudgetProgram,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type Keypair,
} from "@solana/web3.js";
import { resolveArtifacts } from "./artifacts.ts";
import { EVM_CHAIN_SELECTOR, SEEDS, SVM_CHAIN_SELECTOR, pda, selectorSeed } from "./constants.ts";
import { TOKEN_COMPUTE_UNITS, checkDeliverOptions, checkRetryComputeUnits, describeFailure, sendForOutcome, writeLookupTable } from "./execution.ts";
import {
  encodeCommitReport,
  encodeExecutionReport,
  leafHash,
  localMessageId,
  reportContext,
  signCommit,
  type Message16,
} from "./leaf16.ts";
import { CCIP_PROGRAMS_1_6, deployCcipPrograms } from "./programs.ts";
import { SvmRuntime } from "./runtime.ts";
import { decodeSvmExtraArgs } from "./extraArgs.ts";
import { ForkTokens16 } from "./forkTokens.ts";
import { Sender16 } from "./send16.ts";
import type { SentMessagesOptions, SvmSendInstructionOptions, SvmSendOptions, SvmSentMessage } from "./send.ts";
import type { DeliverOptions, DeliverResult, RetryOptions, RetryResult, SvmLocal } from "./local.ts";
import { TokenSupport, encodeDecimals, type BurnMintToken, type LinkTokenOptions, type ResolvedToken, type TokenOps } from "./tokens.ts";
import {
  COMMIT_CONFIG_DIGEST,
  EXECUTION_CONFIG_DIGEST,
  F_1_6,
  PLACEHOLDER_ON_RAMP_1_6,
  allowedOfframp,
  committee16,
  initializeTrustLayer16,
  loadPrograms16,
  type CcipPrograms16,
} from "./trust16.ts";

const { BN } = anchor;

/**
 * A CCIP 1.6 message from an EVM chain, with the fields its OnRamp emitted in `CCIPMessageSent` (`EVM2AnyRampMessage`).
 * `deliverEvmMessage` of a fork runs it through the live OffRamp.
 */
export interface EvmToSvmMessage {
  /** `0x` + 32 bytes: the OnRamp's message id. */
  messageId: string;
  sourceChainSelector: bigint;
  sequenceNumber: bigint;
  /** 0 for out-of-order execution, which a Solana destination requires. */
  nonce: bigint;
  /** `0x` + 20 bytes: the EVM sender. */
  sender: string;
  data: Uint8Array;
  /** 32 bytes: the receiver program, or zero for a token-only message. */
  receiver: Uint8Array;
  /** The raw `SVMExtraArgsV1` bytes: tag `0x1f3b3aba` and the ABI-encoded struct. */
  extraArgs: Uint8Array;
  tokenAmounts: {
    /** `0x` + 20 bytes: the source pool. */
    sourcePoolAddress: string;
    /** 32 bytes: the Solana mint. */
    destTokenAddress: Uint8Array;
    extraData: Uint8Array;
    amount: bigint;
    /** `abi.encode(uint32 destGasAmount)`. */
    destExecData: Uint8Array;
  }[];
}

/** What `Local16` needs from its tokens: `TokenSupport` on the local chain, `ForkTokens16` on a fork. */
type Tokens16 = TokenOps & { accounts16(token: ResolvedToken, sourceChainSelector: bigint): { pubkey: PublicKey; isWritable: boolean }[] };

/** What differs between the local chain and a fork of a live cluster. */
interface Lane16 {
  /** Selector of the Solana chain the OffRamp runs on: the message's destination. */
  chainSelector: bigint;
  /** The live OffRamp (taken over, see fork.ts) instead of the local one. */
  fork: boolean;
}

const DEFAULT_SENDER = Buffer.alloc(20, 2);
/** Two secp256k1 recoveries and a PDA creation: well under 400,000, and unrelated to the message's limit. */
const COMMIT_COMPUTE_UNITS = 400_000;

export async function startSvmLocal16(): Promise<SvmLocal> {
  const bundleDir = await resolveArtifacts({ ccipVersion: "1.6" });
  const runtime = SvmRuntime.start();
  try {
    await deployCcipPrograms(runtime, bundleDir, "1.6");
    const programs = loadPrograms16(runtime, bundleDir);
    await initializeTrustLayer16(runtime, programs);
    const tokens = new TokenSupport({ runtime, ccipVersion: "1.6", bundleDir, router: programs.router, offRamp: new PublicKey(CCIP_PROGRAMS_1_6.ccip_offramp) });
    const sender = await Sender16.create(runtime, programs, tokens);
    return new Local16(runtime, programs, tokens, sender);
  } catch (error) {
    runtime.stop();
    throw error;
  }
}

/** What `retry` needs to rebuild the execution of a committed message. */
interface Delivered16 {
  message: Message16;
  root: Buffer;
  sequenceNumber: bigint;
  sourceChainSelector: bigint;
  /** Message accounts, then token accounts: the execute instruction's remaining accounts. */
  accounts: { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[];
  tokenIndexes: Buffer;
  /** For the failure reason. Undefined for a token-only message. */
  receiver: PublicKey | undefined;
  /** Compute-unit limit of the first attempt, the default for a retry. */
  computeUnits: number;
}

/** Not exported from the package index: `startSvmLocal` and `startSvmFork` construct it. */
export class Local16 implements SvmLocal {
  readonly ccipVersion = "1.6" as const;
  readonly connection: Connection;
  readonly payer: Keypair;
  readonly ccip = {
    router: new PublicKey(CCIP_PROGRAMS_1_6.ccip_router),
    offRamp: new PublicKey(CCIP_PROGRAMS_1_6.ccip_offramp),
    chainSelector: SVM_CHAIN_SELECTOR,
  };
  private readonly lane: Lane16;
  private readonly runtime: SvmRuntime;
  private readonly programs: CcipPrograms16;
  private readonly tokens: Tokens16;
  private readonly sender: Sender16;
  /** Per Solana message id, in delivery order. */
  private readonly delivered = new Map<string, Delivered16>();
  private readonly offRampConfig = pda([Buffer.from(SEEDS.config)], this.ccip.offRamp);

  constructor(runtime: SvmRuntime, programs: CcipPrograms16, tokens: Tokens16, sender: Sender16, lane: Lane16 = { chainSelector: SVM_CHAIN_SELECTOR, fork: false }) {
    this.lane = lane;
    this.ccip.chainSelector = lane.chainSelector;
    this.runtime = runtime;
    this.programs = programs;
    this.tokens = tokens;
    this.sender = sender;
    this.connection = runtime.connection;
    this.payer = runtime.payer;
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

  /**
   * Commits a one-message root and executes the message. `messageNumber` is ignored: on a 1.6 lane the sequence
   * number of a message is the OffRamp's next expected one (the commit must start there).
   */
  async deliver(options: DeliverOptions): Promise<DeliverResult> {
    const { computeUnits, receiverAccounts, receiverWritableBitmap, data } = checkDeliverOptions(options);
    const token = options.token ? this.tokens.resolve(options.token) : undefined;
    const sourceChainSelector = options.sourceChainSelector ?? EVM_CHAIN_SELECTOR;
    const { onRamp, sequenceNumber } = await this.laneState(sourceChainSelector, options.onRampAddress);

    const sender = Buffer.from(options.sender ?? DEFAULT_SENDER);
    const idFields = { sourceChainSelector, destChainSelector: this.ccip.chainSelector, sequenceNumber, sender, data, onRamp };
    const message: Message16 = {
      ...idFields,
      messageId: localMessageId(idFields, options.receiverProgram ?? PublicKey.default),
      computeUnits,
      writableBitmap: receiverWritableBitmap,
      // A token-only message has no receiver program and no messaging accounts.
      receiverAndAccounts: options.receiverProgram ? [options.receiverProgram, ...receiverAccounts] : [],
      ...(token && {
        tokenReceiver: token.receiver,
        tokenAmounts: [
          {
            sourcePool: token.evmPool,
            destToken: token.mint,
            destGasAmount: 100,
            extraData: encodeDecimals(token.evmDecimals),
            amount: token.amount,
          },
        ],
      }),
    };
    const tokenAccounts = token
      ? this.tokens.accounts16(token, sourceChainSelector).map((account) => ({ ...account, isSigner: false }))
      : [];
    return this.commitAndExecute(message, { receiver: options.receiverProgram, receiverAccounts, bitmap: receiverWritableBitmap, tokenAccounts, computeUnits });
  }

  /**
   * Fork only: commits a one-message root for `message` as an EVM OnRamp emitted it, with the live onRamp, its id and
   * its sequence number, and executes it with the compute units of its extra args. Whatever Solana does is returned;
   * only a message that cannot be a CCIP 1.6 message to Solana throws. The sequence number has to be the one the live
   * OffRamp expects next from that source chain, else the commit fails.
   */
  async deliverEvmMessage(message: EvmToSvmMessage): Promise<DeliverResult> {
    if (!this.lane.fork) throw new Error("deliverEvmMessage is only available on startSvmFork");
    if (message.nonce !== 0n) {
      throw new Error(`deliverEvmMessage: nonce is ${message.nonce}; a message to Solana is executed out of order, with nonce 0`);
    }
    const args = decodeSvmExtraArgs(message.extraArgs);
    const key = (bytes: Uint8Array, what: string) => {
      if (bytes.length !== 32) throw new Error(`deliverEvmMessage: ${what} must be 32 bytes, got ${bytes.length}`);
      return new PublicKey(bytes);
    };
    const isZero = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);
    const receiver = isZero(message.receiver) ? undefined : key(message.receiver, "receiver");
    const receiverAccounts = args.accounts.map((account, i) => key(account, `extraArgs.accounts[${i}]`));
    const tokenReceiver = isZero(args.tokenReceiver) ? undefined : key(args.tokenReceiver, "extraArgs.tokenReceiver");
    const tokenAmounts = message.tokenAmounts.map((token) => ({
      // The live execution DON puts the 20 raw bytes of the EVM sender and of the source pool in the message.
      sourcePool: getBytes(token.sourcePoolAddress),
      destToken: key(token.destTokenAddress, "tokenAmounts.destTokenAddress"),
      // `abi.encode(uint32)`; the SVM OffRamp does not use it.
      destGasAmount: token.destExecData.length === 32 ? Buffer.from(token.destExecData).readUInt32BE(28) : 0,
      extraData: token.extraData,
      amount: token.amount,
    }));
    if (tokenAmounts.length > 1) throw new Error("deliverEvmMessage: a message with more than one token is not supported");
    if (tokenAmounts.length === 1 && !tokenReceiver) throw new Error("deliverEvmMessage: a message with a token needs extraArgs.tokenReceiver");

    const { onRamp } = await this.laneState(message.sourceChainSelector);
    const record: Message16 = {
      messageId: getBytes(message.messageId),
      sourceChainSelector: message.sourceChainSelector,
      destChainSelector: this.ccip.chainSelector,
      sequenceNumber: message.sequenceNumber,
      sender: getBytes(message.sender),
      data: message.data,
      computeUnits: args.computeUnits,
      writableBitmap: args.accountIsWritableBitmap,
      receiverAndAccounts: receiver ? [receiver, ...receiverAccounts] : [],
      onRamp,
      ...(tokenReceiver && { tokenReceiver }),
      ...(tokenAmounts.length > 0 && { tokenAmounts }),
    };
    const tokens = this.tokens as unknown as ForkTokens16;
    const tokenAccounts =
      tokenAmounts.length > 0
        ? (await tokens.receiveAccounts16(tokenAmounts[0].destToken, tokenReceiver!, message.sourceChainSelector, this.ccip.offRamp)).map((account) => ({ ...account, isSigner: false }))
        : [];
    // A token transfer adds the pool call to the receiver's compute units, as in `deliver`.
    const computeUnits = args.computeUnits + (tokenAmounts.length > 0 ? TOKEN_COMPUTE_UNITS : 0);
    return this.commitAndExecute(record, { receiver, receiverAccounts: receiverAccounts, bitmap: args.accountIsWritableBitmap, tokenAccounts, computeUnits });
  }

  /** Commits the one-message root of `message`, then executes it; `computeUnits` is the execution transaction's limit. */
  private async commitAndExecute(
    message: Message16,
    run: {
      receiver: PublicKey | undefined;
      receiverAccounts: PublicKey[];
      bitmap: bigint;
      tokenAccounts: { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[];
      computeUnits: number;
    },
  ): Promise<DeliverResult> {
    const { receiver, receiverAccounts, bitmap, tokenAccounts, computeUnits } = run;
    const { sequenceNumber, sourceChainSelector } = message;
    const messageId = "0x" + Buffer.from(message.messageId).toString("hex");

    // Commit: the leaf is the root of a one-message tree.
    const root = leafHash(message);
    const commitReport = encodeCommitReport(message, root);
    const commitContext = reportContext(COMMIT_CONFIG_DIGEST, sequenceNumber);
    const { rs, ss, rawVs } = signCommit(commitReport, commitContext, committee16().slice(0, F_1_6 + 1));
    const commit = await this.programs.offRamp.methods
      .commit(commitContext, commitReport, rs, ss, rawVs)
      .accounts(this.commitAccounts(sourceChainSelector, root))
      .instruction();
    const committed = await this.sendInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: COMMIT_COMPUTE_UNITS }), commit]);
    if (committed.err !== null) {
      return {
        messageId,
        state: "Failure",
        computeUnitsUsed: committed.computeUnitsUsed,
        logs: committed.logs,
        error: `commit failed: ${describeFailure(committed.err, committed.logs, committed.computeUnitsUsed, COMMIT_COMPUTE_UNITS)}`,
      };
    }

    // Execute: message accounts follow the receiver and its external-execution signer. A bit set in the
    // bitmap makes the account writable in the transaction, which the OffRamp checks. The token accounts come
    // after them, and `token_indexes` tells the OffRamp where they start.
    const messageAccounts = receiver
      ? [
          { pubkey: receiver, isWritable: false, isSigner: false },
          {
            pubkey: pda([Buffer.from("external_execution_config"), receiver.toBuffer()], this.ccip.offRamp),
            isWritable: false,
            isSigner: false,
          },
          ...receiverAccounts.map((pubkey, i) => ({
            pubkey,
            isWritable: i < 64 && ((bitmap >> BigInt(i)) & 1n) === 1n,
            isSigner: false,
          })),
        ]
      : [];
    const record: Delivered16 = {
      message,
      root,
      sequenceNumber,
      sourceChainSelector,
      accounts: [...messageAccounts, ...tokenAccounts],
      tokenIndexes: tokenAccounts.length > 0 ? Buffer.from([messageAccounts.length]) : Buffer.alloc(0),
      receiver,
      computeUnits,
    };
    this.delivered.set(messageId, record);
    return this.runExecution(messageId, record, computeUnits, false);
  }

  deliverEncoded(): Promise<DeliverResult> {
    return Promise.reject(new Error("deliverEncoded is not supported on CCIP 1.6"));
  }

  async retry(messageId: string, options: RetryOptions = {}): Promise<RetryResult> {
    const record = this.delivered.get(messageId);
    if (!record) throw new Error(`retry: message ${messageId} was not delivered by this SvmLocal`);
    const computeUnits = checkRetryComputeUnits(options.computeUnits, record.computeUnits);
    const { root, sourceChainSelector } = record;
    const report = await this.programs.offRamp.account.commitReport.fetch(
      pda([Buffer.from("commit_report"), selectorSeed(sourceChainSelector), root], this.ccip.offRamp),
      "confirmed",
    );
    // The commit report keeps 2 bits per message of the root: 2 = Success. A failure rolls back to 0.
    if ((BigInt(report.executionStates.toString()) & 3n) === 2n) {
      return { messageId, state: "Success", computeUnitsUsed: 0, logs: [], alreadyExecuted: true };
    }
    // `manually_execute` needs `enable_manual_execution_after` seconds since the commit, and the Surfnet clock
    // does not follow wall time, so the clock is moved just past that point, as time passing on a live lane would.
    const config = await this.programs.offRamp.account.config.fetch(this.offRampConfig, "confirmed");
    const allowedAt = BigInt(report.timestamp.toString()) + BigInt(config.enableManualExecutionAfter.toString());
    const clock = await this.connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
    // Clock sysvar layout: u64 slot, i64 epoch_start_timestamp, u64 epoch, u64 leader_schedule_epoch, i64 unix_timestamp.
    if (clock!.data.readBigInt64LE(32) <= allowedAt) {
      await this.runtime.timeTravel({ absoluteTimestamp: Number(allowedAt + 1n) * 1000 });
    }
    return this.runExecution(messageId, record, computeUnits, true);
  }

  /** Sends `execute` (the transmitter's first attempt) or `manually_execute` (any signer) for a committed message. */
  private async runExecution(messageId: string, record: Delivered16, computeUnits: number, manual: boolean): Promise<DeliverResult> {
    const { message, root, sequenceNumber, sourceChainSelector, accounts, tokenIndexes } = record;
    const builder = manual
      ? this.programs.offRamp.methods.manuallyExecute(encodeExecutionReport(message), tokenIndexes)
      : this.programs.offRamp.methods.execute(encodeExecutionReport(message), reportContext(EXECUTION_CONFIG_DIGEST, sequenceNumber), tokenIndexes);
    const execute = await builder.accounts(this.executeAccounts(sourceChainSelector, root)).remainingAccounts(accounts).instruction();
    const outcome = await this.sendWithLookupTable(computeUnits, execute);
    return {
      messageId,
      state: outcome.err === null ? "Success" : "Failure",
      computeUnitsUsed: outcome.computeUnitsUsed,
      logs: outcome.logs,
      ...(outcome.err === null ? {} : { error: describeFailure(outcome.err, outcome.logs, outcome.computeUnitsUsed, computeUnits, record.receiver) }),
    };
  }

  private commitAccounts(sourceChainSelector: bigint, root: Buffer) {
    const feeBillingSigner = pda([Buffer.from("fee_billing_signer")], this.ccip.offRamp);
    const feeQuoter = new PublicKey(CCIP_PROGRAMS_1_6.fee_quoter);
    const rmn = new PublicKey(CCIP_PROGRAMS_1_6.rmn_remote);
    return {
      config: this.offRampConfig,
      referenceAddresses: pda([Buffer.from(SEEDS.referenceAddresses)], this.ccip.offRamp),
      sourceChain: pda([Buffer.from(SEEDS.sourceChain), selectorSeed(sourceChainSelector)], this.ccip.offRamp),
      commitReport: pda([Buffer.from("commit_report"), selectorSeed(sourceChainSelector), root], this.ccip.offRamp),
      authority: this.payer.publicKey,
      systemProgram: SystemProgram.programId,
      sysvarInstructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      feeBillingSigner,
      feeQuoter,
      feeQuoterAllowedPriceUpdater: pda([Buffer.from("allowed_price_updater"), feeBillingSigner.toBuffer()], feeQuoter),
      feeQuoterConfig: pda([Buffer.from(SEEDS.config)], feeQuoter),
      rmnRemote: rmn,
      rmnRemoteCurses: pda([Buffer.from(SEEDS.curses)], rmn),
      rmnRemoteConfig: pda([Buffer.from(SEEDS.config)], rmn),
    };
  }

  private executeAccounts(sourceChainSelector: bigint, root: Buffer) {
    const rmn = new PublicKey(CCIP_PROGRAMS_1_6.rmn_remote);
    return {
      config: this.offRampConfig,
      referenceAddresses: pda([Buffer.from(SEEDS.referenceAddresses)], this.ccip.offRamp),
      sourceChain: pda([Buffer.from(SEEDS.sourceChain), selectorSeed(sourceChainSelector)], this.ccip.offRamp),
      commitReport: pda([Buffer.from("commit_report"), selectorSeed(sourceChainSelector), root], this.ccip.offRamp),
      offramp: this.ccip.offRamp,
      allowedOfframp: allowedOfframp(this.ccip.router, this.ccip.offRamp, sourceChainSelector),
      authority: this.payer.publicKey,
      systemProgram: SystemProgram.programId,
      sysvarInstructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      rmnRemote: rmn,
      rmnRemoteCurses: pda([Buffer.from(SEEDS.curses)], rmn),
      rmnRemoteConfig: pda([Buffer.from(SEEDS.config)], rmn),
    };
  }

  /**
   * The onRamp a message from `sourceChainSelector` carries and the sequence number the next commit must start
   * at, both read from the OffRamp's source-chain account. The OffRamp accepts exactly one onRamp per source
   * chain, as on a live lane: the placeholder from startup until the first explicit `requested` onRamp replaces
   * it through the OffRamp's own admin instruction. After that, a different `requested` onRamp is returned as is,
   * and the real OffRamp rejects the commit.
   */
  private async laneState(sourceChainSelector: bigint, requested?: Uint8Array): Promise<{ onRamp: Buffer; sequenceNumber: bigint }> {
    const sourceChain = pda([Buffer.from(SEEDS.sourceChain), selectorSeed(sourceChainSelector)], this.ccip.offRamp);
    const read = async () => this.programs.offRamp.account.sourceChain.fetchNullable(sourceChain, "confirmed");
    let state = await read();
    if (!state) {
      throw new Error(
        this.lane.fork
          ? `deliver: source chain ${sourceChainSelector} is not configured on the live OffRamp`
          : `deliver: source chain ${sourceChainSelector} is not configured; only ${EVM_CHAIN_SELECTOR} is`,
      );
    }
    const accepted = (): Buffer => Buffer.from(state.config.onRamp.bytes.slice(0, state.config.onRamp.len));
    // On a fork the live onRamp stays: a different `requested` one goes into the leaf and the live OffRamp's commit rejects it.
    if (this.lane.fork) return { onRamp: requested === undefined ? accepted() : Buffer.from(requested), sequenceNumber: BigInt(state.state.minSeqNr.toString()) };
    if (requested !== undefined) {
      const onRamp = Buffer.from(requested);
      if (accepted().equals(PLACEHOLDER_ON_RAMP_1_6) && !onRamp.equals(accepted())) {
        const padded = Buffer.alloc(64);
        onRamp.copy(padded);
        const update = await this.programs.offRamp.methods
          .updateSourceChainConfig(new BN(sourceChainSelector.toString()), {
            ...state.config,
            onRamp: { bytes: Array.from(padded), len: onRamp.length },
          })
          .accounts({ sourceChain, config: this.offRampConfig, authority: this.payer.publicKey })
          .instruction();
        await this.runtime.sendAndConfirm(new Transaction().add(update));
        state = await read();
      } else if (!onRamp.equals(accepted())) {
        // A different onRamp than the lane accepts: it goes into the leaf and the OffRamp's commit rejects it.
        return { onRamp, sequenceNumber: BigInt(state.state.minSeqNr.toString()) };
      }
    }
    return { onRamp: accepted(), sequenceNumber: BigInt(state.state.minSeqNr.toString()) };
  }

  private async sendInstructions(instructions: TransactionInstruction[]) {
    const message = new TransactionMessage({
      payerKey: this.payer.publicKey,
      recentBlockhash: (await this.connection.getLatestBlockhash()).blockhash,
      instructions,
    }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    transaction.sign([this.payer]);
    return sendForOutcome(this.runtime, transaction);
  }

  /** The execute account list does not always fit a legacy transaction, so its accounts go in a lookup table. */
  private async sendWithLookupTable(computeUnits: number, execute: TransactionInstruction) {
    const lookupTable = await writeLookupTable(this.runtime, execute.keys.map((key) => key.pubkey));
    const message = new TransactionMessage({
      payerKey: this.payer.publicKey,
      recentBlockhash: (await this.connection.getLatestBlockhash()).blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), execute],
    }).compileToV0Message([lookupTable]);
    const transaction = new VersionedTransaction(message);
    transaction.sign([this.payer]);
    return sendForOutcome(this.runtime, transaction);
  }
}
