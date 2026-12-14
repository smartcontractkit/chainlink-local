// Fork mode, EVM side: on Hardhat 3 forks of Ethereum Sepolia and Ethereum mainnet, a real `ccipSend` to Solana is read
// back from the live OnRamp (`readSvmSends`), and a message from Solana is executed on the fork (`executeOnEvmFork`).
// Run with `npm run test:svm-fork-evm`; needs ETHEREUM_SEPOLIA_RPC_URL and ETHEREUM_MAINNET_RPC_URL in the environment.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ZeroAddress, getBytes, keccak256, toUtf8Bytes, toUtf8String } from "ethers";
import { network } from "hardhat";
import { SVM_FORK_LANES, executeOnEvmFork, readSvmSends } from "../../../scripts/svm/forkEvm.ts";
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

    it("executes a message from Solana on the fork, and reports a receiver that reverts", async () => {
      const connection = await connectFork(fork);
      const { ethers } = connection;
      const lane = SVM_FORK_LANES[fork.chainId];
      const receiver = await ethers.deployContract("SvmMessageReceiver", [lane.router]);
      const solanaSender = getBytes(keccak256(toUtf8Bytes("solana wallet")));
      const message = {
        messageId: keccak256(toUtf8Bytes(`message ${fork.chainId}`)),
        sourceChainSelector: lane.solanaChainSelector,
        sender: solanaSender,
        data: toUtf8Bytes("hello evm"),
        receiver: await receiver.getAddress(),
        gasLimit: 200_000n,
      };

      const success = await executeOnEvmFork(connection, message);
      assert.equal(success.state, "Success", success.error);
      assert.ok(success.gasUsed! > 0n && success.gasUsed! <= message.gasLimit);
      assert.equal(await receiver.messageCount(), 1n);
      assert.equal(await receiver.latestMessageId(), message.messageId);
      assert.equal(await receiver.latestSourceChainSelector(), lane.solanaChainSelector);
      assert.equal(await receiver.latestSender(), "0x" + Buffer.from(solanaSender).toString("hex"));
      assert.equal(toUtf8String(await receiver.latestData()), "hello evm");

      await (await receiver.setShouldRevert(true)).wait();
      const failure = await executeOnEvmFork(connection, { ...message, messageId: keccak256(toUtf8Bytes("failing")) });
      assert.equal(failure.state, "Failure");
      assert.match(failure.error!, /SvmMessageReceiver: told to revert/);
      assert.equal(await receiver.messageCount(), 1n, "the failed message left no trace");
    });
  });
}
