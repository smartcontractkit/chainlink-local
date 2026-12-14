// Fork mode, EVM side: on a Hardhat 3 fork of Ethereum Sepolia or Ethereum mainnet,
// `readSvmSends()` reads the real CCIP 2.0 messages a transaction sent to Solana from the live OnRamp, and
// `executeOnEvmFork()` delivers a message coming from Solana to an EVM receiver through the live Router, as the live
// OffRamp would. Only the Router addresses are registered here; OnRamp and OffRamp are resolved on-chain.

import { Interface, getAddress, getBytes, hexlify, keccak256, toBeHex, type Provider } from "ethers";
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
}

/** Live lanes by EVM chain id: Ethereum Sepolia <-> Solana devnet, Ethereum mainnet <-> Solana mainnet-beta. */
export const SVM_FORK_LANES: Readonly<Record<number, SvmForkLane>> = {
  11155111: {
    chainId: 11155111,
    router: "0x0BF3dE8c5D3e8A2B34D2BEeB17ABfCeBaf363A59",
    evmChainSelector: 16015286601757825753n,
    solanaChainSelector: 16423721717087811551n,
    cluster: "devnet",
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
  "function routeMessage((bytes32 messageId, uint64 sourceChainSelector, bytes sender, bytes data, (address token, uint256 amount)[] destTokenAmounts) message, uint16 gasForCallExactCheck, uint256 gasLimit, address receiver) returns (bool success, bytes retData, uint256 gasUsed)",
]);
const OFFRAMP = new Interface([
  "function typeAndVersion() view returns (string)",
  "function getStaticConfig() view returns (tuple(uint64 localChainSelector, uint16 gasForCallExactCheck, address rmnRemote, address tokenAdminRegistry, uint32 maxGasBufferToUpdateState))",
]);
const REVERT_DATA = new Interface(["error Error(string reason)", "error Panic(uint256 code)"]);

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
  ethers: { provider: Provider; getSigner(address: string): Promise<import("ethers").Signer> };
}

/** A message from Solana, without tokens. */
export interface SvmToEvmMessage {
  messageId: string;
  /** Normally `SVM_FORK_LANES[chainId].solanaChainSelector`. The live OffRamp only serves that Solana cluster. */
  sourceChainSelector: bigint;
  /** The Solana sender, 32 bytes. */
  sender: Uint8Array;
  data: Uint8Array | string;
  /** The EVM receiver (`ccipReceive` is called on it). */
  receiver: string;
  /** Gas for the receiver call. */
  gasLimit: bigint;
}

export interface ExecuteOnEvmForkResult {
  state: "Success" | "Failure";
  /** For a Failure: the receiver's revert reason when it fits `Internal.MAX_RET_BYTES` (132 bytes), else the raw data. */
  error?: string;
  /** Gas the receiver used, as the Router reports it. */
  gasUsed?: bigint;
  evmTransactionHash: string;
}

/** Gas on top of the receiver's limit for the transaction itself and the Router's exact-gas check. */
const TX_GAS_OVERHEAD = 1_000_000n;

function describeRevert(data: string): string {
  if (data === "0x" || data === "") return "receiver reverted with no data (it may have run out of gas)";
  try {
    const error = REVERT_DATA.parseError(data);
    if (error?.name === "Error") return `reverted: ${error.args[0]}`;
    if (error?.name === "Panic") return `panic code ${error.args[0]}`;
  } catch {
    // Not a known error: fall through to the raw data.
  }
  return `reverted with ${data}`;
}

/**
 * Delivers a message from Solana to an EVM receiver on a Hardhat 3 fork, as the live OffRamp would: impersonates the
 * live CCIP 2.x OffRamp that serves the Solana source (resolved through `Router.getOffRamps()`), funds it, and calls
 * `Router.routeMessage` with the message and the OffRamp's own `gasForCallExactCheck`. A receiver that reverts returns
 * `state: "Failure"` (the Router does not revert). The CCVs and the commit are not verified: this is the fork shortcut.
 */
export async function executeOnEvmFork(connection: EvmForkConnection, message: SvmToEvmMessage): Promise<ExecuteOnEvmForkResult> {
  const { provider } = connection.ethers;
  const lane = await svmForkLane(provider);
  if (message.sourceChainSelector !== lane.solanaChainSelector) {
    throw new Error(
      `executeOnEvmFork: source chain selector ${message.sourceChainSelector} is not the Solana ${lane.cluster} selector ${lane.solanaChainSelector}`,
    );
  }
  if (message.sender.length !== 32) throw new Error(`executeOnEvmFork: sender must be 32 bytes, got ${message.sender.length}`);
  const offRamp = await liveOffRamp(provider, lane);
  const configRaw = await provider.call({ to: offRamp, data: OFFRAMP.encodeFunctionData("getStaticConfig") });
  const gasForCallExactCheck = OFFRAMP.decodeFunctionResult("getStaticConfig", configRaw)[0].gasForCallExactCheck as bigint;

  await connection.provider.request({ method: "hardhat_impersonateAccount", params: [offRamp] });
  await connection.provider.request({ method: "hardhat_setBalance", params: [offRamp, toBeHex(10n ** 20n)] }); // 100 ETH
  const signer = await connection.ethers.getSigner(offRamp);

  const data = ROUTER.encodeFunctionData("routeMessage", [
    {
      messageId: message.messageId,
      sourceChainSelector: message.sourceChainSelector,
      sender: hexlify(message.sender),
      data: typeof message.data === "string" ? message.data : hexlify(message.data),
      destTokenAmounts: [],
    },
    gasForCallExactCheck,
    message.gasLimit,
    message.receiver,
  ]);
  // The outcome is read with a call on the same state first: `routeMessage` returns it but a transaction does not.
  const outcome = ROUTER.decodeFunctionResult("routeMessage", await provider.call({ from: offRamp, to: lane.router, data }));
  // An explicit gas limit: an estimate would stop at the least gas that does not revert, and the Router does not
  // revert when the receiver runs out of gas.
  const transaction = await signer.sendTransaction({ to: lane.router, data, gasLimit: message.gasLimit + TX_GAS_OVERHEAD });
  const receipt = await transaction.wait();
  await connection.provider.request({ method: "hardhat_stopImpersonatingAccount", params: [offRamp] });
  if (!receipt || receipt.status !== 1) throw new Error(`executeOnEvmFork: Router.routeMessage transaction ${transaction.hash} reverted`);

  const success = outcome.success as boolean;
  return success
    ? { state: "Success", gasUsed: outcome.gasUsed as bigint, evmTransactionHash: receipt.hash }
    : { state: "Failure", error: describeRevert(outcome.retData as string), evmTransactionHash: receipt.hash };
}
