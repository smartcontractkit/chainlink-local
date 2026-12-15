// Your own Anchor program on the CCIP Solana programs (CCIP 2.0 and 1.6): it receives messages through `ccip_receive`
// (from `svm.deliver` and from a Solidity `ccipSend`), and sends to a Solidity contract by CPI through the Router with
// the instruction `svm.sendInstruction` builds for its PDA. The program is `fixtures/ccip-hello`.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import {
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { network } from "hardhat";
import { routeFromSvm, routeToSvm, startSvmLocal, svmExtraArgs, type CcipVersion, type SvmLocal } from "../../../scripts/svm/index.ts";

const FIXTURE = new URL("./fixtures/ccip-hello/", import.meta.url);
const idl = JSON.parse(fs.readFileSync(new URL("ccip_hello.json", FIXTURE), "utf8"));
const programPath = new URL("ccip_hello.so", FIXTURE).pathname;
const programId = new PublicKey(idl.address);
const [state] = PublicKey.findProgramAddressSync([Buffer.from("state")], programId);
const [ccipSender] = PublicKey.findProgramAddressSync([Buffer.from("ccip_sender")], programId);
const SOLANA_SELECTOR = 16423721717087811551n;
const EVM_SENDER = Buffer.from("1111111111111111111111111111111111111111", "hex");
const VERSIONS: CcipVersion[] = ["2.0", "1.6"];
const LANE_VERSION = { "2.0": 0, "1.6": 1 } as const;
const ONE_SOL = 1_000_000_000;

/** A v0 transaction with its accounts in a new address lookup table: a CPI send carries all of the Router's accounts. */
async function sendWithLookupTable(svm: SvmLocal, instructions: TransactionInstruction[]): Promise<string> {
  const { connection, payer } = svm;
  const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: await connection.getSlot("finalized") });
  const addresses = [...new Set(instructions.flatMap((ix) => ix.keys.map((key) => key.pubkey.toBase58())))].map((key) => new PublicKey(key));
  const extend = AddressLookupTableProgram.extendLookupTable({ lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses });
  await svm.sendAndConfirm(new Transaction().add(create, extend));
  // A table is usable from the slot after it is extended, and Surfnet makes a slot per transaction.
  await svm.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 0 })));
  const lookupTable = (await connection.getAddressLookupTable(table)).value!;
  const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: (await connection.getLatestBlockhash()).blockhash, instructions }).compileToV0Message([lookupTable]);
  const transaction = new VersionedTransaction(message);
  transaction.sign([payer]);
  const signature = await connection.sendTransaction(transaction);
  await connection.confirmTransaction(signature, "confirmed");
  const confirmed = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  if (confirmed?.meta?.err) throw new Error(`transaction failed: ${JSON.stringify(confirmed.meta.err)}\n${(confirmed.meta.logMessages ?? []).join("\n")}`);
  return signature;
}

for (const ccipVersion of VERSIONS) {
  describe(`CCIP ${ccipVersion}: your own Anchor program receives and sends`, () => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    let ethers: any, lane: any, evmSender: any, evmReceiver: any, program: any;
    /* eslint-enable @typescript-eslint/no-explicit-any */
    let svm: SvmLocal;
    const helloState = () => program.account.helloState.fetch(state);
    const owner = () => svm.payer.publicKey;

    before(async () => {
      ({ ethers } = await network.connect());
      const simulator = await ethers.deployContract("CCIPLocalSimulator");
      const [, routerAddress] = await simulator.configuration();
      const router = await ethers.getContractAt("CCIPLocalRouter", routerAddress);
      lane = await ethers.deployContract("CCIPLocalSvmLane", [routerAddress]);
      await router.setSvmLane(lane);
      await router.setSvmLaneVersion(LANE_VERSION[ccipVersion]);
      evmSender = await ethers.deployContract("SvmMessageSender", [routerAddress, ethers.ZeroAddress]);
      const [funder] = await ethers.getSigners();
      await funder.sendTransaction({ to: evmSender, value: ethers.parseEther("1") });
      evmReceiver = await ethers.deployContract("SvmMessageReceiver", [routerAddress]);

      svm = await startSvmLocal({ ccipVersion });
      await svm.deployProgram(programPath, programId);
      program = new anchor.Program(idl, new anchor.AnchorProvider(svm.connection, new anchor.Wallet(svm.payer), { commitment: "confirmed" }));
      await svm.sendAndConfirm(new Transaction().add(await program.methods.initialize(svm.ccip.router).accounts({ owner: owner() }).instruction()));
    });

    after(() => svm?.stop());

    it("receives a delivered message in ccip_receive", async () => {
      const result = await svm.deliver({ receiverProgram: programId, receiverAccounts: [state], receiverWritableBitmap: 0b1n, data: "hello", sender: EVM_SENDER });
      assert.equal(result.state, "Success", result.error);
      const s = await helloState();
      assert.equal(s.received.toString(), "1");
      assert.equal(Buffer.from(s.lastData).toString(), "hello");
      assert.deepEqual(Buffer.from(s.lastSender), EVM_SENDER);
    });

    it("retries a message the program rejected once it accepts again", async () => {
      const pause = async (paused: boolean) =>
        svm.sendAndConfirm(new Transaction().add(await program.methods.setPaused(paused).accounts({ owner: owner() }).instruction()));
      await pause(true);
      const failed = await svm.deliver({ receiverProgram: programId, receiverAccounts: [state], receiverWritableBitmap: 0b1n, data: "later" });
      assert.equal(failed.state, "Failure");
      assert.match(failed.error ?? "", /Paused/);
      await pause(false);
      const retried = await svm.retry(failed.messageId);
      assert.equal(retried.state, "Success", retried.error);
      assert.equal(Buffer.from((await helloState()).lastData).toString(), "later");
    });

    it("rejects a ccip_receive that the OffRamp did not sign", async () => {
      const ix = await program.methods
        .ccipReceive({ messageId: Array(32).fill(0), sourceChainSelector: new anchor.BN(1), sender: Buffer.alloc(20), data: Buffer.from("spoof"), tokenAmounts: [] })
        .accountsPartial({ authority: owner(), offrampProgram: svm.ccip.offRamp, allowedOfframp: SystemProgram.programId, state })
        .instruction();
      await assert.rejects(svm.sendAndConfirm(new Transaction().add(ix)));
    });

    it("receives a Solidity ccipSend routed with routeToSvm", async () => {
      const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts: [state], writableBitmap: 0b1n });
      const receipt = await (await evmSender.send(SOLANA_SELECTOR, ethers.hexlify(programId.toBytes()), ethers.toUtf8Bytes("from solidity"), extraArgs, ethers.ZeroAddress)).wait();
      const [result] = await routeToSvm(svm, receipt);
      assert.equal(result.state, "Success", result.error);
      assert.equal(Buffer.from((await helloState()).lastData).toString(), "from solidity");
    });

    it("sends by CPI through the Router, and routeFromSvm delivers it to Solidity", async () => {
      const receiver = await evmReceiver.getAddress();
      const routerInstruction = await svm.sendInstruction({ sender: ccipSender, receiver, data: Buffer.from("from a program"), gasLimit: 300_000n });
      assert.ok(routerInstruction.programId.equals(svm.ccip.router));
      assert.ok(routerInstruction.keys.some((key) => key.pubkey.equals(ccipSender) && key.isSigner), "the PDA is the signer");
      const send = await program.methods
        .sendToEvm(routerInstruction.data, new anchor.BN(ONE_SOL))
        .accounts({ owner: owner() })
        .remainingAccounts(routerInstruction.keys.map((key) => ({ ...key, isSigner: false })))
        .instruction();
      const signature = await sendWithLookupTable(svm, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), send]);

      const [sent] = await svm.sentMessages({ signature });
      assert.ok(sent, "the Router emitted the message");
      assert.deepEqual(Buffer.from(sent.sender), ccipSender.toBuffer());
      assert.equal(Buffer.from(sent.data).toString(), "from a program");
      assert.equal(sent.gasLimit, 300_000n);
      assert.equal((await helloState()).sent.toString(), "1");

      const [routed] = await routeFromSvm(svm, lane, sent);
      assert.equal(routed.state, "Success", routed.error);
      assert.equal(await evmReceiver.latestData(), ethers.hexlify(Buffer.from("from a program")));
      assert.equal(await evmReceiver.latestSender(), ethers.hexlify(ccipSender.toBytes()));
    });

    it("sendInstruction checks its options as send does", async () => {
      await assert.rejects(svm.sendInstruction({ sender: Keypair.generate() as never, receiver: await evmReceiver.getAddress() }), /sender must be a PublicKey/);
      await assert.rejects(svm.sendInstruction({ sender: ccipSender, receiver: "0x1234" }), /receiver/);
    });
  });
}
