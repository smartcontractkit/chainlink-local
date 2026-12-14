// Fork mode, EVM side: on a Hardhat 3 fork of Ethereum Sepolia or Ethereum mainnet,
// `readSvmSends()` reads the real CCIP 2.0 messages a transaction sent to Solana from the live OnRamp, and
// `routeForkFromSvm()` executes a message coming from Solana on the live OffRamp. Only the Router addresses are
// registered here; OnRamp and OffRamp are resolved on-chain.

import { Interface, getAddress, getBytes, hexlify, keccak256, toBeHex, type ContractTransactionReceipt, type Provider, type Signer } from "ethers";
import { decodeMessage } from "./codec.ts";
import type { SvmLocal } from "./local.ts";
import { rememberDeliveredToSolana, type EvmReceiptLike, type RouteResult } from "./route.ts";

/** A live lane between an EVM chain and a Solana cluster, both on CCIP 2.0. */
export interface SvmForkLane {
  chainId: number;
  /** The live CCIP Router of the EVM chain. */
  router: string;
  evmChainSelector: bigint;
  solanaChainSelector: bigint;
  cluster: "devnet" | "mainnet-beta";
  /** The CCIP-BnM token of the EVM chain and its Solana mint, when the lane has one (Sepolia <-> devnet). */
  ccipBnM?: { evmToken: string; solanaMint: string };
}

/** Live lanes by EVM chain id: Ethereum Sepolia <-> Solana devnet, Ethereum mainnet <-> Solana mainnet-beta. */
export const SVM_FORK_LANES: Readonly<Record<number, SvmForkLane>> = {
  11155111: {
    chainId: 11155111,
    router: "0x0BF3dE8c5D3e8A2B34D2BEeB17ABfCeBaf363A59",
    evmChainSelector: 16015286601757825753n,
    solanaChainSelector: 16423721717087811551n,
    cluster: "devnet",
    ccipBnM: { evmToken: "0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05", solanaMint: "3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6" },
  },
  1: {
    chainId: 1,
    router: "0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D",
    evmChainSelector: 5009297550715157269n,
    solanaChainSelector: 124615329519749607n,
    cluster: "mainnet-beta",
  },
};

/** The lane of the chain `provider` is connected to. Throws a clear error for other chains. */
export async function svmForkLane(provider: Pick<Provider, "getNetwork">): Promise<SvmForkLane> {
  const { chainId } = await provider.getNetwork();
  const lane = SVM_FORK_LANES[Number(chainId)];
  if (!lane) {
    throw new Error(
      `No live Solana lane registered for chain id ${chainId}. Fork Ethereum Sepolia (11155111) or Ethereum mainnet (1).`,
    );
  }
  return lane;
}

// `OnRamp.CCIPMessageSent` of CCIP 2.0.0 (`@chainlink/contracts-ccip/contracts/onRamp/OnRamp.sol`, `Receipt` struct
// from the same file).
const ONRAMP_2_0 = new Interface([
  "event CCIPMessageSent(uint64 indexed destChainSelector, address indexed sender, bytes32 indexed messageId, address feeToken, uint256 tokenAmountBeforeTokenPoolFees, bytes encodedMessage, (address issuer, uint32 destGasLimit, uint32 destBytesOverhead, uint256 feeTokenAmount, bytes extraArgs)[] receipts, bytes[] verifierBlobs)",
]);
const CCIP_MESSAGE_SENT_TOPIC = ONRAMP_2_0.getEvent("CCIPMessageSent")!.topicHash;

const ROUTER = new Interface([
  "function getOnRamp(uint64 destChainSelector) view returns (address)",
  "function getOffRamps() view returns (tuple(uint64 sourceChainSelector, address offRamp)[])",
]);
const OFFRAMP = new Interface([
  "function typeAndVersion() view returns (string)",
  "function getSourceChainConfig(uint64 sourceChainSelector) view returns (tuple(address router, bool isEnabled, bytes[] onRamps, address[] defaultCCVs, address[] laneMandatedCCVs))",
  "function getCCVsForMessage(bytes encodedMessage) view returns (address[] requiredCCVs, address[] optionalCCVs, uint8 threshold)",
  "function execute(bytes encodedMessage, address[] ccvs, bytes[] verifierResults, uint32 gasLimitOverride)",
  "event ExecutionStateChanged(uint64 indexed sourceChainSelector, uint64 indexed messageNumber, bytes32 indexed messageId, uint8 state, bytes returnData)",
  "error ReceiverError(bytes err)",
  "error TokenHandlingError(address target, bytes err)",
  "error NoStateProgressMade(bytes32 messageId, bytes err)",
  "error SkippedAlreadyExecutedMessage(bytes32 messageId, uint64 sourceChainSelector, uint64 messageNumber)",
  "error InsufficientGasToCompleteTx(bytes4 err)",
  "error InvalidOnRamp(bytes got)",
  "error InvalidOffRamp(address expected, bytes got)",
  "error InvalidMessageDestChainSelector(uint64 messageDestChainSelector)",
  "error InvalidGasLimitOverride(uint32 messageGasLimit, uint32 gasLimitOverride)",
  "error SourceChainNotEnabled(uint64 sourceChainSelector)",
  "error CursedByRMN(uint64 sourceChainSelector)",
  "error RequiredCCVMissing(address requiredCCV)",
  "error InboundImplementationNotFound(address ccvAddress, bytes verifierResults)",
  "error InvalidOptionalThreshold(uint8 wanted, uint256 got)",
  "error NotACompatiblePool(address notPool)",
  "error Error(string reason)",
  "error Panic(uint256 code)",
]);
// The CCVs of a live lane are `VersionedVerifierResolver`s: the owner can point a verifier-results version at any contract.
const RESOLVER = new Interface([
  "function owner() view returns (address)",
  "function getInboundImplementation(bytes verifierResults) view returns (address)",
  "function applyInboundImplementationUpdates((bytes4 version, address verifier)[] implementations)",
]);

/** A CCIP 2.0 message sent to Solana, as the OnRamp emitted it. */
export interface SvmSend {
  messageId: string;
  destChainSelector: bigint;
  /** The wire-format message (`MessageV1Codec`). `keccak256(encodedMessage) === messageId`. */
  encodedMessage: Uint8Array;
  /** The OnRamp that emitted the event. */
  onRamp: string;
}

/**
 * Finds the CCIP 2.0 messages the transaction of `receipt` sent to Solana, in log order. Each event must come from the
 * live OnRamp the Router has for its destination (`Router.getOnRamp`), and `keccak256(encodedMessage)` must equal the
 * message id; otherwise this throws. Returns `[]` when the transaction sent none.
 */
export async function readSvmSends(receipt: EvmReceiptLike, options: { provider: Provider }): Promise<SvmSend[]> {
  const { provider } = options;
  const lane = await svmForkLane(provider);
  const sends: SvmSend[] = [];
  for (const log of receipt.logs) {
    if (log.topics[0] !== CCIP_MESSAGE_SENT_TOPIC) continue;
    const event = ONRAMP_2_0.parseLog({ topics: [...log.topics], data: log.data });
    if (!event || event.args.destChainSelector !== lane.solanaChainSelector) continue;
    const onRamp = await liveOnRamp(provider, lane);
    if (getAddress(log.address) !== onRamp) {
      throw new Error(`readSvmSends: CCIPMessageSent came from ${log.address}, not the live OnRamp ${onRamp} of the Router`);
    }
    const encodedMessage = getBytes(event.args.encodedMessage as string);
    const messageId = event.args.messageId as string;
    if (keccak256(encodedMessage) !== messageId) {
      throw new Error(`readSvmSends: keccak256(encodedMessage) does not match messageId ${messageId}`);
    }
    sends.push({ messageId, destChainSelector: lane.solanaChainSelector, encodedMessage, onRamp });
  }
  return sends;
}

/**
 * Fork mode, EVM -> Solana: delivers every CCIP 2.0 message the transaction of `receipt` sent to Solana, on a Hardhat 3
 * fork of Ethereum Sepolia or Ethereum mainnet, to `svm` (`startSvmFork` of the matching cluster), in log order. Each
 * message is the live OnRamp's own encoding (`readSvmSends`), run with `svm.deliverEncoded` and the compute-unit limit
 * the OnRamp encoded. Returns one result per message, with `evmMessageId` (equal to the Solana id on CCIP 2.0);
 * `retryToSvm(svm, evmMessageId)` retries a failure. Throws when the receipt sent nothing to Solana or `svm` forks
 * another cluster.
 */
export async function routeForkToSvm(svm: SvmLocal, receipt: EvmReceiptLike, options: { provider: Provider }): Promise<RouteResult[]> {
  const lane = await svmForkLane(options.provider);
  if (svm.ccip.chainSelector !== lane.solanaChainSelector) {
    throw new Error(
      `routeForkToSvm: the EVM fork (chain id ${lane.chainId}) sends to Solana ${lane.cluster} (selector ${lane.solanaChainSelector}), ` +
        `but svm runs chain selector ${svm.ccip.chainSelector}. Use startSvmFork({ cluster: "${lane.cluster}" }).`,
    );
  }
  const sends = await readSvmSends(receipt, options);
  if (sends.length === 0) {
    throw new Error(`routeForkToSvm: the receipt has no CCIPMessageSent to Solana ${lane.cluster} from the live OnRamp`);
  }
  const results: RouteResult[] = [];
  for (const send of sends) {
    const { executionGasLimit } = decodeMessage(send.encodedMessage);
    const result = await svm.deliverEncoded(send.encodedMessage, executionGasLimit > 0 ? { computeUnits: executionGasLimit } : {});
    rememberDeliveredToSolana(svm, send.messageId, result.messageId);
    results.push({ ...result, evmMessageId: send.messageId });
  }
  return results;
}

async function liveOnRamp(provider: Provider, lane: SvmForkLane): Promise<string> {
  const raw = await provider.call({ to: lane.router, data: ROUTER.encodeFunctionData("getOnRamp", [lane.solanaChainSelector]) });
  return getAddress(ROUTER.decodeFunctionResult("getOnRamp", raw)[0] as string);
}

/** The live CCIP 2.x OffRamp the Router has for messages from Solana. */
async function liveOffRamp(provider: Provider, lane: SvmForkLane): Promise<string> {
  const raw = await provider.call({ to: lane.router, data: ROUTER.encodeFunctionData("getOffRamps") });
  const offRamps = ROUTER.decodeFunctionResult("getOffRamps", raw)[0] as { sourceChainSelector: bigint; offRamp: string }[];
  for (const { sourceChainSelector, offRamp } of offRamps) {
    if (sourceChainSelector !== lane.solanaChainSelector) continue;
    const version = await provider.call({ to: offRamp, data: OFFRAMP.encodeFunctionData("typeAndVersion") });
    if ((OFFRAMP.decodeFunctionResult("typeAndVersion", version)[0] as string).startsWith("OffRamp 2.")) return getAddress(offRamp);
  }
  throw new Error(`No CCIP 2.x OffRamp for source chain selector ${lane.solanaChainSelector} on Router ${lane.router}`);
}

/** The parts of a Hardhat 3 network connection (with `@nomicfoundation/hardhat-ethers`) this module uses. */
export interface EvmForkConnection {
  provider: { request(args: { method: string; params?: unknown[] }): Promise<unknown> };
  ethers: { provider: Provider; getSigner(address: string): Promise<Signer>; getSigners(): Promise<Signer[]> };
}

export interface RouteForkFromSvmOptions {
  /**
   * Gas limit of the receiver call, as `OffRamp.execute`'s `gasLimitOverride`. Default 0: the message's own limit. A
   * non-zero value below the message's limit throws, as the OffRamp rejects it. Use it to retry a receiver that ran out of gas.
   */
  gasLimitOverride?: bigint;
}

export interface RouteForkFromSvmResult {
  /** The CCIP 2.0 message id: `keccak256(encodedMessage)`. */
  messageId: string;
  state: "Success" | "Failure";
  /** The gas limit of the receiver call: `gasLimitOverride` when given, else the one the message asked for. */
  gasLimit: bigint;
  /** Always `undefined`: the live OffRamp does not report the receiver's gas. */
  gasUsed?: bigint;
  /**
   * For a Failure: the decoded reason, e.g. the receiver's revert reason. A receiver that reverts with no data (what
   * running out of gas looks like) says so, names `gasLimit` and points at `gasLimitOverride`.
   */
  error?: string;
  evmTransactionHash: string;
  receipt: ContractTransactionReceipt;
}

/** Version tag of the verifier results this module passes: the ASCII of "FORK" in a `bytes4`. */
const FORK_VERSION = "0x464f524b";
/** Init code of a contract whose runtime is a single STOP: every call succeeds with empty returndata. */
const NOOP_VERIFIER_INIT_CODE = "0x6001600c60003960016000f300";
const NOOP_VERIFIER_RUNTIME = "0x00";
/** Gas on top of the receiver's gas limit for the OffRamp's own work: verification, token release, state. */
const EXECUTE_GAS_OVERHEAD = 2_000_000n;
const MAX_GAS_LIMIT_OVERRIDE = 0xffffffffn;
const SUCCESS_STATE = 2n;

function decodeInnerRevert(data: string): string {
  if (data === "0x" || data === "") return "reverted with no data";
  try {
    const error = OFFRAMP.parseError(data);
    if (error?.name === "Error") return `reverted: ${error.args[0]}`;
    if (error?.name === "Panic") return `panic code ${error.args[0]}`;
    if (error) return `${error.name}(${error.args.map(String).join(", ")})`;
  } catch {
    // Not a known error, or cut at `Internal.MAX_RET_BYTES` (132 bytes): fall through to the raw data.
  }
  return `reverted with ${data}`;
}

/** What `describeOffRampError` needs to find out why a receiver reverted when the OffRamp's data lost the reason. */
interface ReplayContext {
  router: string;
  messageId: string;
  decoded: ReturnType<typeof decodeMessage>;
}

const CCIP_RECEIVE = new Interface([
  "function ccipReceive((bytes32 messageId, uint64 sourceChainSelector, bytes sender, bytes data, (address token, uint256 amount)[] destTokenAmounts) message)",
]);
const RECEIVER_ERROR_SELECTOR = OFFRAMP.getError("ReceiverError")!.selector;

/**
 * The OffRamp cuts the receiver's revert data to `Internal.MAX_RET_BYTES` (132 bytes), which loses the reason. The failed
 * attempt was rolled back, so the receiver is called again as the Router would, with `eth_call`, to read it.
 */
async function replayReceiverCall(provider: Provider, context: ReplayContext, gasLimit: bigint): Promise<string | undefined> {
  const { decoded, messageId, router } = context;
  const data = CCIP_RECEIVE.encodeFunctionData("ccipReceive", [
    { messageId, sourceChainSelector: decoded.sourceChainSelector, sender: hexlify(decoded.sender), data: hexlify(decoded.data), destTokenAmounts: [] },
  ]);
  try {
    await provider.call({ from: router, to: hexlify(decoded.receiver), data, gasLimit });
  } catch (error) {
    const revert = revertData(error);
    if (revert) return `receiver ${decodeInnerRevert(revert)}`;
  }
  return undefined;
}

/** A readable form of an OffRamp error: the `returnData` of a failed execution, or the data of a revert. */
async function describeOffRampError(provider: Provider, data: string, gasLimit: bigint, context: ReplayContext): Promise<string> {
  let error;
  try {
    error = OFFRAMP.parseError(data);
  } catch {
    // Cut at 132 bytes: only a ReceiverError can be recovered.
    return (data.startsWith(RECEIVER_ERROR_SELECTOR) && (await replayReceiverCall(provider, context, gasLimit))) || decodeInnerRevert(data);
  }
  if (!error) return decodeInnerRevert(data);
  switch (error.name) {
    case "ReceiverError": {
      if (error.args[0] === "0x") {
        return (
          `receiver ran out of gas or reverted without data (gas limit ${gasLimit}); ` +
          `if it ran out of gas, route it again with { gasLimitOverride } above ${gasLimit}`
        );
      }
      const inner = decodeInnerRevert(error.args[0] as string);
      return inner.startsWith("reverted with 0x") ? (await replayReceiverCall(provider, context, gasLimit)) ?? `receiver ${inner}` : `receiver ${inner}`;
    }
    case "TokenHandlingError":
      return `token pool ${error.args[0]} ${decodeInnerRevert(error.args[1] as string)}`;
    case "NoStateProgressMade":
      return `the retry made no progress (the message failed again): ${await describeOffRampError(provider, error.args[1] as string, gasLimit, context)}`;
    case "SkippedAlreadyExecutedMessage":
      return `message ${error.args[0]} was already executed successfully`;
    case "InsufficientGasToCompleteTx":
      return `not enough gas to complete the transaction (${error.args[0]}); this is a bug of routeForkFromSvm's gas limit`;
    case "Error":
    case "Panic":
      return decodeInnerRevert(data);
    default:
      return `${error.name}(${error.args.map(String).join(", ")})`;
  }
}

/** The revert data of an ethers / Hardhat error, wherever the library put it. */
function revertData(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown): string | undefined => {
    if (!value || typeof value !== "object" || seen.has(value)) return undefined;
    seen.add(value);
    const { data, error: inner, info, cause } = value as Record<string, unknown>;
    if (typeof data === "string" && /^0x[0-9a-fA-F]*$/.test(data) && data.length >= 10) return data;
    return visit(data) ?? visit(inner) ?? visit(info) ?? visit(cause);
  };
  return visit(error);
}

const toHex = (bytes: Uint8Array) => hexlify(bytes).toLowerCase();

/**
 * Makes the OffRamp accept a `FORK` verifier result for each of `ccvs`: the live CCVs are `VersionedVerifierResolver`s,
 * so their owner (impersonated here, the one cheatcode) points version `0x464f524b` at a no-op verifier. Idempotent.
 */
async function takeOverCcvs(connection: EvmForkConnection, ccvs: string[]): Promise<void> {
  const { provider } = connection.ethers;
  let noop: string | undefined;
  for (const ccv of ccvs) {
    const current = await provider
      .call({ to: ccv, data: RESOLVER.encodeFunctionData("getInboundImplementation", [FORK_VERSION]) })
      .then((raw) => RESOLVER.decodeFunctionResult("getInboundImplementation", raw)[0] as string)
      .catch(() => undefined);
    if (current && (await provider.getCode(current)) === NOOP_VERIFIER_RUNTIME) continue;
    let owner: string;
    try {
      owner = getAddress(RESOLVER.decodeFunctionResult("owner", await provider.call({ to: ccv, data: RESOLVER.encodeFunctionData("owner") }))[0] as string);
    } catch {
      throw new Error(`routeForkFromSvm: the lane's CCV ${ccv} is not a VersionedVerifierResolver (no owner()); cannot run the live OffRamp on a fork`);
    }
    if (!noop) {
      const [deployer] = await connection.ethers.getSigners();
      const deployment = await (await deployer.sendTransaction({ data: NOOP_VERIFIER_INIT_CODE })).wait();
      noop = deployment!.contractAddress!;
    }
    await connection.provider.request({ method: "hardhat_impersonateAccount", params: [owner] });
    try {
      await connection.provider.request({ method: "hardhat_setBalance", params: [owner, toBeHex(10n ** 20n)] }); // 100 ETH
      const signer = await connection.ethers.getSigner(owner);
      const data = RESOLVER.encodeFunctionData("applyInboundImplementationUpdates", [[{ version: FORK_VERSION, verifier: noop }]]);
      await (await signer.sendTransaction({ to: ccv, data })).wait();
    } finally {
      await connection.provider.request({ method: "hardhat_stopImpersonatingAccount", params: [owner] });
    }
  }
}

/**
 * Fork mode, Solana -> EVM: executes CCIP 2.0 messages sent from Solana on the live OffRamp of a Hardhat 3 fork of
 * Ethereum Sepolia or Ethereum mainnet, as `CCIPLocalSimulatorFork` does for EVM lanes.
 *
 * - `connection`: the `network.connect()` result of the fork, with `hardhat-ethers`; its first signer sends the transactions.
 * - `messages`: one message, or an array, each with its `encodedMessage` (`SvmSentMessage` from `svm.send`, or hand-built
 *   with `encodeMessage`).
 *
 * The live OffRamp runs: the source chain, the onRamp, the OffRamp address and destination chain in the message, the
 * RMN curse, the execution state, the gas limit override, the token pool and the Router call to the receiver. The one
 * cheatcode: nobody has the live committee's keys, so the verifier (CCV) owner is impersonated once to point a `FORK`
 * verifier-results version at a no-op verifier, and the impersonation stops afterwards. Only the fork's state changes.
 *
 * All messages are checked in TypeScript before any runs (source selector, onRamp, OffRamp, destination selector,
 * `gasLimitOverride`), for a readable error. Each runs with an explicit transaction gas of its limit plus 2,000,000
 * (an estimate undershoots, and the OffRamp would record a Failure). A receiver or token failure does not throw: it
 * returns `state: "Failure"`. Call again to retry, with `{ gasLimitOverride }` above the message's limit when the receiver
 * ran out of gas. A message already executed, or a retry that fails again, throws with the decoded reason.
 */
export async function routeForkFromSvm(
  connection: EvmForkConnection,
  messages: { encodedMessage?: Uint8Array } | { encodedMessage?: Uint8Array }[],
  options: RouteForkFromSvmOptions = {},
): Promise<RouteForkFromSvmResult[]> {
  const gasLimitOverride = options.gasLimitOverride ?? 0n;
  if (typeof gasLimitOverride !== "bigint" || gasLimitOverride < 0n || gasLimitOverride > MAX_GAS_LIMIT_OVERRIDE) {
    throw new Error(
      `routeForkFromSvm: gasLimitOverride must be a bigint from 0 (no override) to ${MAX_GAS_LIMIT_OVERRIDE}, got ${String(gasLimitOverride)}`,
    );
  }
  const list = Array.isArray(messages) ? messages : [messages];
  if (list.length === 0) throw new Error("routeForkFromSvm: no message to route");

  const { provider } = connection.ethers;
  const lane = await svmForkLane(provider);
  const offRampAddress = await liveOffRamp(provider, lane);
  const configRaw = await provider.call({ to: offRampAddress, data: OFFRAMP.encodeFunctionData("getSourceChainConfig", [lane.solanaChainSelector]) });
  const config = OFFRAMP.decodeFunctionResult("getSourceChainConfig", configRaw)[0] as { isEnabled: boolean; onRamps: string[] };
  if (!config.isEnabled) throw new Error(`routeForkFromSvm: the OffRamp ${offRampAddress} has Solana ${lane.cluster} disabled`);
  const onRamps = config.onRamps.map((onRamp) => onRamp.toLowerCase());

  const prepared = list.map((message, index) => {
    if (!message.encodedMessage) {
      throw new Error(`routeForkFromSvm: message ${index} has no encodedMessage: only CCIP 2.0 messages run on the live OffRamp`);
    }
    const encodedMessage = message.encodedMessage;
    const decoded = decodeMessage(encodedMessage);
    const messageId = keccak256(encodedMessage);
    const name = `routeForkFromSvm: message ${messageId}`;
    if (decoded.sourceChainSelector !== lane.solanaChainSelector) {
      throw new Error(`${name} has source chain selector ${decoded.sourceChainSelector}, not Solana ${lane.cluster} (${lane.solanaChainSelector})`);
    }
    if (decoded.destChainSelector !== lane.evmChainSelector) {
      throw new Error(`${name} is for chain selector ${decoded.destChainSelector}, but this fork is ${lane.evmChainSelector} (InvalidMessageDestChainSelector)`);
    }
    if (!onRamps.includes(toHex(decoded.onRampAddress))) {
      throw new Error(
        `${name} has onRamp ${toHex(decoded.onRampAddress)}, which the OffRamp does not accept for Solana ${lane.cluster} (InvalidOnRamp). ` +
          `Accepted: ${onRamps.join(", ")}`,
      );
    }
    if (toHex(decoded.offRampAddress) !== offRampAddress.toLowerCase()) {
      throw new Error(`${name} targets OffRamp ${toHex(decoded.offRampAddress)}, but the live one is ${offRampAddress} (InvalidOffRamp)`);
    }
    const messageLimit = BigInt(decoded.ccipReceiveGasLimit);
    if (gasLimitOverride !== 0n && gasLimitOverride < messageLimit) {
      throw new Error(
        `${name}: gasLimitOverride ${gasLimitOverride} is below the gas limit ${messageLimit}, which the OffRamp rejects ` +
          `(InvalidGasLimitOverride). Use 0 for no override, or at least ${messageLimit}`,
      );
    }
    return { encodedMessage, messageId, decoded, gasLimit: gasLimitOverride !== 0n ? gasLimitOverride : messageLimit };
  });

  const [sender] = await connection.ethers.getSigners();
  const results: RouteForkFromSvmResult[] = [];
  for (const { encodedMessage, messageId, decoded, gasLimit } of prepared) {
    const replay: ReplayContext = { router: lane.router, messageId, decoded };
    const raw = await provider.call({ to: offRampAddress, data: OFFRAMP.encodeFunctionData("getCCVsForMessage", [encodedMessage]) });
    const { requiredCCVs, optionalCCVs, threshold } = OFFRAMP.decodeFunctionResult("getCCVsForMessage", raw).toObject();
    const ccvs = [...(requiredCCVs as string[]), ...(optionalCCVs as string[]).slice(0, Number(threshold))];
    await takeOverCcvs(connection, ccvs);

    const data = OFFRAMP.encodeFunctionData("execute", [encodedMessage, ccvs, ccvs.map(() => FORK_VERSION), gasLimitOverride]);
    let receipt: ContractTransactionReceipt | null;
    try {
      const transaction = await sender.sendTransaction({ to: offRampAddress, data, gasLimit: gasLimit + EXECUTE_GAS_OVERHEAD });
      receipt = (await transaction.wait()) as ContractTransactionReceipt | null;
    } catch (error) {
      const revert = revertData(error);
      if (revert) throw new Error(`routeForkFromSvm: message ${messageId}: ${await describeOffRampError(provider, revert, gasLimit, replay)}`);
      throw error;
    }
    if (!receipt || receipt.status !== 1) throw new Error(`routeForkFromSvm: OffRamp.execute transaction for message ${messageId} reverted`);

    const event = receipt.logs
      .filter((log) => getAddress(log.address) === offRampAddress)
      .map((log) => OFFRAMP.parseLog({ topics: [...log.topics], data: log.data }))
      .find((parsed) => parsed?.name === "ExecutionStateChanged" && parsed.args.messageId === messageId);
    if (!event) throw new Error(`routeForkFromSvm: no ExecutionStateChanged for message ${messageId} in transaction ${receipt.hash}`);
    const success = event.args.state === SUCCESS_STATE;
    results.push({
      messageId,
      state: success ? "Success" : "Failure",
      gasLimit,
      ...(success ? {} : { error: await describeOffRampError(provider, event.args.returnData as string, gasLimit, replay) }),
      evmTransactionHash: receipt.hash,
      receipt,
    });
  }
  return results;
}
