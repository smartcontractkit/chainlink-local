// Transaction helpers shared by the CCIP 2.0 and 1.6 lanes: running a transaction without preflight, the
// lookup table for long account lists, and the readable failure reason.

import {
  AddressLookupTableAccount,
  Keypair,
  PublicKey,
  type VersionedTransaction,
} from "@solana/web3.js";
import { ADDRESS_LOOKUP_TABLE_PROGRAM } from "./constants.ts";
import type { SvmRuntime } from "./runtime.ts";

export const DEFAULT_COMPUTE_UNITS = 200_000;
/**
 * Added on top of the message's `computeUnits` when a token is delivered, as a live executor covers the token's
 * destination gas overhead (charged separately by the FeeQuoter) on top of the receiver's compute units: the pool
 * CPI, the mint and (on 2.0) the receiver's token account creation took 170,000 to 255,000 compute units in total.
 */
export const TOKEN_COMPUTE_UNITS = 300_000;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

export interface CheckedDeliver {
  /** The compute-unit limit of the execution transaction. */
  computeUnits: number;
  receiverAccounts: PublicKey[];
  receiverWritableBitmap: bigint;
  data: Buffer;
}

/** The `deliver()` arguments both lanes validate the same way, with the optional ones defaulted. */
export function checkDeliverOptions(options: {
  receiverProgram?: PublicKey;
  receiverAccounts?: PublicKey[];
  receiverWritableBitmap?: bigint;
  data?: string | Uint8Array;
  token?: { evmToken: string; amount: bigint; receiver: PublicKey };
  computeUnits?: number;
  onRampAddress?: Uint8Array;
}): CheckedDeliver {
  const computeUnits = (options.computeUnits ?? DEFAULT_COMPUTE_UNITS) + (options.token ? TOKEN_COMPUTE_UNITS : 0);
  // 0 is not misuse: a CCIP 2.0 EVM send accepts it, so the message runs and Solana decides the outcome.
  if (!Number.isInteger(computeUnits) || computeUnits < 0) {
    throw new Error(`deliver: computeUnits must be a non-negative integer, got ${computeUnits}`);
  }
  const receiverAccounts = options.receiverAccounts ?? [];
  const receiverWritableBitmap = options.receiverWritableBitmap ?? 0n;
  const data = typeof options.data === "string" ? Buffer.from(options.data) : Buffer.from(options.data ?? []);
  if (
    (options.receiverProgram !== undefined && !(options.receiverProgram instanceof PublicKey)) ||
    !receiverAccounts.every((a) => a instanceof PublicKey)
  ) {
    throw new Error("deliver: receiverProgram and receiverAccounts must be PublicKeys");
  }
  const bitmap = receiverWritableBitmap;
  if (typeof bitmap !== "bigint" || bitmap < 0n || bitmap > MAX_UINT64) {
    throw new Error(`deliver: receiverWritableBitmap must be a bigint in 0..2^64-1, got ${String(bitmap)}`);
  }
  if (options.receiverProgram === undefined) {
    if (!options.token) throw new Error("deliver: receiverProgram is required unless a token is delivered");
    if (receiverAccounts.length > 0 || bitmap !== 0n || data.length > 0) {
      throw new Error("deliver: a token-only delivery (no receiverProgram) cannot carry receiverAccounts, receiverWritableBitmap or data");
    }
  }
  if (options.token) {
    const { amount, receiver } = options.token;
    if (typeof amount !== "bigint" || amount < 0n || amount > MAX_UINT256) {
      throw new Error(`deliver: token.amount must be a bigint in 0..2^256-1 (source units), got ${String(amount)}`);
    }
    if (!(receiver instanceof PublicKey)) throw new Error("deliver: token.receiver must be a PublicKey");
  }
  // No other pre-checks: a bitmap with stray bits, a receiver that is not a program and a compute-unit
  // limit above the runtime's cap are all accepted by a CCIP EVM send, and fail (or not) on Solana.
  if (options.onRampAddress !== undefined && options.onRampAddress.length !== 20) {
    throw new Error(`deliver: onRampAddress must be 20 bytes, got ${options.onRampAddress.length}`);
  }
  return { computeUnits, receiverAccounts, receiverWritableBitmap, data };
}

/** Sends without preflight (so a failing execution still lands) and reads its logs and compute units. */
export async function sendForOutcome(runtime: SvmRuntime, transaction: VersionedTransaction) {
  const { connection } = runtime;
  const signature = await connection.sendRawTransaction(transaction.serialize(), { skipPreflight: true });
  const deadline = Date.now() + 30_000;
  let fetched = null;
  while (Date.now() < deadline && !fetched) {
    fetched = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!fetched) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!fetched?.meta) throw new Error(`deliver: transaction ${signature} was not confirmed within 30s`);
  return {
    signature,
    /** The confirmed transaction, for callers that read its inner instructions. */
    transaction: fetched,
    err: fetched.meta.err,
    logs: fetched.meta.logMessages ?? [],
    computeUnitsUsed: fetched.meta.computeUnitsConsumed ?? 0,
  };
}

/** Creates an active lookup table holding `addresses` by writing the account directly, at `key` (default: a new address). */
export async function writeLookupTable(
  runtime: SvmRuntime,
  addresses: PublicKey[],
  key: PublicKey = Keypair.generate().publicKey,
): Promise<AddressLookupTableAccount> {
  // Layout: u32 type (1 = table) | u64 deactivation slot (max = active) | u64 last extended slot |
  // u8 start index | Option<Pubkey> authority (none) | u16 padding | addresses.
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1, 0);
  header.writeBigUInt64LE(0xffffffffffffffffn, 4);
  const data = Buffer.concat([header, ...addresses.map((address) => address.toBuffer())]);
  await runtime.setAccount(key, {
    lamports: await runtime.connection.getMinimumBalanceForRentExemption(data.length),
    owner: ADDRESS_LOOKUP_TABLE_PROGRAM,
    data,
  });
  const table = (await runtime.connection.getAddressLookupTable(key)).value;
  if (!table) throw new Error("deliver: the lookup table was not created");
  return table;
}

/** Solana's per-transaction compute-unit cap. */
const MAX_TRANSACTION_COMPUTE_UNITS = 1_400_000;

/** The compute-unit limit of a retry: `requested`, else `previous`. Throws above Solana's cap of 1,400,000. */
export function checkRetryComputeUnits(requested: number | undefined, previous: number): number {
  const units = requested ?? previous;
  if (!Number.isInteger(units) || units < 0 || units > MAX_TRANSACTION_COMPUTE_UNITS) {
    throw new Error(`retry: computeUnits must be an integer from 0 to ${MAX_TRANSACTION_COMPUTE_UNITS.toLocaleString("en-US")} (Solana's limit per transaction), got ${units}`);
  }
  return units;
}

/**
 * Turns a failed transaction into a sentence: the Anchor error, the compute budget, the heap, or the raw error.
 * `receiver` is the message's receiver program, named when it is not deployed.
 */
export function describeFailure(err: unknown, logs: string[], used: number, limit: number, receiver?: PublicKey): string {
  const anchorLine = logs.find((line) => line.includes("AnchorError"));
  if (anchorLine) {
    const message = anchorLine.replace(/^Program log: /, "");
    const account = /caused by account: (\w+)/.exec(message)?.[1];
    // The first `failed:` line is the innermost program: the receiver, not the OffRamp that called it.
    const program = logs.find((line) => /^Program \w+ failed: /.test(line))?.split(" ")[1];
    const hint = anchorHint(message, account, program);
    return hint ? `${message} ${hint}` : message;
  }
  if (/exceeded CUs meter|ComputationalBudgetExceeded/.test(logs.join("\n") + JSON.stringify(err))) {
    return `compute budget exceeded: used ${used} of ${limit} compute units; raise computeUnits`;
  }
  if (/UnsupportedProgramId/.test(JSON.stringify(err))) {
    // The OffRamp could not CPI into the receiver: no program is deployed at that address, or it is not executable.
    const program = receiver ? `the receiver program ${receiver.toBase58()}` : "the receiver program";
    return `${program} is not deployed or not executable (${JSON.stringify(err)}); deploy it with svm.deployProgram, then retry`;
  }
  const outOfMemory = logs.findIndex((line) => line.includes("memory allocation failed, out of memory"));
  if (outOfMemory !== -1) {
    // `Program <id> failed: ...` follows the panic and names the program that ran out.
    const program = logs.slice(outOfMemory).find((line) => / failed: /.test(line))?.split(" ")[1] ?? "a program";
    return `${program} ran out of heap (memory allocation failed, out of memory); see "Receiver account limits" in the README`;
  }
  const lastLog = logs.filter((line) => line.startsWith("Program log:")).at(-1);
  // A SOL transfer that failed (the CCIP fee, a rent deposit) logs `Transfer: insufficient lamports <have>, need <need>`.
  const lamports = logs.find((line) => line.startsWith("Transfer: insufficient lamports"));
  return `${JSON.stringify(err)}${lastLog ? ` (${lastLog.replace(/^Program log: /, "")})` : ""}${lamports ? `: ${lamports}; fund the sender with SOL` : ""}`;
}

/** Guidance for the Anchor errors a receiver returns when the message's accounts do not fit it. */
function anchorHint(message: string, account?: string, program?: string): string | undefined {
  if (message.includes("AccountNotEnoughKeys")) {
    return `${program ?? "The receiver"} expects an account (${account ?? "unknown"}) that is not in the message's accounts: add it to receiverAccounts, in the order the receiver expects.`;
  }
  if (message.includes("AccountNotInitialized")) {
    return `The account ${account ?? "the receiver reads"} has not been created: initialise the receiver (or, for an allowlist, approve the sender), then retry.`;
  }
  if (message.includes("ConstraintSeeds")) {
    return `The account ${account ?? "passed"} is not the address ${program ?? "the receiver"} derives for this message: check the account order and the sender.`;
  }
}
