// Fork mode end to end: a real `ccipSend` on a Hardhat 3 fork of Ethereum Sepolia (or Ethereum mainnet) goes through the
// live Router and OnRamp, and `routeForkToSvm` delivers the OnRamp's own message to a receiver on a fork of Solana devnet
// (or mainnet-beta), through the live CCIP programs. Run with `npm run test:svm-fork-evm`; needs
// ETHEREUM_SEPOLIA_RPC_URL and ETHEREUM_MAINNET_RPC_URL in the environment (Solana uses its public endpoints).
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
  routeForkToSvm,
  startSvmFork,
  svmExtraArgs,
  type SvmCluster,
  type SvmLocal,
} from "../../../scripts/svm/index.ts";
import { associatedTokenAddress } from "../../../scripts/svm/tokens.ts";

const { AnchorProvider, Program, Wallet } = anchor;

/** CCIP-BnM on Ethereum Sepolia (18 decimals) and its Solana devnet mint (Token-2022, 9 decimals). Mainnet has no BnM. */
const SEPOLIA_BNM = "0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05";
const DEVNET_BNM = new PublicKey("3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6");
const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

const PAIRS = [
  { networkName: "sepoliaFork", rpcVariable: "ETHEREUM_SEPOLIA_RPC_URL", chainId: 11155111, cluster: "devnet" },
  { networkName: "ethereumMainnetFork", rpcVariable: "ETHEREUM_MAINNET_RPC_URL", chainId: 1, cluster: "mainnet-beta" },
] as const satisfies readonly { networkName: string; rpcVariable: string; chainId: number; cluster: SvmCluster }[];

/** Hides the RPC URLs in an error message: Hardhat and ethers errors can carry them. */
function redact(error: unknown): Error {
  let text = error instanceof Error ? error.message : String(error);
  for (const { rpcVariable } of PAIRS) {
    const url = process.env[rpcVariable];
    if (url) text = text.split(url).join(`<${rpcVariable}>`);
  }
  return new Error(text);
}

for (const pair of PAIRS) {
  describe(`fork mode end to end: ${pair.networkName} -> Solana ${pair.cluster}`, () => {
    const lane = SVM_FORK_LANES[pair.chainId];
    let svm: SvmLocal;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let ethers: any, sender: any;
    let receiverProgram: PublicKey;
    let counter: PublicKey;
    let accounts: PublicKey[];
    const readCounter = async () => (await svm.connection.getAccountInfo(counter))!.data.readBigUInt64LE(8);

    before(async () => {
      if (!process.env[pair.rpcVariable]) {
        throw new Error(`Set ${pair.rpcVariable} to an archive-capable RPC URL of the chain (id ${pair.chainId}) to run this fork test.`);
      }
      try {
        ({ ethers } = await network.connect(pair.networkName));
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
      if (pair.cluster !== "devnet") return t.skip("CCIP-BnM exists on Sepolia and devnet only");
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
  });
}
