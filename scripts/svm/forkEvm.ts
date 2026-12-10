// Fork mode, EVM side: on a Hardhat 3 fork of a chain with a live Solana lane (`SVM_FORK_LANES`), `readSvmSends()` reads
// the real messages a transaction sent to Solana from the live OnRamp, `routeForkToSvm()` delivers them to a Solana
// fork, and `routeForkFromSvm()` executes a message coming from Solana on the live OffRamp. The lanes run CCIP 2.0 or
// CCIP 1.6. Only the Router addresses are registered here; OnRamp and OffRamp are resolved on-chain.

import {
  Interface,
  Wallet,
  ZeroHash,
  AbiCoder,
  concat,
  getAddress,
  getBytes,
  hexlify,
  keccak256,
  toBeHex,
  toUtf8Bytes,
  zeroPadBytes,
  zeroPadValue,
  type ContractTransactionReceipt,
  type Provider,
  type Signer,
} from "ethers";
import { decodeMessage } from "./codec.ts";
import type { DeliverResult, SvmLocal } from "./local.ts";
import { rememberDeliveredToSolana, type EvmReceiptLike, type RouteResult } from "./route.ts";
import type { SvmSentMessage } from "./send.ts";

/** A live lane between an EVM chain and a Solana cluster, on CCIP 2.0 or CCIP 1.6. */
export interface SvmForkLane {
  chainId: number;
  /** The CCIP version of the lane's live OnRamp and OffRamp. */
  ccipVersion: "2.0" | "1.6";
  /** The live CCIP Router of the EVM chain. */
  router: string;
  evmChainSelector: bigint;
  solanaChainSelector: bigint;
  cluster: "devnet" | "mainnet-beta";
  /** The CCIP-BnM token of the EVM chain and its Solana mint, when the lane has one (the testnet lanes). */
  ccipBnM?: { evmToken: string; solanaMint: string };
}

const DEVNET_BNM_MINT = "3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6";
const DEVNET_SELECTOR = 16423721717087811551n;
const MAINNET_BETA_SELECTOR = 124615329519749607n;

/**
 * Live lanes by EVM chain id. CCIP 2.0: Ethereum Sepolia <-> Solana devnet, Ethereum mainnet <-> Solana mainnet-beta.
 * CCIP 1.6: Arbitrum Sepolia, Base Sepolia and BNB Chain testnet <-> devnet; Arbitrum, Base and BNB Chain <-> mainnet-beta.
 */
export const SVM_FORK_LANES: Readonly<Record<number, SvmForkLane>> = {
  11155111: {
    chainId: 11155111,
    ccipVersion: "2.0",
    router: "0x0BF3dE8c5D3e8A2B34D2BEeB17ABfCeBaf363A59",
    evmChainSelector: 16015286601757825753n,
    solanaChainSelector: 16423721717087811551n,
    cluster: "devnet",
    ccipBnM: { evmToken: "0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05", solanaMint: "3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6" },
  },
  1: {
    chainId: 1,
    ccipVersion: "2.0",
    router: "0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D",
    evmChainSelector: 5009297550715157269n,
    solanaChainSelector: 124615329519749607n,
    cluster: "mainnet-beta",
  },
  421614: {
    chainId: 421614,
    ccipVersion: "1.6",
    router: "0x2a9C5afB0d0e4BAb2BCdaE109EC4b0c4Be15a165",
    evmChainSelector: 3478487238524512106n,
    solanaChainSelector: DEVNET_SELECTOR,
    cluster: "devnet",
    ccipBnM: { evmToken: "0xA8C0c11bf64AF62CDCA6f93D3769B88BdD7cb93D", solanaMint: DEVNET_BNM_MINT },
  },
  84532: {
    chainId: 84532,
    ccipVersion: "1.6",
    router: "0xD3b06cEbF099CE7DA4AcCf578aaebFDBd6e88a93",
    evmChainSelector: 10344971235874465080n,
    solanaChainSelector: DEVNET_SELECTOR,
    cluster: "devnet",
    ccipBnM: { evmToken: "0x88A2d74F47a237a62e7A51cdDa67270CE381555e", solanaMint: DEVNET_BNM_MINT },
  },
  97: {
    chainId: 97,
    ccipVersion: "1.6",
    router: "0xE1053aE1857476f36A3C62580FF9b016E8EE8F6f",
    evmChainSelector: 13264668187771770619n,
    solanaChainSelector: DEVNET_SELECTOR,
    cluster: "devnet",
    ccipBnM: { evmToken: "0xbFA2ACd33ED6EEc0ed3Cc06bF1ac38d22b36B9e9", solanaMint: DEVNET_BNM_MINT },
  },
  42161: {
    chainId: 42161,
    ccipVersion: "1.6",
    router: "0x141fa059441E0ca23ce184B6A78bafD2A517DdE8",
    evmChainSelector: 4949039107694359620n,
    solanaChainSelector: MAINNET_BETA_SELECTOR,
    cluster: "mainnet-beta",
  },
  8453: {
    chainId: 8453,
    ccipVersion: "1.6",
    router: "0x881e3A65B4d4a04dD529061dd0071cf975F58bCD",
    evmChainSelector: 15971525489660198786n,
    solanaChainSelector: MAINNET_BETA_SELECTOR,
    cluster: "mainnet-beta",
  },
  56: {
    chainId: 56,
    ccipVersion: "1.6",
    router: "0x34B03Cb9086d7D758AC55af71584F81A598759FE",
    evmChainSelector: 11344663589394136015n,
    solanaChainSelector: MAINNET_BETA_SELECTOR,
    cluster: "mainnet-beta",
  },
};

/** The lane of the chain `provider` is connected to. Throws a clear error for other chains. */
export async function svmForkLane(provider: Pick<Provider, "getNetwork">): Promise<SvmForkLane> {
  const { chainId } = await provider.getNetwork();
  const lane = SVM_FORK_LANES[Number(chainId)];
  if (!lane) {
    throw new Error(
      `No live Solana lane registered for chain id ${chainId}. Fork one of: ${Object.keys(SVM_FORK_LANES).join(", ")} (see SVM_FORK_LANES).`,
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

// `OnRamp.CCIPMessageSent` of CCIP 1.6.0 (`EVM2AnyRampMessage` of `Internal.sol`).
const ONRAMP_1_6 = new Interface([
  "event CCIPMessageSent(uint64 indexed destChainSelector, uint64 indexed sequenceNumber, ((bytes32 messageId, uint64 sourceChainSelector, uint64 destChainSelector, uint64 sequenceNumber, uint64 nonce) header, address sender, bytes data, bytes receiver, bytes extraArgs, address feeToken, uint256 feeTokenAmount, uint256 feeValueJuels, (address sourcePoolAddress, bytes destTokenAddress, bytes extraData, uint256 amount, bytes destExecData)[] tokenAmounts) message)",
]);
const CCIP_MESSAGE_SENT_TOPIC_1_6 = ONRAMP_1_6.getEvent("CCIPMessageSent")!.topicHash;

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
  // CCIP 1.6 OffRamp (shared decoding of receiver and pool failures).
  "error ExecutionError(bytes32 messageId, bytes err)",
  "error InvalidManualExecutionGasLimit(uint64 sourceChainSelector, bytes32 messageId, uint256 newLimit)",
  "error ManualExecutionNotYetEnabled(uint64 sourceChainSelector)",
  "error InvalidInterval(uint64 sourceChainSelector, uint64 min, uint64 max)",
  "error RootAlreadyCommitted(uint64 sourceChainSelector, bytes32 merkleRoot)",
  "error StaleCommitReport()",
  "error StaticConfigCannotBeChanged(uint8 ocrPluginType)",
  "error UnauthorizedTransmitter()",
  "error UnauthorizedSigner()",
  "error WrongNumberOfSignatures()",
  "error RootBlessingMismatch(uint64 sourceChainSelector, bytes32 merkleRoot, bool isBlessed)",
  "error ReleaseOrMintBalanceMismatch(uint256 amountReleased, uint256 balancePre, uint256 balancePost)",
]);
// The CCVs of a live lane are `VersionedVerifierResolver`s: the owner can point a verifier-results version at any contract.
const RESOLVER = new Interface([
  "function owner() view returns (address)",
  "function getInboundImplementation(bytes verifierResults) view returns (address)",
  "function applyInboundImplementationUpdates((bytes4 version, address verifier)[] implementations)",
]);

/**
 * A CCIP 1.6 message sent from an EVM chain to Solana, as the OnRamp emitted it: what the Solana OffRamp of 1.6 takes
 * (`svm.deliverEvmMessage16`).
 */
export interface EvmToSvmMessage16 {
  messageId: string;
  sourceChainSelector: bigint;
  sequenceNumber: bigint;
  nonce: bigint;
  /** `0x` + 20 bytes. */
  sender: string;
  data: Uint8Array;
  /** The 32-byte Solana receiver program. */
  receiver: Uint8Array;
  /** Raw `SVMExtraArgsV1`, including its 4-byte tag. */
  extraArgs: Uint8Array;
  tokenAmounts: {
    /** `0x` + 20 bytes. */
    sourcePoolAddress: string;
    /** The 32-byte Solana mint. */
    destTokenAddress: Uint8Array;
    extraData: Uint8Array;
    amount: bigint;
    destExecData: Uint8Array;
  }[];
}

/** A CCIP 1.6 message sent to Solana, as the OnRamp emitted it. */
export interface SvmSend16 {
  ccipVersion: "1.6";
  messageId: string;
  destChainSelector: bigint;
  message: EvmToSvmMessage16;
  /** The OnRamp that emitted the event. */
  onRamp: string;
}

/** A CCIP 2.0 message sent to Solana, as the OnRamp emitted it. */
export interface SvmSend20 {
  ccipVersion: "2.0";
  messageId: string;
  destChainSelector: bigint;
  /** The wire-format message (`MessageV1Codec`). `keccak256(encodedMessage) === messageId`. */
  encodedMessage: Uint8Array;
  /** The OnRamp that emitted the event. */
  onRamp: string;
}

/** A message sent to Solana: CCIP 2.0 (`encodedMessage`) or CCIP 1.6 (`message`), by the lane of the chain. */
export type SvmSend = SvmSend20 | SvmSend16;

/**
 * Finds the messages the transaction of `receipt` sent to Solana, in log order, for the CCIP version of the chain's lane.
 * Each event must come from the live OnRamp the Router has for its destination (`Router.getOnRamp`); on CCIP 2.0
 * `keccak256(encodedMessage)` must also equal the message id. Otherwise this throws. Returns `[]` when the transaction
 * sent none.
 */
export async function readSvmSends(receipt: EvmReceiptLike, options: { provider: Provider }): Promise<SvmSend[]> {
  const { provider } = options;
  const lane = await svmForkLane(provider);
  const sends: SvmSend[] = [];
  if (lane.ccipVersion === "1.6") return readSvmSends16(receipt, provider, lane);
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
    sends.push({ ccipVersion: "2.0", messageId, destChainSelector: lane.solanaChainSelector, encodedMessage, onRamp });
  }
  return sends;
}

async function readSvmSends16(receipt: EvmReceiptLike, provider: Provider, lane: SvmForkLane): Promise<SvmSend[]> {
  const sends: SvmSend[] = [];
  for (const log of receipt.logs) {
    if (log.topics[0] !== CCIP_MESSAGE_SENT_TOPIC_1_6) continue;
    const event = ONRAMP_1_6.parseLog({ topics: [...log.topics], data: log.data });
    if (!event || event.args.destChainSelector !== lane.solanaChainSelector) continue;
    const onRamp = await liveOnRamp(provider, lane);
    if (getAddress(log.address) !== onRamp) {
      throw new Error(`readSvmSends: CCIPMessageSent came from ${log.address}, not the live OnRamp ${onRamp} of the Router`);
    }
    const m = event.args.message;
    const receiver = getBytes(m.receiver as string);
    if (receiver.length !== 32) throw new Error(`readSvmSends: the receiver of message ${m.header.messageId} is ${receiver.length} bytes, not a 32-byte Solana address`);
    const message: EvmToSvmMessage16 = {
      messageId: m.header.messageId as string,
      sourceChainSelector: m.header.sourceChainSelector as bigint,
      sequenceNumber: m.header.sequenceNumber as bigint,
      nonce: m.header.nonce as bigint,
      sender: getAddress(m.sender as string),
      data: getBytes(m.data as string),
      receiver,
      extraArgs: getBytes(m.extraArgs as string),
      tokenAmounts: (m.tokenAmounts as { sourcePoolAddress: string; destTokenAddress: string; extraData: string; amount: bigint; destExecData: string }[]).map((token) => ({
        sourcePoolAddress: getAddress(token.sourcePoolAddress),
        destTokenAddress: getBytes(token.destTokenAddress),
        extraData: getBytes(token.extraData),
        amount: token.amount,
        destExecData: getBytes(token.destExecData),
      })),
    };
    sends.push({ ccipVersion: "1.6", messageId: message.messageId, destChainSelector: lane.solanaChainSelector, message, onRamp });
  }
  return sends;
}

/**
 * Fork mode, EVM -> Solana: delivers every message the transaction of `receipt` sent to Solana, on a Hardhat 3 fork of
 * a chain of `SVM_FORK_LANES`, to `svm` (`startSvmFork` of the matching cluster), in log order. On CCIP 2.0 each message
 * is the live OnRamp's own encoding (`readSvmSends`), run with `svm.deliverEncoded` and the compute-unit limit the OnRamp
 * encoded. On CCIP 1.6 each is the OnRamp's event (`EvmToSvmMessage16`), run with `svm.deliverEvmMessage16`. Returns one
 * result per message, with `evmMessageId` (equal to the Solana id on CCIP 2.0); `retryToSvm(svm, evmMessageId)` retries
 * a failure. Throws when the receipt sent nothing to Solana or `svm` forks another cluster.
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
    if (send.ccipVersion === "1.6") {
      const { deliverEvmMessage16 } = svm as unknown as { deliverEvmMessage16?: (message: EvmToSvmMessage16) => Promise<DeliverResult> };
      if (!deliverEvmMessage16) throw new Error("routeForkToSvm: this Solana fork cannot deliver CCIP 1.6 messages (no svm.deliverEvmMessage16)");
      const result = await deliverEvmMessage16.call(svm, send.message);
      rememberDeliveredToSolana(svm, send.messageId, result.messageId);
      results.push({ ...result, evmMessageId: send.messageId });
      continue;
    }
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

/** The live OffRamp of the lane's CCIP version (2.x or 1.6) the Router has for messages from Solana. */
async function liveOffRamp(provider: Provider, lane: SvmForkLane): Promise<string> {
  const raw = await provider.call({ to: lane.router, data: ROUTER.encodeFunctionData("getOffRamps") });
  const offRamps = ROUTER.decodeFunctionResult("getOffRamps", raw)[0] as { sourceChainSelector: bigint; offRamp: string }[];
  for (const { sourceChainSelector, offRamp } of offRamps) {
    if (sourceChainSelector !== lane.solanaChainSelector) continue;
    const version = await provider.call({ to: offRamp, data: OFFRAMP.encodeFunctionData("typeAndVersion") });
    const prefix = lane.ccipVersion === "1.6" ? "OffRamp 1.6" : "OffRamp 2.";
    if ((OFFRAMP.decodeFunctionResult("typeAndVersion", version)[0] as string).startsWith(prefix)) return getAddress(offRamp);
  }
  throw new Error(`No CCIP ${lane.ccipVersion === "1.6" ? "1.6" : "2.x"} OffRamp for source chain selector ${lane.solanaChainSelector} on Router ${lane.router}`);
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

/** A message of the live Solana Router of CCIP 1.6, as `svm.send` returns it (`SvmSentMessage` with `ccipVersion: "1.6"`). */
export type SvmSentMessage16 = Pick<SvmSentMessage, "messageId" | "sourceChainSelector" | "destChainSelector" | "sequenceNumber" | "nonce" | "sender" | "receiver" | "data" | "gasLimit" | "token"> & {
  ccipVersion: "1.6";
};

/** What `routeForkFromSvm` takes: on a CCIP 2.0 lane a message with its `encodedMessage`, on a CCIP 1.6 lane an `SvmSentMessage16`. */
export type RouteForkFromSvmMessage = { encodedMessage?: Uint8Array; ccipVersion?: "2.0" } | SvmSentMessage16;

export interface RouteForkFromSvmResult {
  /** The message id: on CCIP 2.0 `keccak256(encodedMessage)`, on CCIP 1.6 the one the Solana Router emitted. */
  messageId: string;
  state: "Success" | "Failure";
  /** The gas limit of the receiver call: `gasLimitOverride` when given, else the one the message asked for. */
  gasLimit: bigint;
  /** CCIP 1.6: the gas the OffRamp reports for the execution. CCIP 2.0: always `undefined`, the live OffRamp does not report it. */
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
  decoded: { sourceChainSelector: bigint; sender: Uint8Array; data: Uint8Array; receiver: Uint8Array };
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
    case "ExecutionError": // CCIP 1.6: a manual execution that failed again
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
 * Fork mode, Solana -> EVM: executes messages sent from Solana on the live OffRamp of a Hardhat 3 fork of a chain of
 * `SVM_FORK_LANES`, as `CCIPLocalSimulatorFork` does for EVM lanes. The text below describes CCIP 2.0 lanes; for CCIP 1.6
 * lanes see `routeForkFromSvm16`.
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
  messages: RouteForkFromSvmMessage | RouteForkFromSvmMessage[],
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
  if (lane.ccipVersion === "1.6") return routeForkFromSvm16(connection, lane, list, gasLimitOverride);
  const offRampAddress = await liveOffRamp(provider, lane);
  const configRaw = await provider.call({ to: offRampAddress, data: OFFRAMP.encodeFunctionData("getSourceChainConfig", [lane.solanaChainSelector]) });
  const config = OFFRAMP.decodeFunctionResult("getSourceChainConfig", configRaw)[0] as { isEnabled: boolean; onRamps: string[] };
  if (!config.isEnabled) throw new Error(`routeForkFromSvm: the OffRamp ${offRampAddress} has Solana ${lane.cluster} disabled`);
  const onRamps = config.onRamps.map((onRamp) => onRamp.toLowerCase());

  const prepared = list.map((message, index) => {
    if (!("encodedMessage" in message) || !message.encodedMessage) {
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

// ---------------------------------------------------------------------------------------------------------------------
// CCIP 1.6 lanes: the live OffRamp takes a Merkle root through `commit` (OCR3 signatures) and then `execute`.
// ---------------------------------------------------------------------------------------------------------------------

const DEST_GAS_AMOUNT_16 = 100_000;
const TOKEN_AMOUNT_16 = "tuple(bytes sourcePoolAddress, address destTokenAddress, uint32 destGasAmount, bytes extraData, uint256 amount)";
const ANY2EVM_MESSAGE_16 = `tuple(tuple(bytes32 messageId, uint64 sourceChainSelector, uint64 destChainSelector, uint64 sequenceNumber, uint64 nonce) header, bytes sender, bytes data, address receiver, uint256 gasLimit, ${TOKEN_AMOUNT_16}[] tokenAmounts)`;
const EXECUTION_REPORT_16 = `tuple(uint64 sourceChainSelector, ${ANY2EVM_MESSAGE_16}[] messages, bytes[][] offchainTokenData, bytes32[] proofs, uint256 proofFlagBits)`;
const MERKLE_ROOT_16 = "tuple(uint64 sourceChainSelector, bytes onRampAddress, uint64 minSeqNr, uint64 maxSeqNr, bytes32 merkleRoot)";
const COMMIT_REPORT_16 = `tuple(tuple(tuple(address sourceToken, uint224 usdPerToken)[] tokenPriceUpdates, tuple(uint64 destChainSelector, uint224 usdPerUnitGas)[] gasPriceUpdates) priceUpdates, ${MERKLE_ROOT_16}[] blessedMerkleRoots, ${MERKLE_ROOT_16}[] unblessedMerkleRoots, tuple(bytes32 r, bytes32 s)[] rmnSignatures)`;

const OFFRAMP_1_6 = new Interface([
  "function owner() view returns (address)",
  "function getStaticConfig() view returns (tuple(uint64 chainSelector, uint16 gasForCallExactCheck, address rmnRemote, address tokenAdminRegistry, address nonceManager))",
  "function getSourceChainConfig(uint64 sourceChainSelector) view returns (tuple(address router, bool isEnabled, uint64 minSeqNr, bool isRMNVerificationDisabled, bytes onRamp))",
  "function latestConfigDetails(uint8 ocrPluginType) view returns (tuple(tuple(bytes32 configDigest, uint8 F, uint8 n, bool isSignatureVerificationEnabled) configInfo, address[] signers, address[] transmitters) details)",
  "function setOCR3Configs(tuple(bytes32 configDigest, uint8 ocrPluginType, uint8 F, bool isSignatureVerificationEnabled, address[] signers, address[] transmitters)[] ocrConfigs)",
  "function getMerkleRoot(uint64 sourceChainSelector, bytes32 root) view returns (uint256)",
  "function getExecutionState(uint64 sourceChainSelector, uint64 sequenceNumber) view returns (uint8)",
  "function commit(bytes32[2] reportContext, bytes report, bytes32[] rs, bytes32[] ss, bytes32 rawVs)",
  "function execute(bytes32[2] reportContext, bytes report)",
  `function manuallyExecute(${EXECUTION_REPORT_16}[] reports, tuple(uint256 receiverExecutionGasLimit, uint32[] tokenGasOverrides)[][] gasLimitOverrides)`,
  "event ExecutionStateChanged(uint64 indexed sourceChainSelector, uint64 indexed sequenceNumber, bytes32 indexed messageId, bytes32 messageHash, uint8 state, bytes returnData, uint256 gasUsed)",
]);

// Local committee of the takeover: four keys, two of which (F + 1) sign each commit. Public on purpose: a fork has no secrets.
const FORK_SIGNERS_16 = [1, 2, 3, 4].map((index) => new Wallet(keccak256(toUtf8Bytes(`chainlink-local svm fork signer ${index}`))));
const COMMIT_DIGEST_16 = keccak256(toUtf8Bytes("chainlink-local svm fork commit config"));
const EXECUTION_DIGEST_16 = keccak256(toUtf8Bytes("chainlink-local svm fork execution config"));
const ANY2EVM_MESSAGE_HASH = keccak256(toUtf8Bytes("Any2EVMMessageHashV1"));
const LEAF_DOMAIN_SEPARATOR = ZeroHash;
const FAILURE_STATE = 3n;
const abi = AbiCoder.defaultAbiCoder();

/**
 * Makes the OffRamp take reports from this module's own committee: its owner (impersonated here, the one cheatcode) sets
 * the OCR3 configs of both plugins to the local signers (commit) and `transmitter` (commit and execution). The
 * verification flags of the live configs are kept (they cannot change). Idempotent.
 */
async function takeOverOcr3(connection: EvmForkConnection, offRamp: string, transmitter: string): Promise<void> {
  const { provider } = connection.ethers;
  const read = async (plugin: number) => {
    const raw = await provider.call({ to: offRamp, data: OFFRAMP_1_6.encodeFunctionData("latestConfigDetails", [plugin]) });
    return OFFRAMP_1_6.decodeFunctionResult("latestConfigDetails", raw)[0];
  };
  const owned = async (plugin: number, digest: string) => {
    const { configInfo, transmitters } = await read(plugin);
    return configInfo.configDigest === digest && (transmitters as string[]).some((address) => getAddress(address) === transmitter);
  };
  if ((await owned(0, COMMIT_DIGEST_16)) && (await owned(1, EXECUTION_DIGEST_16))) return;

  const owner = getAddress(OFFRAMP_1_6.decodeFunctionResult("owner", await provider.call({ to: offRamp, data: OFFRAMP_1_6.encodeFunctionData("owner") }))[0] as string);
  await connection.provider.request({ method: "hardhat_impersonateAccount", params: [owner] });
  try {
    await connection.provider.request({ method: "hardhat_setBalance", params: [owner, toBeHex(10n ** 20n)] }); // 100 ETH
    const signer = await connection.ethers.getSigner(owner);
    const data = OFFRAMP_1_6.encodeFunctionData("setOCR3Configs", [
      [
        { configDigest: COMMIT_DIGEST_16, ocrPluginType: 0, F: 1, isSignatureVerificationEnabled: true, signers: FORK_SIGNERS_16.map((wallet) => wallet.address), transmitters: [transmitter] },
        { configDigest: EXECUTION_DIGEST_16, ocrPluginType: 1, F: 1, isSignatureVerificationEnabled: false, signers: [], transmitters: [transmitter] },
      ],
    ]);
    await (await signer.sendTransaction({ to: offRamp, data })).wait();
  } finally {
    await connection.provider.request({ method: "hardhat_stopImpersonatingAccount", params: [owner] });
  }
}

/** The `Any2EVMRampMessage` of an `SvmSentMessage16`, and the leaf of the Merkle tree that holds only it. */
function anyToEvmMessage16(message: SvmSentMessage16, evmChainSelector: bigint, onRamp: string) {
  const tokenAmounts = message.token
    ? [
        {
          sourcePoolAddress: hexlify(message.token.sourcePool),
          destTokenAddress: message.token.destToken,
          destGasAmount: DEST_GAS_AMOUNT_16,
          extraData: hexlify(message.token.extraData),
          amount: message.token.amount,
        },
      ]
    : [];
  const header = {
    messageId: message.messageId,
    sourceChainSelector: message.sourceChainSelector,
    destChainSelector: evmChainSelector,
    sequenceNumber: message.sequenceNumber,
    nonce: 0n,
  };
  const body = { header, sender: hexlify(message.sender), data: hexlify(message.data), receiver: message.receiver, gasLimit: message.gasLimit, tokenAmounts };
  // `Internal._hash` of `Any2EVMRampMessage`.
  const metadataHash = keccak256(abi.encode(["bytes32", "uint64", "uint64", "bytes32"], [ANY2EVM_MESSAGE_HASH, message.sourceChainSelector, evmChainSelector, keccak256(onRamp)]));
  const leaf = keccak256(
    abi.encode(
      ["bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32"],
      [
        LEAF_DOMAIN_SEPARATOR,
        metadataHash,
        keccak256(abi.encode(["bytes32", "address", "uint64", "uint256", "uint64"], [header.messageId, body.receiver, header.sequenceNumber, body.gasLimit, header.nonce])),
        keccak256(body.sender),
        keccak256(body.data),
        keccak256(abi.encode([`${TOKEN_AMOUNT_16}[]`], [tokenAmounts])),
      ],
    ),
  );
  return { body, leaf, tokenAmounts };
}

const reportContext16 = (digest: string): [string, string] => [digest, zeroPadValue(toBeHex(1n), 32)];

/**
 * CCIP 1.6 lanes of `routeForkFromSvm`: the live OffRamp checks the source chain, the onRamp of its source config, the
 * Merkle proof, the RMN curse, the execution state, the gas limit override, the token pool and the Router call to the
 * receiver. The one cheatcode: nobody has the live committee's keys, so the OffRamp owner is impersonated once to set
 * local OCR3 signers and this transmitter (`takeOverOcr3`), and the impersonation stops afterwards. Each message is
 * committed as a Merkle root of its own (signed with 2 of the 4 local keys, in `unblessedMerkleRoots` because the live
 * source config has RMN verification disabled) and executed from the connection's first signer. A message whose root is
 * already committed and that failed is retried with `manuallyExecute`, with `gasLimitOverride` as the receiver's gas limit.
 */
async function routeForkFromSvm16(
  connection: EvmForkConnection,
  lane: SvmForkLane,
  list: RouteForkFromSvmMessage[],
  gasLimitOverride: bigint,
): Promise<RouteForkFromSvmResult[]> {
  const { provider } = connection.ethers;
  const offRampAddress = await liveOffRamp(provider, lane);
  const call = async (name: string, args: unknown[] = []) =>
    OFFRAMP_1_6.decodeFunctionResult(name, await provider.call({ to: offRampAddress, data: OFFRAMP_1_6.encodeFunctionData(name, args) }));
  // EDR refuses an eth_call on a fresh fork until a block is mined on top of the fork block.
  await connection.provider.request({ method: "evm_mine", params: [] });

  const [config] = await call("getSourceChainConfig", [lane.solanaChainSelector]);
  if (!config.isEnabled) throw new Error(`routeForkFromSvm: the OffRamp ${offRampAddress} has Solana ${lane.cluster} disabled`);
  if (!config.isRMNVerificationDisabled) {
    throw new Error(`routeForkFromSvm: the OffRamp ${offRampAddress} requires RMN-blessed roots for Solana ${lane.cluster}, which a fork cannot produce`);
  }
  const onRamp = config.onRamp as string;
  if (getBytes(onRamp).length === 0) throw new Error(`routeForkFromSvm: the OffRamp ${offRampAddress} has no onRamp for Solana ${lane.cluster} (InvalidOnRamp)`);
  const [{ chainSelector }] = await call("getStaticConfig");
  if (chainSelector !== lane.evmChainSelector) {
    throw new Error(`routeForkFromSvm: the OffRamp ${offRampAddress} is for chain selector ${chainSelector}, but this lane is ${lane.evmChainSelector}`);
  }

  // Everything is checked before anything runs.
  let expectedSequence = config.minSeqNr as bigint;
  const prepared = [];
  for (const [index, message] of list.entries()) {
    if (message.ccipVersion !== "1.6") {
      throw new Error(`routeForkFromSvm: message ${index} is not a CCIP 1.6 message (ccipVersion "1.6" from svm.send): this fork's lane runs CCIP 1.6`);
    }
    const name = `routeForkFromSvm: message ${message.messageId}`;
    if (message.sourceChainSelector !== lane.solanaChainSelector) {
      throw new Error(`${name} has source chain selector ${message.sourceChainSelector}, not Solana ${lane.cluster} (${lane.solanaChainSelector})`);
    }
    if (message.destChainSelector !== lane.evmChainSelector) {
      throw new Error(`${name} is for chain selector ${message.destChainSelector}, but this fork is ${lane.evmChainSelector} (InvalidMessageDestChainSelector)`);
    }
    if (message.sender.length !== 32) throw new Error(`${name} has a ${message.sender.length}-byte sender, not a 32-byte Solana address`);
    if (message.nonce !== 0n) throw new Error(`${name} has nonce ${message.nonce}: only out-of-order messages (nonce 0) from Solana run on the live OffRamp`);
    if (gasLimitOverride !== 0n && gasLimitOverride < message.gasLimit) {
      throw new Error(
        `${name}: gasLimitOverride ${gasLimitOverride} is below the gas limit ${message.gasLimit}, which the OffRamp rejects ` +
          `(InvalidManualExecutionGasLimit). Use 0 for no override, or at least ${message.gasLimit}`,
      );
    }
    const { body, leaf, tokenAmounts } = anyToEvmMessage16(message, lane.evmChainSelector, onRamp);
    const [committedAt] = await call("getMerkleRoot", [lane.solanaChainSelector, leaf]);
    const [state] = await call("getExecutionState", [lane.solanaChainSelector, message.sequenceNumber]);
    const committed = committedAt !== 0n;
    if (state === 2n) throw new Error(`${name} was already executed successfully`);
    if (!committed) {
      if (message.sequenceNumber !== expectedSequence) {
        throw new Error(
          `${name} has sequence number ${message.sequenceNumber}, but the OffRamp expects ${expectedSequence} next for Solana ${lane.cluster} ` +
            `(the minSeqNr of its source config): messages are committed in order, without gaps (InvalidInterval)`,
        );
      }
      expectedSequence++;
    }
    prepared.push({ message, body, leaf, tokenAmounts, committed, state: state as bigint });
  }

  const [sender] = await connection.ethers.getSigners();
  const transmitter = getAddress(await sender.getAddress());
  await takeOverOcr3(connection, offRampAddress, transmitter);

  const results: RouteForkFromSvmResult[] = [];
  for (const { message, body, leaf, tokenAmounts, committed, state } of prepared) {
    const messageId = message.messageId;
    const replay: ReplayContext = { router: lane.router, messageId, decoded: { sourceChainSelector: lane.solanaChainSelector, sender: message.sender, data: message.data, receiver: getBytes(message.receiver) } };
    const send = async (data: string, gasLimit: bigint, describeGas: bigint): Promise<ContractTransactionReceipt> => {
      try {
        const receipt = (await (await sender.sendTransaction({ to: offRampAddress, data, gasLimit })).wait()) as ContractTransactionReceipt | null;
        if (!receipt || receipt.status !== 1) throw new Error(`routeForkFromSvm: OffRamp transaction for message ${messageId} reverted`);
        return receipt;
      } catch (error) {
        const revert = revertData(error);
        if (revert) throw new Error(`routeForkFromSvm: message ${messageId}: ${await describeOffRampError(provider, revert, describeGas, replay)}`);
        throw error;
      }
    };

    if (!committed) {
      const report = abi.encode(
        [COMMIT_REPORT_16],
        [
          {
            priceUpdates: { tokenPriceUpdates: [], gasPriceUpdates: [] },
            blessedMerkleRoots: [],
            unblessedMerkleRoots: [{ sourceChainSelector: lane.solanaChainSelector, onRampAddress: onRamp, minSeqNr: message.sequenceNumber, maxSeqNr: message.sequenceNumber, merkleRoot: leaf }],
            rmnSignatures: [],
          },
        ],
      );
      const context = reportContext16(COMMIT_DIGEST_16);
      const digest = keccak256(concat([keccak256(report), context[0], context[1]]));
      const signatures = FORK_SIGNERS_16.slice(0, 2).map((wallet) => wallet.signingKey.sign(digest)); // F + 1
      const rawVs = zeroPadBytes(concat(signatures.map((signature) => Uint8Array.of(signature.v - 27))), 32);
      const data = OFFRAMP_1_6.encodeFunctionData("commit", [context, report, signatures.map((s) => s.r), signatures.map((s) => s.s), rawVs]);
      await send(data, 3_000_000n, message.gasLimit);
    }

    const reportBody = [{ sourceChainSelector: lane.solanaChainSelector, messages: [body], offchainTokenData: [tokenAmounts.map(() => "0x")], proofs: [], proofFlagBits: 0n }];
    const execute = async (manual: boolean, gasLimit: bigint) => {
      const data = manual
        ? OFFRAMP_1_6.encodeFunctionData("manuallyExecute", [reportBody, [[{ receiverExecutionGasLimit: gasLimit === message.gasLimit ? 0n : gasLimit, tokenGasOverrides: tokenAmounts.map(() => 0) }]]])
        : OFFRAMP_1_6.encodeFunctionData("execute", [reportContext16(EXECUTION_DIGEST_16), abi.encode([`${EXECUTION_REPORT_16}[]`], [reportBody])]);
      const receipt = await send(data, gasLimit + EXECUTE_GAS_OVERHEAD, gasLimit);
      const event = receipt.logs
        .filter((log) => getAddress(log.address) === getAddress(offRampAddress))
        .map((log) => OFFRAMP_1_6.parseLog({ topics: [...log.topics], data: log.data }))
        .find((parsed) => parsed?.name === "ExecutionStateChanged" && parsed.args.messageId === messageId);
      if (!event) throw new Error(`routeForkFromSvm: no ExecutionStateChanged for message ${messageId} in transaction ${receipt.hash}`);
      return { receipt, event, gasLimit };
    };

    // A message that failed before is retried; a fresh one runs with its own limit, and is retried with the override
    // at once when it fails and an override was given (the OffRamp takes an override only on a manual execution).
    let attempt = await execute(state === FAILURE_STATE, gasLimitOverride !== 0n && state === FAILURE_STATE ? gasLimitOverride : message.gasLimit);
    if (attempt.event.args.state === FAILURE_STATE && state !== FAILURE_STATE && gasLimitOverride !== 0n) {
      attempt = await execute(true, gasLimitOverride);
    }
    const success = attempt.event.args.state === 2n;
    results.push({
      messageId,
      state: success ? "Success" : "Failure",
      gasLimit: attempt.gasLimit,
      gasUsed: attempt.event.args.gasUsed as bigint,
      ...(success ? {} : { error: await describeOffRampError(provider, attempt.event.args.returnData as string, attempt.gasLimit, replay) }),
      evmTransactionHash: attempt.receipt.hash,
      receipt: attempt.receipt,
    });
  }
  return results;
}
