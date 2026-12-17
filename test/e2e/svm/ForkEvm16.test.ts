// Fork mode, EVM side, CCIP 1.6: on Hardhat 3 forks of Arbitrum Sepolia, Base Sepolia, BNB Chain testnet (-> Solana
// devnet) and Arbitrum, Base, BNB Chain (-> mainnet-beta), a real `ccipSend` to Solana is read back from a live 1.6
// OnRamp (`readSvmSends`; where the live OnRamp is not 1.6 this is skipped, see ForkEvm.test.ts), and 1.6 messages from
// Solana run through the live 1.6 OffRamp (`routeForkFromSvm`): commit, then execute. Run with
// `npm run test:svm-fork-evm`. Each lane is skipped when its RPC variable is not set.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AbiCoder, Contract, ContractFactory, ZeroAddress, getAddress, getBytes, hexlify, keccak256, toUtf8Bytes, toUtf8String } from "ethers";
import { network } from "hardhat";
import { PublicKey } from "@solana/web3.js";
import { SVM_FORK_LANES, readSvmSends, routeForkFromSvm } from "../../../scripts/svm/forkEvm.ts";
import type { SvmSentMessage } from "../../../scripts/svm/send.ts";
import { svmExtraArgs } from "../../../scripts/svm/extraArgs.ts";

const LANES = [
  { networkName: "arbitrumSepoliaFork", rpcVariable: "ARBITRUM_SEPOLIA_RPC_URL", chainId: 421614 },
  { networkName: "baseSepoliaFork", rpcVariable: "BASE_SEPOLIA_RPC_URL", chainId: 84532 },
  { networkName: "bnbTestnetFork", rpcVariable: "BNB_TESTNET_RPC_URL", chainId: 97 },
  { networkName: "arbitrumMainnetFork", rpcVariable: "ARBITRUM_MAINNET_RPC_URL", chainId: 42161 },
  { networkName: "baseMainnetFork", rpcVariable: "BASE_MAINNET_RPC_URL", chainId: 8453 },
  { networkName: "bnbMainnetFork", rpcVariable: "BNB_MAINNET_RPC_URL", chainId: 56 },
] as const;

/** Whether the live OnRamp the chain's Router has for Solana is CCIP 1.6. */
async function sends16(connection: Connection, lane: (typeof SVM_FORK_LANES)[number]): Promise<boolean> {
  const { provider } = connection.ethers;
  // EDR refuses an eth_call on a fresh fork of some chains until a block is mined on top of the fork block.
  await connection.provider.request({ method: "evm_mine", params: [] });
  const onRamp = await new Contract(lane.router, ["function getOnRamp(uint64) view returns (address)"], provider).getOnRamp(lane.solanaChainSelector);
  const version: string = await new Contract(onRamp, ["function typeAndVersion() view returns (string)"], provider).typeAndVersion();
  return version.startsWith("OnRamp 1.6");
}
const NOT_16 = "the live OnRamp to Solana is not CCIP 1.6";

/** Hides the RPC URLs in an error message: Hardhat and ethers errors can carry them. */
function redact(error: unknown): Error {
  let text = error instanceof Error ? error.message : String(error);
  for (const { rpcVariable } of LANES) {
    const url = process.env[rpcVariable];
    if (url) text = text.split(url).join(`<${rpcVariable}>`);
  }
  return new Error(text);
}

type Connection = Awaited<ReturnType<typeof network.connect>>;

async function connectFork(lane: (typeof LANES)[number]): Promise<Connection> {
  try {
    return await network.connect(lane.networkName);
  } catch (error) {
    throw redact(error);
  }
}

const solanaSender = getBytes(keccak256(toUtf8Bytes("solana wallet")));
let nextMessage = 0;

/** The compiled artifact of a contract of `src/test/ccip`, deployed through the fork's first signer. */
async function deployTestContract(connection: Connection, name: string, router: string) {
  const { default: artifact } = await import(`../../../artifacts/src/test/ccip/${name}.sol/${name}.json`, { with: { type: "json" } });
  const [signer] = await connection.ethers.getSigners();
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(router);
  await contract.waitForDeployment();
  return contract;
}

const ROUTER_ABI = ["function getOffRamps() view returns (tuple(uint64 sourceChainSelector, address offRamp)[])"];
const OFFRAMP_ABI = [
  "function typeAndVersion() view returns (string)",
  "function getSourceChainConfig(uint64) view returns (tuple(address router, bool isEnabled, uint64 minSeqNr, bool isRMNVerificationDisabled, bytes onRamp))",
  "function getStaticConfig() view returns (tuple(uint64 chainSelector, uint16 gasForCallExactCheck, address rmnRemote, address tokenAdminRegistry, address nonceManager))",
];

/** Messages the way the live Solana Router sends them: the next sequence number is the live OffRamp's `minSeqNr`. */
async function messageBuilder(connection: Connection, lane: (typeof SVM_FORK_LANES)[number]) {
  const { provider } = connection.ethers;
  await connection.provider.request({ method: "evm_mine", params: [] });
  const offRamps = (await new Contract(lane.router, ROUTER_ABI, provider).getOffRamps()) as { sourceChainSelector: bigint; offRamp: string }[];
  let offRamp: Contract | undefined;
  for (const entry of offRamps) {
    if (entry.sourceChainSelector !== lane.solanaChainSelector) continue;
    const candidate = new Contract(entry.offRamp, OFFRAMP_ABI, provider);
    if ((await candidate.typeAndVersion()).startsWith("OffRamp 1.6")) offRamp = candidate;
  }
  assert.ok(offRamp, "the Router has a 1.6 OffRamp for Solana");
  let sequenceNumber = (await offRamp.getSourceChainConfig(lane.solanaChainSelector)).minSeqNr as bigint;
  const build = (receiver: string, overrides: Partial<SvmSentMessage> = {}): SvmSentMessage => {
    const id = nextMessage++;
    return {
      ccipVersion: "1.6",
      signature: "",
      messageId: keccak256(toUtf8Bytes(`solana message ${Date.now()} ${id}`)),
      sourceChainSelector: lane.solanaChainSelector,
      destChainSelector: lane.evmChainSelector,
      sequenceNumber: sequenceNumber++,
      nonce: 0n,
      sender: solanaSender,
      receiver: getAddress(receiver),
      data: toUtf8Bytes("hello evm"),
      gasLimit: 200_000n,
      finality: "0x00000000",
      ...overrides,
    };
  };
  return { build, offRamp, peekSequence: () => sequenceNumber };
}

for (const fork of LANES) {
  const lane = SVM_FORK_LANES[fork.chainId];
  const skip = process.env[fork.rpcVariable] ? false : `${fork.rpcVariable} is not set`;
  describe(`fork EVM side, CCIP 1.6: ${fork.networkName}`, { skip }, () => {
    it("is a registered lane", () => {
      assert.equal(lane.chainId, fork.chainId);
    });

    it("reads a real send to Solana from the live OnRamp", async (t) => {
      const connection = await connectFork(fork);
      if (!(await sends16(connection, lane))) return t.skip(NOT_16);
      const { ethers } = connection;
      const [signer] = await ethers.getSigners();
      const sender = await ethers.deployContract("SvmMessageSender", [lane.router, ZeroAddress]);
      await (await signer.sendTransaction({ to: await sender.getAddress(), value: 10n ** 18n })).wait();

      const solanaProgram = keccak256(toUtf8Bytes("some solana program")); // any non-zero 32 bytes
      const accounts = [keccak256("0x01"), keccak256("0x02")];
      const extraArgs = svmExtraArgs({ computeUnits: 400_000, accounts: accounts.map((account) => getBytes(account)), writableBitmap: 0b11n });
      const data = toUtf8Bytes("hello solana 1.6");
      const receipt = await (await sender.send(lane.solanaChainSelector, solanaProgram, data, extraArgs, ZeroAddress)).wait();

      const sends = await readSvmSends(receipt!, { provider: ethers.provider });
      assert.equal(sends.length, 1);
      const [send] = sends;
      assert.equal(send.ccipVersion, "1.6");
      assert.equal(send.destChainSelector, lane.solanaChainSelector);
      const { message } = send as Extract<typeof send, { ccipVersion: "1.6" }>;
      const sentEvent = sender.interface.parseLog(receipt!.logs.find((log) => log.address === sender.target)!)!;
      assert.equal(message.messageId, sentEvent.args.messageId);
      assert.equal(send.messageId, message.messageId);
      assert.equal(message.sourceChainSelector, lane.evmChainSelector);
      assert.ok(message.sequenceNumber > 0n);
      assert.equal(message.nonce, 0n);
      assert.equal(message.sender, await sender.getAddress());
      assert.equal(hexlify(message.receiver), solanaProgram);
      assert.equal(toUtf8String(message.data), "hello solana 1.6");
      assert.equal(hexlify(message.extraArgs), extraArgs);
      const [computeUnits, bitmap, , tokenReceiver, extraAccounts] = AbiCoder.defaultAbiCoder().decode(
        ["tuple(uint32,uint64,bool,bytes32,bytes32[])"],
        message.extraArgs.subarray(4),
      )[0];
      assert.equal(computeUnits, 400_000n);
      assert.equal(bitmap, 0b11n);
      assert.equal(tokenReceiver, "0x" + "00".repeat(32));
      assert.deepEqual([...extraAccounts], accounts);
      assert.deepEqual(message.tokenAmounts, []);

      // A transaction that sent nothing to Solana reads as no send.
      const plain = await (await signer.sendTransaction({ to: signer.address, value: 1n })).wait();
      assert.deepEqual(await readSvmSends(plain!, { provider: ethers.provider }), []);
    });

    if (lane.ccipBnM) {
      const { evmToken, solanaMint } = lane.ccipBnM;
      it("reads a real token send to Solana: amount and destination mint", async (t) => {
        const connection = await connectFork(fork);
        if (!(await sends16(connection, lane))) return t.skip(NOT_16);
        const { ethers } = connection;
        const [signer] = await ethers.getSigners();
        const sender = await ethers.deployContract("SvmMessageSender", [lane.router, ZeroAddress]);
        const senderAddress = await sender.getAddress();
        await (await signer.sendTransaction({ to: senderAddress, value: 10n ** 18n })).wait();
        const bnm = new Contract(evmToken, ["function drip(address)", "function balanceOf(address) view returns (uint256)"], signer);
        await (await bnm.drip(senderAddress)).wait();

        const tokenReceiver = new PublicKey(getBytes(keccak256("0x03")));
        const extraArgs = svmExtraArgs({ computeUnits: 0, accounts: [], writableBitmap: 0n, tokenReceiver });
        const receipt = await (
          await sender.sendToken(lane.solanaChainSelector, keccak256("0x04"), "0x", extraArgs, ZeroAddress, evmToken, 1000n)
        ).wait();

        const [send] = await readSvmSends(receipt!, { provider: ethers.provider });
        assert.equal(send.ccipVersion, "1.6");
        const { message } = send as Extract<typeof send, { ccipVersion: "1.6" }>;
        assert.equal(message.tokenAmounts.length, 1);
        const [token] = message.tokenAmounts;
        assert.equal(token.amount, 1000n);
        assert.equal(new PublicKey(token.destTokenAddress).toBase58(), solanaMint);
        assert.equal(token.sourcePoolAddress, getAddress(token.sourcePoolAddress));
        assert.equal(hexlify(message.extraArgs), extraArgs);
      });
    }

    it("executes a message from Solana through the live OffRamp, once", async () => {
      const connection = await connectFork(fork);
      const receiver = await deployTestContract(connection, "SvmMessageReceiver", lane.router);
      const { build } = await messageBuilder(connection, lane);
      const message = build(await receiver.getAddress());

      const [result] = await routeForkFromSvm(connection, message);
      assert.equal(result.state, "Success", result.error);
      assert.equal(result.messageId, message.messageId);
      assert.equal(result.gasLimit, 200_000n);
      assert.equal(await receiver.messageCount(), 1n);
      assert.equal(await receiver.latestMessageId(), message.messageId);
      assert.equal(await receiver.latestSourceChainSelector(), lane.solanaChainSelector);
      assert.equal(await receiver.latestSender(), hexlify(solanaSender));
      assert.equal(toUtf8String(await receiver.latestData()), "hello evm");
      assert.equal(result.receipt.hash, result.evmTransactionHash);

      await assert.rejects(routeForkFromSvm(connection, message), /already executed/);
      assert.equal(await receiver.messageCount(), 1n);
    });

    it("routes several messages in sequence, in one call", async () => {
      const connection = await connectFork(fork);
      const receiver = await deployTestContract(connection, "SvmMessageReceiver", lane.router);
      const { build } = await messageBuilder(connection, lane);
      const results = await routeForkFromSvm(connection, [build(await receiver.getAddress()), build(await receiver.getAddress())]);
      assert.deepEqual(results.map((result) => result.state), ["Success", "Success"]);
      assert.equal(await receiver.messageCount(), 2n);
    });

    it("reports a receiver that reverts, and throws when the retry fails again", async () => {
      const connection = await connectFork(fork);
      const receiver = await deployTestContract(connection, "SvmMessageReceiver", lane.router);
      await (await receiver.setShouldRevert(true)).wait();
      const { build } = await messageBuilder(connection, lane);
      const message = build(await receiver.getAddress());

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
      const receiver = await deployTestContract(connection, "SvmGasHungryReceiver", lane.router);
      const { build } = await messageBuilder(connection, lane);
      const message = build(await receiver.getAddress(), { gasLimit: 300_000n }); // needs ~660k

      const [failure] = await routeForkFromSvm(connection, message);
      assert.equal(failure.state, "Failure");
      assert.equal(failure.gasLimit, 300_000n);
      assert.match(failure.error!, /ran out of gas.*gasLimitOverride/);

      const [retry] = await routeForkFromSvm(connection, message, { gasLimitOverride: 1_000_000n });
      assert.equal(retry.state, "Success", retry.error);
      assert.equal(retry.gasLimit, 1_000_000n);
      assert.equal(await receiver.slots(29), 30n);
    });

    it("applies a gasLimitOverride given with a message that has not run yet", async () => {
      const connection = await connectFork(fork);
      const receiver = await deployTestContract(connection, "SvmGasHungryReceiver", lane.router);
      const { build } = await messageBuilder(connection, lane);
      const [result] = await routeForkFromSvm(connection, build(await receiver.getAddress(), { gasLimit: 300_000n }), { gasLimitOverride: 1_000_000n });
      assert.equal(result.state, "Success", result.error);
      assert.equal(result.gasLimit, 1_000_000n);
    });

    it("rejects a bad message or override before running any message", async () => {
      const connection = await connectFork(fork);
      const receiver = await deployTestContract(connection, "SvmMessageReceiver", lane.router);
      const to = await receiver.getAddress();
      const { build, peekSequence } = await messageBuilder(connection, lane);
      const good = build(to);

      await assert.rejects(routeForkFromSvm(connection, good, { gasLimitOverride: 100_000n }), /gasLimitOverride 100000 is below the gas limit 200000/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { destChainSelector: 1n })]), /InvalidMessageDestChainSelector/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { sourceChainSelector: 1n })]), /source chain selector 1/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { sequenceNumber: peekSequence() + 5n })]), /expects \d+ next.*InvalidInterval/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { sender: new Uint8Array(20) })]), /20-byte sender/);
      await assert.rejects(routeForkFromSvm(connection, [good, build(to, { nonce: 1n })]), /nonce 1/);
      await assert.rejects(routeForkFromSvm(connection, [good, {} as SvmSentMessage]), /message 0 is CCIP 1.6 and message 1 is not/);
      assert.equal(await receiver.messageCount(), 0n, "no message ran");
    });

    if (lane.ccipBnM) {
      const { evmToken, solanaMint } = lane.ccipBnM;
      it("mints CCIP-BnM to the receiver for a token message from Solana", async () => {
        const connection = await connectFork(fork);
        const { ethers } = connection;
        const receiver = await deployTestContract(connection, "SvmMessageReceiver", lane.router);
        const receiverAddress = await receiver.getAddress();
        const bnm = new Contract(evmToken, ["function balanceOf(address) view returns (uint256)"], ethers.provider);
        const { build, offRamp } = await messageBuilder(connection, lane);

        // The pool of the token on this chain knows the Solana pool(s) it accepts tokens from.
        const { tokenAdminRegistry } = await offRamp.getStaticConfig();
        const pool = await new Contract(tokenAdminRegistry, ["function getPool(address) view returns (address)"], ethers.provider).getPool(evmToken);
        const remotePools = (await new Contract(pool, ["function getRemotePools(uint64) view returns (bytes[])"], ethers.provider).getRemotePools(
          lane.solanaChainSelector,
        )) as string[];
        const sourcePool = remotePools.map((remote) => getBytes(remote)).find((remote) => remote.length === 32);
        assert.ok(sourcePool, "the BnM pool has a Solana remote pool");

        const message = build(receiverAddress, {
          gasLimit: 500_000n,
          token: {
            mint: new PublicKey(solanaMint),
            sourcePool,
            destToken: getAddress(evmToken),
            amount: 1_000_000_000n, // 1 token of 9 decimals on Solana
            extraData: getBytes(AbiCoder.defaultAbiCoder().encode(["uint8"], [9])),
          },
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
