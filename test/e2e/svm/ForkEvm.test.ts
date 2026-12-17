// Fork mode, EVM side, CCIP 2.0: on Hardhat 3 forks of the chains of `SVM_FORK_LANES`, a real `ccipSend` to Solana is
// read back from a live 2.0 OnRamp (`readSvmSends`), and messages from Solana run on a live 2.0 OffRamp
// (`routeForkFromSvm`). Each test runs where the chain's live OnRamp or OffRamp for Solana is 2.0, and is skipped
// elsewhere (see ForkEvm16.test.ts). Run with `npm run test:svm-fork-evm`. Each chain is skipped when its RPC variable
// is not set.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AbiCoder, Contract, ContractFactory, ZeroAddress, getBytes, keccak256, toUtf8Bytes, toUtf8String } from "ethers";
import { network } from "hardhat";
import { PublicKey } from "@solana/web3.js";
import { encodeMessage, encodeTokenTransfer } from "../../../scripts/svm/codec.ts";
import { SVM_FORK_LANES, readSvmSends, routeForkFromSvm } from "../../../scripts/svm/forkEvm.ts";
import type { SvmSentMessage } from "../../../scripts/svm/send.ts";
import { svmExtraArgs } from "../../../scripts/svm/extraArgs.ts";

const FORKS = [
  { networkName: "sepoliaFork", rpcVariable: "ETHEREUM_SEPOLIA_RPC_URL", chainId: 11155111 },
  { networkName: "arbitrumSepoliaFork", rpcVariable: "ARBITRUM_SEPOLIA_RPC_URL", chainId: 421614 },
  { networkName: "baseSepoliaFork", rpcVariable: "BASE_SEPOLIA_RPC_URL", chainId: 84532 },
  { networkName: "bnbTestnetFork", rpcVariable: "BNB_TESTNET_RPC_URL", chainId: 97 },
  { networkName: "ethereumMainnetFork", rpcVariable: "ETHEREUM_MAINNET_RPC_URL", chainId: 1 },
  { networkName: "arbitrumMainnetFork", rpcVariable: "ARBITRUM_MAINNET_RPC_URL", chainId: 42161 },
  { networkName: "baseMainnetFork", rpcVariable: "BASE_MAINNET_RPC_URL", chainId: 8453 },
  { networkName: "bnbMainnetFork", rpcVariable: "BNB_MAINNET_RPC_URL", chainId: 56 },
] as const;

/** Hides the RPC URLs in an error message: Hardhat and ethers errors can carry them. */
function redact(error: unknown): Error {
  let text = error instanceof Error ? `${error.message}` : String(error);
  for (const { rpcVariable } of FORKS) {
    const url = process.env[rpcVariable];
    if (url) text = text.split(url).join(`<${rpcVariable}>`);
  }
  return new Error(text);
}

async function connectFork(fork: (typeof FORKS)[number]) {
  if (!process.env[fork.rpcVariable]) {
    throw new Error(`Set ${fork.rpcVariable} to an archive-capable RPC URL of the chain (id ${fork.chainId}) to run this fork test.`);
  }
  try {
    return await network.connect(fork.networkName);
  } catch (error) {
    throw redact(error);
  }
}

const solanaSender = getBytes(keccak256(toUtf8Bytes("solana wallet")));
let nextMessageNumber = BigInt(Date.now());

/** The compiled artifact of a contract of `src/test/ccip`, deployed through the fork's first signer. */
async function deployTestContract(ethers: Awaited<ReturnType<typeof connectFork>>["ethers"], name: string, router: string) {
  const { default: artifact } = await import(`../../../artifacts/src/test/ccip/${name}.sol/${name}.json`, { with: { type: "json" } });
  const [signer] = await ethers.getSigners();
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(router);
  await contract.waitForDeployment();
  return contract;
}

type Fork = Awaited<ReturnType<typeof connectFork>>;
type Lane = (typeof SVM_FORK_LANES)[number];
const TYPE_AND_VERSION = ["function typeAndVersion() view returns (string)"];

/** The live 2.0 OffRamp the chain's Router has for Solana, if any: a chain can have a 1.6 and a 2.0 one side by side. */
async function offRamp20(connection: Fork, lane: Lane): Promise<string | undefined> {
  const { provider } = connection.ethers;
  // EDR refuses an eth_call on a fresh fork of some chains until a block is mined on top of the fork block.
  await connection.provider.request({ method: "evm_mine", params: [] });
  const router = new Contract(lane.router, ["function getOffRamps() view returns (tuple(uint64 sourceChainSelector, address offRamp)[])"], provider);
  for (const entry of (await router.getOffRamps()) as { sourceChainSelector: bigint; offRamp: string }[]) {
    if (entry.sourceChainSelector !== lane.solanaChainSelector) continue;
    const version: string = await new Contract(entry.offRamp, TYPE_AND_VERSION, provider).typeAndVersion();
    if (version.startsWith("OffRamp 2.")) return entry.offRamp;
  }
  return undefined;
}
const NO_OFFRAMP_20 = "the Router has no CCIP 2.0 OffRamp for Solana";

/** Messages the way the live Solana Router sends them: the onRamp and OffRamp are the ones the live 2.0 OffRamp has. */
async function messageBuilder(connection: Fork, lane: Lane) {
  const { provider } = connection.ethers;
  const offRamp = await offRamp20(connection, lane);
  assert.ok(offRamp, NO_OFFRAMP_20);
  const config = await new Contract(
    offRamp,
    ["function getSourceChainConfig(uint64) view returns (tuple(address router, bool isEnabled, bytes[] onRamps, address[] defaultCCVs, address[] laneMandatedCCVs))"],
    provider,
  ).getSourceChainConfig(lane.solanaChainSelector);
  return (receiver: string, overrides: Partial<Parameters<typeof encodeMessage>[0]> = {}): SvmSentMessage => {
    const message = {
      sourceChainSelector: lane.solanaChainSelector,
      destChainSelector: lane.evmChainSelector,
      messageNumber: nextMessageNumber++,
      executionGasLimit: 0,
      ccipReceiveGasLimit: 200_000,
      onRampAddress: getBytes(config.onRamps[0]),
      offRampAddress: getBytes(offRamp),
      sender: solanaSender,
      receiver: getBytes(receiver),
      destBlob: new Uint8Array(0),
      data: toUtf8Bytes("hello evm"),
      ...overrides,
    };
    const encodedMessage = encodeMessage(message);
    return {
      ccipVersion: "2.0",
      signature: "",
      messageId: keccak256(encodedMessage),
      sourceChainSelector: message.sourceChainSelector,
      destChainSelector: message.destChainSelector,
      sequenceNumber: message.messageNumber,
      nonce: 0n,
      sender: message.sender,
      receiver,
      data: message.data,
      gasLimit: BigInt(message.ccipReceiveGasLimit),
      finality: "0x00000000",
      encodedMessage,
    };
  };
}

for (const fork of FORKS) {
  const skip = process.env[fork.rpcVariable] ? false : `${fork.rpcVariable} is not set`;
  describe(`fork EVM side, CCIP 2.0: ${fork.networkName}`, { skip }, () => {
    it("reads a real send to Solana from the live OnRamp", async (t) => {
      const connection = await connectFork(fork);
      const { ethers } = connection;
      const lane = SVM_FORK_LANES[fork.chainId];
      await connection.provider.request({ method: "evm_mine", params: [] }); // see offRamp20
      const onRamp = await new Contract(lane.router, ["function getOnRamp(uint64) view returns (address)"], ethers.provider).getOnRamp(lane.solanaChainSelector);
      const onRampVersion: string = await new Contract(onRamp, TYPE_AND_VERSION, ethers.provider).typeAndVersion();
      if (!onRampVersion.startsWith("OnRamp 2.")) return t.skip("the live OnRamp to Solana is not CCIP 2.0");
      const [signer] = await ethers.getSigners();
      const sender = await ethers.deployContract("SvmMessageSender", [lane.router, ZeroAddress]);
      await (await signer.sendTransaction({ to: await sender.getAddress(), value: 10n ** 18n })).wait();

      const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts: [], writableBitmap: 0n });
      const solanaProgram = keccak256(toUtf8Bytes("some solana program")); // any non-zero 32 bytes
      const receipt = await (
        await sender.send(lane.solanaChainSelector, solanaProgram, toUtf8Bytes("hello solana"), extraArgs, ZeroAddress)
      ).wait();

      const sends = await readSvmSends(receipt!, { provider: ethers.provider });
      assert.equal(sends.length, 1);
      assert.equal(sends[0].destChainSelector, lane.solanaChainSelector);
      assert.equal(keccak256(sends[0].encodedMessage), sends[0].messageId);
      assert.ok(sends[0].encodedMessage.length > 0);
      // The id is the one `ccipSend` emitted through the sender's own event.
      const sentEvent = sender.interface.parseLog(receipt!.logs.find((log) => log.address === sender.target)!)!;
      assert.equal(sends[0].messageId, sentEvent.args.messageId);
    });

    it("executes a message from Solana on the live OffRamp, once", async (t) => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
      if (!(await offRamp20(connection, lane))) return t.skip(NO_OFFRAMP_20);
      const receiver = await deployTestContract(connection.ethers, "SvmMessageReceiver", lane.router);
      const message = (await messageBuilder(connection, lane))(await receiver.getAddress());

      const [result] = await routeForkFromSvm(connection, message);
      assert.equal(result.state, "Success", result.error);
      assert.equal(result.messageId, keccak256(message.encodedMessage!));
      assert.equal(result.gasLimit, 200_000n);
      assert.equal(await receiver.messageCount(), 1n);
      assert.equal(await receiver.latestMessageId(), result.messageId);
      assert.equal(await receiver.latestSourceChainSelector(), lane.solanaChainSelector);
      assert.equal(await receiver.latestSender(), "0x" + Buffer.from(solanaSender).toString("hex"));
      assert.equal(toUtf8String(await receiver.latestData()), "hello evm");
      assert.equal(result.receipt.hash, result.evmTransactionHash);

      await assert.rejects(routeForkFromSvm(connection, message), /already executed/);
      assert.equal(await receiver.messageCount(), 1n);
    });

    it("reports a receiver that reverts, and throws when the retry fails again", async (t) => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
      if (!(await offRamp20(connection, lane))) return t.skip(NO_OFFRAMP_20);
      const receiver = await deployTestContract(connection.ethers, "SvmMessageReceiver", lane.router);
      await (await receiver.setShouldRevert(true)).wait();
      const message = (await messageBuilder(connection, lane))(await receiver.getAddress());

      const [failure] = await routeForkFromSvm(connection, message);
      assert.equal(failure.state, "Failure");
      assert.match(failure.error!, /SvmMessageReceiver: told to revert/);
      assert.equal(await receiver.messageCount(), 0n, "the failed message left no trace");

      await assert.rejects(routeForkFromSvm(connection, message), /made no progress.*SvmMessageReceiver: told to revert/);

      await (await receiver.setShouldRevert(false)).wait();
      const [retry] = await routeForkFromSvm(connection, message);
      assert.equal(retry.state, "Success", retry.error);
      assert.equal(await receiver.messageCount(), 1n);
    });

    it("fails a receiver that runs out of gas, and succeeds with a gasLimitOverride", async (t) => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
      if (!(await offRamp20(connection, lane))) return t.skip(NO_OFFRAMP_20);
      const receiver = await deployTestContract(connection.ethers, "SvmGasHungryReceiver", lane.router);
      const message = (await messageBuilder(connection, lane))(await receiver.getAddress(), { ccipReceiveGasLimit: 300_000 }); // needs ~660k

      const [failure] = await routeForkFromSvm(connection, message);
      assert.equal(failure.state, "Failure");
      assert.equal(failure.gasLimit, 300_000n);
      assert.match(failure.error!, /ran out of gas.*gasLimitOverride/);

      const [retry] = await routeForkFromSvm(connection, message, { gasLimitOverride: 1_000_000n });
      assert.equal(retry.state, "Success", retry.error);
      assert.equal(retry.gasLimit, 1_000_000n);
      assert.equal(await receiver.slots(29), 30n);
    });

    it("rejects a bad message or override before executing any message", async (t) => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
      if (!(await offRamp20(connection, lane))) return t.skip(NO_OFFRAMP_20);
      const receiver = await deployTestContract(connection.ethers, "SvmMessageReceiver", lane.router);
      const build = await messageBuilder(connection, lane);
      const good = build(await receiver.getAddress());
      const to = await receiver.getAddress();

      await assert.rejects(routeForkFromSvm(connection, good, { gasLimitOverride: 100_000n }), /gasLimitOverride 100000 is below the gas limit 200000/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { onRampAddress: getBytes(keccak256("0x01")) })]), /InvalidOnRamp/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { offRampAddress: getBytes(to) })]), /InvalidOffRamp/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { destChainSelector: 1n })]), /InvalidMessageDestChainSelector/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { sourceChainSelector: 1n })]), /source chain selector 1/);
      await assert.rejects(routeForkFromSvm(connection, [good, {} as SvmSentMessage]), /no encodedMessage/);
      assert.equal(await receiver.messageCount(), 0n, "no message ran");
    });

    if (fork.chainId === 11155111) {
      it("mints CCIP-BnM to the receiver for a token message from Solana", async (t) => {
        const connection = await connectFork(fork);
        const { ethers } = connection;
        const lane = SVM_FORK_LANES[fork.chainId];
        if (!(await offRamp20(connection, lane))) return t.skip(NO_OFFRAMP_20);
        const { evmToken, solanaMint } = lane.ccipBnM!;
        const receiver = await deployTestContract(ethers, "SvmMessageReceiver", lane.router);
        const receiverAddress = await receiver.getAddress();
        const bnm = new Contract(evmToken, ["function balanceOf(address) view returns (uint256)"], ethers.provider);

        const message = (await messageBuilder(connection, lane))(receiverAddress, {
          ccipReceiveGasLimit: 500_000,
          tokenTransfer: encodeTokenTransfer({
            amount: 1_000_000_000n, // 1 token of 9 decimals on Solana
            sourcePool: new PublicKey("BqGg42v35Ghuigi4smWU9KKQTUnQb5ATocDbJikHjocS").toBytes(), // the devnet pool state
            sourceToken: new PublicKey(solanaMint).toBytes(),
            destToken: getBytes(evmToken),
            tokenReceiver: getBytes(receiverAddress),
            extraData: getBytes(AbiCoder.defaultAbiCoder().encode(["uint8"], [9])),
          }),
        });
        const before = (await bnm.balanceOf(receiverAddress)) as bigint;
        const [result] = await routeForkFromSvm(connection, message);
        assert.equal(result.state, "Success", result.error);
        assert.equal((await bnm.balanceOf(receiverAddress)) - before, 10n ** 18n, "1e9 units of 9 decimals are 1e18 of 18");
        const [received] = await receiver.latestTokenAmounts();
        assert.equal(received.token.toLowerCase(), evmToken.toLowerCase());
        assert.equal(received.amount, 10n ** 18n);
      });
    }
  });
}
