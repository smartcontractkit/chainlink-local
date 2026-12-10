// Fork mode, EVM side: on Hardhat 3 forks of Ethereum Sepolia and Ethereum mainnet, a real `ccipSend` to Solana is read
// back from the live OnRamp (`readSvmSends`), and messages from Solana run on the live OffRamp (`routeForkFromSvm`).
// Run with `npm run test:svm-fork-evm`; needs ETHEREUM_SEPOLIA_RPC_URL and ETHEREUM_MAINNET_RPC_URL in the environment.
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
  { networkName: "ethereumMainnetFork", rpcVariable: "ETHEREUM_MAINNET_RPC_URL", chainId: 1 },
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

/** Messages the way the live Solana Router sends them: the onRamp and OffRamp are the ones the live OffRamp has. */
async function messageBuilder(connection: Awaited<ReturnType<typeof connectFork>>, lane: (typeof SVM_FORK_LANES)[number]) {
  const { provider } = connection.ethers;
  const router = new Contract(lane.router, ["function getOffRamps() view returns (tuple(uint64 sourceChainSelector, address offRamp)[])"], provider);
  const { offRamp } = (await router.getOffRamps()).find((entry: { sourceChainSelector: bigint }) => entry.sourceChainSelector === lane.solanaChainSelector);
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
  describe(`fork EVM side: ${fork.networkName}`, () => {
    it("reads a real send to Solana from the live OnRamp", async () => {
      const connection = await connectFork(fork);
      const { ethers } = connection;
      const lane = SVM_FORK_LANES[fork.chainId];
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

    it("executes a message from Solana on the live OffRamp, once", async () => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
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

    it("reports a receiver that reverts, and throws when the retry fails again", async () => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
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

    it("fails a receiver that runs out of gas, and succeeds with a gasLimitOverride", async () => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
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

    it("rejects a bad message or override before executing any message", async () => {
      const connection = await connectFork(fork);
      const lane = SVM_FORK_LANES[fork.chainId];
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
      it("mints CCIP-BnM to the receiver for a token message from Solana", async () => {
        const connection = await connectFork(fork);
        const { ethers } = connection;
        const lane = SVM_FORK_LANES[fork.chainId];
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
