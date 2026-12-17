// Your own Anchor program on the CCIP Solana programs (CCIP 2.0 and 1.6): it receives messages through `ccip_receive`
// (from `svm.deliver` and from a Solidity `ccipSend`), and sends to a Solidity contract by CPI through the Router with
// the instruction `svm.sendInstruction` builds for its PDA. The program is `fixtures/ccip-hello`.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { network } from "hardhat";
import { routeFromSvm, routeToSvm, startSvmLocal, svmExtraArgs, type CcipVersion, type SvmLocal } from "../../../scripts/svm/index.ts";
import { sendWithLookupTable } from "./helpers/lookupTable.ts";

const FIXTURE = new URL("./fixtures/ccip-hello/", import.meta.url);
const idl = JSON.parse(fs.readFileSync(new URL("ccip_hello.json", FIXTURE), "utf8"));
const programPath = new URL("ccip_hello.so", FIXTURE).pathname;
const programId = new PublicKey(idl.address);
const [state] = PublicKey.findProgramAddressSync([Buffer.from("state")], programId);
const [ccipSender] = PublicKey.findProgramAddressSync([Buffer.from("ccip_sender")], programId);
const FAKE_OFFRAMP = new URL("./fixtures/fake-offramp/", import.meta.url);
const fakeOffRampIdl = JSON.parse(fs.readFileSync(new URL("fake_offramp.json", FAKE_OFFRAMP), "utf8"));
const fakeOffRampPath = new URL("fake_offramp.so", FAKE_OFFRAMP).pathname;
const fakeOffRampId = new PublicKey(fakeOffRampIdl.address);
const BPF_LOADER_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_LOADER_UPGRADEABLE);
const SOLANA_SELECTOR = 16423721717087811551n;
/** The EVM chain the local lanes deliver from, as the Router's `allowed_offramp` seed: u64 little-endian. */
const EVM_SELECTOR = 16015286601757825753n;
const selectorSeed = (selector: bigint) => {
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(selector);
  return seed;
};
const EVM_SENDER = Buffer.from("1111111111111111111111111111111111111111", "hex");
const VERSIONS: CcipVersion[] = ["2.0", "1.6"];
const LANE_VERSION = { "2.0": 0, "1.6": 1 } as const;
const ONE_SOL = 1_000_000_000;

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
      // Only the upgrade authority (deployProgram makes it the payer) may initialize: a stranger cannot take it over.
      const stranger = Keypair.generate();
      await svm.connection.confirmTransaction(await svm.connection.requestAirdrop(stranger.publicKey, ONE_SOL), "confirmed");
      const takeover = await program.methods.initialize(svm.ccip.router).accounts({ owner: stranger.publicKey, programData }).instruction();
      await assert.rejects(svm.sendAndConfirm(new Transaction().add(takeover), [stranger]), /Error Code: Unauthorized/);
      await svm.sendAndConfirm(new Transaction().add(await program.methods.initialize(svm.ccip.router).accounts({ owner: owner(), programData }).instruction()));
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
      // Only the authority is wrong: the source chain is one the Router allows the OffRamp for, so allowed_offramp is
      // the real PDA, and the failure must be the authority's seeds check.
      const [allowedOfframp] = PublicKey.findProgramAddressSync(
        [Buffer.from("allowed_offramp"), selectorSeed(EVM_SELECTOR), svm.ccip.offRamp.toBuffer()],
        svm.ccip.router,
      );
      assert.ok((await svm.connection.getAccountInfo(allowedOfframp))?.owner.equals(svm.ccip.router), "the Router allows the OffRamp");
      const receivedBefore = (await helloState()).received.toString();
      const ix = await program.methods
        .ccipReceive({ messageId: Array(32).fill(0), sourceChainSelector: new anchor.BN(EVM_SELECTOR.toString()), sender: EVM_SENDER, data: Buffer.from("spoof"), tokenAmounts: [] })
        .accountsPartial({ authority: owner(), offrampProgram: svm.ccip.offRamp, allowedOfframp, state })
        .instruction();
      await assert.rejects(svm.sendAndConfirm(new Transaction().add(ix)), (error: Error) => {
        assert.match(error.message + JSON.stringify((error as { logs?: string[] }).logs ?? []), /caused by account: authority\. Error Code: ConstraintSeeds/);
        return true;
      });
      assert.equal((await helloState()).received.toString(), receivedBefore, "nothing was received");
    });

    it("rejects a ccip_receive from an OffRamp the Router does not allow", async () => {
      // fake_offramp signs its own ["external_execution_config", program] PDA, as any program can, so the authority
      // check passes; the Router has no allowed_offramp PDA for it, so the program's allowed_offramp check refuses.
      await svm.deployProgram(fakeOffRampPath, fakeOffRampId);
      const fakeOffRamp = new anchor.Program(fakeOffRampIdl, new anchor.AnchorProvider(svm.connection, new anchor.Wallet(svm.payer), { commitment: "confirmed" }));
      const [fakeAuthority] = PublicKey.findProgramAddressSync([Buffer.from("external_execution_config"), programId.toBuffer()], fakeOffRampId);
      const [allowedOfframp] = PublicKey.findProgramAddressSync([Buffer.from("allowed_offramp"), selectorSeed(EVM_SELECTOR), fakeOffRampId.toBuffer()], svm.ccip.router);
      const receivedBefore = (await helloState()).received.toString();
      const data = program.coder.instruction.encode("ccipReceive", {
        message: { messageId: Array(32).fill(0), sourceChainSelector: new anchor.BN(EVM_SELECTOR.toString()), sender: EVM_SENDER, data: Buffer.from("fake"), tokenAmounts: [] },
      });
      const ix = await fakeOffRamp.methods
        .callReceiver(data)
        .accountsPartial({ authority: fakeAuthority, thisProgram: fakeOffRampId, receiverProgram: programId })
        .remainingAccounts([
          { pubkey: allowedOfframp, isSigner: false, isWritable: false },
          { pubkey: state, isSigner: false, isWritable: true },
        ])
        .instruction();
      await assert.rejects(svm.sendAndConfirm(new Transaction().add(ix)), (error: Error) => {
        assert.match(error.message + JSON.stringify((error as { logs?: string[] }).logs ?? []), /caused by account: allowed_offramp\. Error Code: InvalidCaller/);
        return true;
      });
      assert.equal((await helloState()).received.toString(), receivedBefore, "nothing was received");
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
      assert.equal(await svm.connection.getBalance(ccipSender), 0, "the program returned the unspent fee to the owner");

      const [routed] = await routeFromSvm(svm, lane, sent);
      assert.equal(routed.state, "Success", routed.error);
      assert.equal(await evmReceiver.latestData(), ethers.hexlify(Buffer.from("from a program")));
      assert.equal(await evmReceiver.latestSender(), ethers.hexlify(ccipSender.toBytes()));
    });

    it("sendInstruction checks its options as send does", async () => {
      await assert.rejects(svm.sendInstruction({ sender: Keypair.generate() as never, receiver: await evmReceiver.getAddress() }), /sender must be a PublicKey/);
      await assert.rejects(svm.sendInstruction({ sender: ccipSender, receiver: "0x1234" }), /^Error: sendInstruction: receiver/);
      await assert.rejects(svm.sendInstruction({ sender: ccipSender, receiver: await evmReceiver.getAddress(), gasLimit: -1n }), /^Error: sendInstruction: gasLimit/);
    });
  });
}
