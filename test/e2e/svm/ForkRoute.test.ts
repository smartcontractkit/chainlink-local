// Fork mode end to end, both directions, through the live programs on both sides: a real `ccipSend` on a Hardhat 3 fork
// of Ethereum Sepolia (or Ethereum mainnet) goes through the live Router and OnRamp, and `routeForkToSvm` delivers the
// OnRamp's own message on a fork of Solana devnet (or mainnet-beta); a real `svm.send` through the live Solana Router
// is delivered by `routeForkFromSvm` through the live EVM OffRamp. The same on the CCIP 1.6 lane of Base Sepolia and
// devnet. Run with `npm run test:svm-fork-evm`; needs ETHEREUM_SEPOLIA_RPC_URL, ETHEREUM_MAINNET_RPC_URL and
// BASE_SEPOLIA_RPC_URL in the environment (Solana uses SOLANA_DEVNET_RPC_URL / SOLANA_MAINNET_RPC_URL when set, else
// its public endpoints).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ZeroAddress, hexlify, toUtf8Bytes } from "ethers";
import { network } from "hardhat";
import {
  SVM_FORK_LANES,
  exampleReceiver,
  retryToSvm,
  routeForkFromSvm,
  routeForkToSvm,
  startSvmFork,
  svmExtraArgs,
  type SvmCluster,
  type SvmFork,
} from "../../../scripts/svm/index.ts";
import { associatedTokenAddress } from "../../../scripts/svm/tokens.ts";
import { deployReceiver16 } from "./forkReceiver16.ts";

const { AnchorProvider, Program, Wallet } = anchor;

const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

const PAIRS16 = [{ networkName: "baseSepoliaFork", rpcVariable: "BASE_SEPOLIA_RPC_URL", chainId: 84532, cluster: "devnet" }] as const;

const PAIRS = [
  { networkName: "sepoliaFork", rpcVariable: "ETHEREUM_SEPOLIA_RPC_URL", chainId: 11155111, cluster: "devnet" },
  { networkName: "ethereumMainnetFork", rpcVariable: "ETHEREUM_MAINNET_RPC_URL", chainId: 1, cluster: "mainnet-beta" },
] as const satisfies readonly { networkName: string; rpcVariable: string; chainId: number; cluster: SvmCluster }[];

/** Hides the RPC URLs in an error message: Hardhat and ethers errors can carry them. */
function redact(error: unknown): Error {
  let text = error instanceof Error ? error.message : String(error);
  for (const { rpcVariable } of [...PAIRS, ...PAIRS16]) {
    const url = process.env[rpcVariable];
    if (url) text = text.split(url).join(`<${rpcVariable}>`);
  }
  return new Error(text);
}

for (const pair of PAIRS) {
  describe(`fork mode end to end: ${pair.networkName} -> Solana ${pair.cluster}`, () => {
    const lane = SVM_FORK_LANES[pair.chainId];
    let svm: SvmFork;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let connection: any, ethers: any, sender: any;
    let receiverProgram: PublicKey;
    let counter: PublicKey;
    let accounts: PublicKey[];
    const readCounter = async () => (await svm.connection.getAccountInfo(counter))!.data.readBigUInt64LE(8);

    before(async () => {
      if (!process.env[pair.rpcVariable]) {
        throw new Error(`Set ${pair.rpcVariable} to an archive-capable RPC URL of the chain (id ${pair.chainId}) to run this fork test.`);
      }
      try {
        connection = await network.connect(pair.networkName);
        ({ ethers } = connection);
      } catch (error) {
        throw redact(error);
      }
      sender = await ethers.deployContract("SvmMessageSender", [lane.router, ZeroAddress]);
      const [funder] = await ethers.getSigners();
      await (await funder.sendTransaction({ to: await sender.getAddress(), value: 10n ** 18n })).wait();

      svm = await startSvmFork({ cluster: pair.cluster });
      const receiver = await exampleReceiver({ ccipVersion: "2.0" });
      receiverProgram = receiver.programId;
      await svm.deployProgram(receiver.programPath, receiverProgram);
      counter = PublicKey.findProgramAddressSync([Buffer.from("counter")], receiverProgram)[0];
      const config = PublicKey.findProgramAddressSync([Buffer.from("external_execution_config")], receiverProgram)[0];
      accounts = [config, counter, SystemProgram.programId];
      const program = new Program(receiver.idl as never, new AnchorProvider(svm.connection, new Wallet(svm.payer), { commitment: "confirmed" }));
      const init = await program.methods
        .initialize(svm.ccip.router)
        .accounts({ counter, externalExecutionConfig: config, authority: svm.payer.publicKey, systemProgram: SystemProgram.programId })
        .instruction();
      await svm.sendAndConfirm(new Transaction().add(init));
    });

    after(() => svm?.stop());

    it("delivers a real ccipSend through the live programs on both sides", async () => {
      const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts, writableBitmap: 0b11n });
      const receipt = await (
        await sender.send(lane.solanaChainSelector, hexlify(receiverProgram.toBytes()), toUtf8Bytes("hello fork"), extraArgs, ZeroAddress)
      ).wait();

      const start = performance.now();
      const [result] = await routeForkToSvm(svm, receipt, { provider: ethers.provider });
      console.log(`[svm-timing] fork route ${pair.networkName}->${pair.cluster} ${Math.round(performance.now() - start)}ms`);
      assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
      assert.equal(result.messageId, result.evmMessageId, "on CCIP 2.0 the Solana id is the EVM id");
      assert.equal(await readCounter(), 1n);

      const again = await retryToSvm(svm, result.evmMessageId);
      assert.equal(again.alreadyExecuted, true);
      assert.equal(await readCounter(), 1n);
    });

    it("delivers a real ccipSend of CCIP-BnM to a Token-2022 account, scaled to 9 decimals", async (t) => {
      if (!lane.ccipBnM) return t.skip("CCIP-BnM exists on the testnets only");
      const SEPOLIA_BNM = lane.ccipBnM.evmToken;
      const DEVNET_BNM = new PublicKey(lane.ccipBnM.solanaMint);
      const bnm = await ethers.getContractAt("BurnMintERC677Helper", SEPOLIA_BNM);
      await bnm.drip(await sender.getAddress()); // the faucet drips 1 BnM (1e18)
      const amount = 10n ** 18n;
      const owner = Keypair.generate().publicKey;

      // A token-only message: no receiver program, the tokens go to `owner`'s associated token account.
      const extraArgs = svmExtraArgs({ computeUnits: 0, accounts: [], writableBitmap: 0n, tokenReceiver: owner });
      const receipt = await (
        await sender.sendToken(lane.solanaChainSelector, "0x" + "00".repeat(32), "0x", extraArgs, ZeroAddress, SEPOLIA_BNM, amount)
      ).wait();

      const [result] = await routeForkToSvm(svm, receipt, { provider: ethers.provider });
      assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
      const account = await svm.connection.getAccountInfo(associatedTokenAddress(DEVNET_BNM, owner, TOKEN_2022));
      assert.equal(account?.owner.toBase58(), TOKEN_2022.toBase58());
      assert.equal(await svm.tokenBalance(DEVNET_BNM, owner), amount / 10n ** 9n);
    });

    it("sends from Solana and delivers through the live EVM OffRamp", async () => {
      const evmReceiver = await ethers.deployContract("SvmMessageReceiver", [lane.router]);
      const sent = await svm.send({
        sender: svm.payer,
        receiver: await evmReceiver.getAddress(),
        data: Buffer.from("hello from solana"),
        gasLimit: 300_000n,
        destChainSelector: lane.evmChainSelector,
      });
      assert.equal(sent.ccipVersion, "2.0");
      assert.equal(sent.destChainSelector, lane.evmChainSelector);

      const [result] = await routeForkFromSvm(connection, sent);
      assert.equal(result.state, "Success", result.error);
      assert.equal(result.messageId, sent.messageId, "the EVM OffRamp executes the Solana message id");
      assert.equal(await evmReceiver.latestData(), hexlify(Buffer.from("hello from solana")));
      assert.equal(await evmReceiver.latestSender(), hexlify(svm.payer.publicKey.toBytes()));
      await assert.rejects(routeForkFromSvm(connection, sent), /already executed/i);
    });

    it("sends CCIP-BnM from Solana: the live Solana pool burns, the live EVM pool mints", async (t) => {
      if (!lane.ccipBnM) return t.skip("CCIP-BnM exists on the testnets only");
      const mint = new PublicKey(lane.ccipBnM.solanaMint);
      const bnm = await ethers.getContractAt("BurnMintERC677Helper", lane.ccipBnM.evmToken);
      const evmReceiver = await ethers.deployContract("SvmMessageReceiver", [lane.router]);
      const wallet = Keypair.generate();
      await svm.connection.confirmTransaction(await svm.connection.requestAirdrop(wallet.publicKey, 10e9), "confirmed");
      await svm.mintTokens(mint, wallet.publicKey, 10n ** 9n); // 1 BnM at 9 decimals

      const sent = await svm.send({
        sender: wallet,
        receiver: await evmReceiver.getAddress(),
        data: Buffer.from("with bnm"),
        gasLimit: 500_000n, // the receiver also stores the token amounts
        token: { mint, amount: 10n ** 9n },
        destChainSelector: lane.evmChainSelector,
      });
      assert.equal(await svm.tokenBalance(mint, wallet.publicKey), 0n);

      const [result] = await routeForkFromSvm(connection, sent);
      assert.equal(result.state, "Success", result.error);
      assert.equal(await bnm.balanceOf(await evmReceiver.getAddress()), 10n ** 18n, "1e9 at 9 decimals is 1e18 at 18");
    });
  });
}

for (const pair of PAIRS16) {
  describe(`fork mode end to end, CCIP 1.6: ${pair.networkName} <-> Solana ${pair.cluster}`, () => {
    const lane = SVM_FORK_LANES[pair.chainId];
    let svm: SvmFork;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let connection: any, ethers: any, sender: any;
    let receiverProgram: PublicKey;
    let counter: PublicKey;
    let accounts: PublicKey[];
    const readCounter = async () => (await svm.connection.getAccountInfo(counter))!.data.readBigUInt64LE(8);

    before(async () => {
      if (!process.env[pair.rpcVariable]) {
        throw new Error(`Set ${pair.rpcVariable} to an archive-capable RPC URL of the chain (id ${pair.chainId}) to run this fork test.`);
      }
      try {
        connection = await network.connect(pair.networkName);
        ({ ethers } = connection);
      } catch (error) {
        throw redact(error);
      }
      sender = await ethers.deployContract("SvmMessageSender", [lane.router, ZeroAddress]);
      const [funder] = await ethers.getSigners();
      await (await funder.sendTransaction({ to: await sender.getAddress(), value: 10n ** 18n })).wait();

      // One fork serves the cluster's 2.0 lane and its 1.6 lanes.
      svm = await startSvmFork({ cluster: pair.cluster });
      const receiver = await exampleReceiver({ ccipVersion: "1.6" });
      receiverProgram = receiver.programId;
      const { counter: counterAccount, externalExecutionConfig } = await deployReceiver16(svm, receiver);
      counter = counterAccount;
      accounts = [externalExecutionConfig, counter, SystemProgram.programId];
    });

    after(() => svm?.stop());

    it("delivers a real 1.6 ccipSend through the live 1.6 OnRamp and the live Solana 1.6 OffRamp", async () => {
      const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts, writableBitmap: 0b11n });
      const receipt = await (
        await sender.send(lane.solanaChainSelector, hexlify(receiverProgram.toBytes()), toUtf8Bytes("hello 1.6 lane"), extraArgs, ZeroAddress)
      ).wait();

      const [result] = await routeForkToSvm(svm, receipt, { provider: ethers.provider });
      assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
      assert.equal(await readCounter(), 1n);
    });

    it("sends from Solana on the 1.6 lane and delivers through the live EVM 1.6 OffRamp", async () => {
      const evmReceiver = await ethers.deployContract("SvmMessageReceiver", [lane.router]);
      const sent = await svm.send({
        sender: svm.payer,
        receiver: await evmReceiver.getAddress(),
        data: Buffer.from("hello from solana 1.6"),
        gasLimit: 300_000n,
        destChainSelector: lane.evmChainSelector,
      });
      assert.equal(sent.ccipVersion, "1.6");
      assert.equal(sent.nonce, 0n, "1.6 sends to EVM are out of order");

      const [result] = await routeForkFromSvm(connection, sent);
      assert.equal(result.state, "Success", result.error);
      assert.equal(result.messageId, sent.messageId);
      assert.equal(await evmReceiver.latestData(), hexlify(Buffer.from("hello from solana 1.6")));
      assert.equal(await evmReceiver.latestSender(), hexlify(svm.payer.publicKey.toBytes()));
    });

    it("sends CCIP-BnM from Solana on the 1.6 lane: the live Solana pool burns, the live EVM pool mints", async () => {
      assert.ok(lane.ccipBnM, "CCIP-BnM is registered for this lane");
      const mint = new PublicKey(lane.ccipBnM.solanaMint);
      const bnm = await ethers.getContractAt("BurnMintERC677Helper", lane.ccipBnM.evmToken);
      const evmReceiver = await ethers.deployContract("SvmMessageReceiver", [lane.router]);
      const wallet = Keypair.generate();
      await svm.connection.confirmTransaction(await svm.connection.requestAirdrop(wallet.publicKey, 10e9), "confirmed");
      await svm.mintTokens(mint, wallet.publicKey, 10n ** 9n); // 1 BnM at 9 decimals

      const sent = await svm.send({
        sender: wallet,
        receiver: await evmReceiver.getAddress(),
        data: Buffer.from("with bnm"),
        gasLimit: 500_000n,
        token: { mint, amount: 10n ** 9n },
        destChainSelector: lane.evmChainSelector,
      });
      assert.equal(await svm.tokenBalance(mint, wallet.publicKey), 0n);

      const [result] = await routeForkFromSvm(connection, sent);
      assert.equal(result.state, "Success", result.error);
      assert.equal(await bnm.balanceOf(await evmReceiver.getAddress()), 10n ** 18n, "1e9 at 9 decimals is 1e18 at 18");
    });
  });
}
