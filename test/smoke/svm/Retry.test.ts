// Retrying a message that failed on Solana (CCIP 2.0 and 1.6): the same message runs again, once its cause is fixed.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { network } from "hardhat";
import {
  exampleReceiver,
  retryToSvm,
  routeAll,
  routeToSvm,
  startSvmLocal,
  svmExtraArgs,
  type CcipVersion,
  type SvmLocal,
} from "../../../scripts/svm/index.ts";
import { exampleCcipReceiver } from "./helpers/exampleCcipReceiver.ts";

const { AnchorProvider, Program, Wallet } = anchor;
const SOLANA_SELECTOR = 16423721717087811551n;
const FEE = 10n ** 16n;
const VERSIONS: CcipVersion[] = ["2.0", "1.6"];
// `CCIPLocalRouter.SvmLaneVersion` by CCIP version.
const LANE_VERSION = { "2.0": 0, "1.6": 1 } as const;

for (const ccipVersion of VERSIONS) {
  const receiver = await exampleReceiver({ ccipVersion });

  describe(`CCIP ${ccipVersion}: retry a failed message`, () => {
    const receiverId = receiver.programId;
    const counter = PublicKey.findProgramAddressSync([Buffer.from("counter")], receiverId)[0];
    const externalExecutionConfig = PublicKey.findProgramAddressSync([Buffer.from("external_execution_config")], receiverId)[0];
    const accounts = [externalExecutionConfig, counter, SystemProgram.programId];
    const base = { receiverProgram: receiverId, receiverAccounts: accounts, receiverWritableBitmap: 0b11n, data: "retry" };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let ethers: any, router: any, lane: any, sender: any, svm: SvmLocal;

    const programFor = (target: SvmLocal) =>
      new Program(receiver.idl as never, new AnchorProvider(target.connection, new Wallet(target.payer), { commitment: "confirmed" }));
    const initialize = async (target: SvmLocal) => {
      const ix = await programFor(target).methods
        .initialize(target.ccip.router)
        .accounts({ counter, externalExecutionConfig, authority: target.payer.publicKey, systemProgram: SystemProgram.programId })
        .instruction();
      await target.sendAndConfirm(new Transaction().add(ix));
    };
    const setRejectAll = async (value: boolean) => {
      const ix = await programFor(svm).methods.setRejectAll(value).accounts({ counter, authority: svm.payer.publicKey }).instruction();
      await svm.sendAndConfirm(new Transaction().add(ix));
    };
    const readCounter = async () => (await svm.connection.getAccountInfo(counter))!.data.readBigUInt64LE(8);
    /** Sends to the receiver from the Solidity sender and returns the receipt. */
    const sendFromEvm = async (computeUnits: number) => {
      const extraArgs = svmExtraArgs({ computeUnits, accounts, writableBitmap: 0b11n });
      const tx = await sender.send(SOLANA_SELECTOR, receiverId.toBytes(), ethers.toUtf8Bytes("hello"), extraArgs, ethers.ZeroAddress);
      return tx.wait();
    };

    before(async () => {
      ({ ethers } = await network.connect());
      const simulator = await ethers.deployContract("CCIPLocalSimulator");
      const [, sourceRouter, , , linkToken] = await simulator.configuration();
      router = await ethers.getContractAt("CCIPLocalRouter", sourceRouter);
      lane = await ethers.deployContract("CCIPLocalSvmLane", [router]);
      await router.setSvmLane(lane);
      await router.setSvmLaneVersion(LANE_VERSION[ccipVersion]);
      await router.setFee(FEE);
      sender = await ethers.deployContract("SvmMessageSender", [sourceRouter, linkToken]);
      const [funder] = await ethers.getSigners();
      await funder.sendTransaction({ to: sender, value: ethers.parseEther("1") });

      svm = await startSvmLocal({ ccipVersion });
      await svm.deployProgram(receiver.programPath, receiverId);
      await initialize(svm);
    });

    after(() => svm?.stop());

    it("runs the same message again with more compute units: same id, the receiver runs once", async () => {
      const before = await readCounter();
      const failed = await svm.deliver({ ...base, computeUnits: 1_000 });
      assert.equal(failed.state, "Failure");
      assert.match(failed.error ?? "", /compute budget exceeded/);
      assert.equal(await readCounter(), before);

      const retried = await svm.retry(failed.messageId, { computeUnits: 200_000 });
      assert.equal(retried.state, "Success", retried.error);
      assert.equal(retried.messageId, failed.messageId);
      assert.equal(retried.alreadyExecuted, undefined);
      assert.equal(await readCounter(), before + 1n);
    });

    it("succeeds after the receiver stops rejecting", async () => {
      const before = await readCounter();
      await setRejectAll(true);
      const failed = await svm.deliver(base);
      assert.equal(failed.state, "Failure");
      await setRejectAll(false);

      const retried = await svm.retry(failed.messageId);
      assert.equal(retried.state, "Success", retried.error);
      assert.equal(retried.messageId, failed.messageId);
      assert.equal(await readCounter(), before + 1n);
    });

    it("keeps failing while the cause remains, and the next retry still works", async () => {
      await setRejectAll(true);
      const failed = await svm.deliver(base);
      const again = await svm.retry(failed.messageId);
      assert.equal(again.state, "Failure");
      await setRejectAll(false);
      assert.equal((await svm.retry(failed.messageId)).state, "Success");
    });

    it("does not execute a message that already succeeded", async () => {
      const first = await svm.deliver(base);
      assert.equal(first.state, "Success", first.error);
      const before = await readCounter();

      const retried = await svm.retry(first.messageId);
      assert.equal(retried.state, "Success");
      assert.equal(retried.alreadyExecuted, true);
      assert.equal(retried.messageId, first.messageId);
      assert.equal(await readCounter(), before, "the receiver must not run twice");
    });

    // startSvmLocal deploys test_ccip_receiver, so on a fresh chain it is deployed but not initialised. Deploying it
    // again upgrades it in place, as a developer fixing a receiver would.
    it("works after the receiver is redeployed and initialised", async () => {
      const fresh = await startSvmLocal({ ccipVersion });
      try {
        const failed = await fresh.deliver(base);
        assert.equal(failed.state, "Failure");
        assert.match(failed.error ?? "", /AccountNotInitialized/);

        await fresh.deployProgram(receiver.programPath, receiverId);
        await initialize(fresh);
        const retried = await fresh.retry(failed.messageId);
        assert.equal(retried.state, "Success", retried.error);
        assert.equal(retried.messageId, failed.messageId);
        const account = await fresh.connection.getAccountInfo(counter);
        assert.equal(account!.data.readBigUInt64LE(8), 1n);
      } finally {
        fresh.stop();
      }
    });

    it("works after the receiver program is deployed, initialised and the sender approved", async () => {
      // example_ccip_receiver is not deployed at startup, unlike test_ccip_receiver, and keeps a sender allowlist.
      const allowlist = await exampleCcipReceiver(svm);
      const evmSender = Buffer.alloc(20, 7);
      const failed = await svm.deliver({
        receiverProgram: allowlist.programId,
        receiverAccounts: [allowlist.approvedSender(evmSender), allowlist.state],
        sender: evmSender,
        data: "sent before the receiver existed",
      });
      assert.equal(failed.state, "Failure");
      assert.match(failed.error ?? "", new RegExp(`${allowlist.programId.toBase58()} is not deployed`));

      await allowlist.deploy();
      await allowlist.initialize();
      await allowlist.approveSender(evmSender);
      const retried = await svm.retry(failed.messageId);
      assert.equal(retried.state, "Success", retried.error);
      assert.equal(retried.messageId, failed.messageId);
    });

    it("a fresh deliver after a retry still works", async () => {
      await setRejectAll(true);
      const failed = await svm.deliver(base);
      await setRejectAll(false);
      assert.equal((await svm.retry(failed.messageId)).state, "Success");

      const before = await readCounter();
      const next = await svm.deliver(base);
      assert.equal(next.state, "Success", next.error);
      assert.notEqual(next.messageId, failed.messageId);
      assert.equal(await readCounter(), before + 1n);
    });

    it("throws for an unknown message id and for more than 1,400,000 compute units", async () => {
      await assert.rejects(svm.retry("0x" + "ab".repeat(32)), /was not delivered by this SvmLocal/);
      const failed = await svm.deliver({ ...base, computeUnits: 1_000 });
      await assert.rejects(svm.retry(failed.messageId, { computeUnits: 1_400_001 }), /1,400,000/);
      await assert.rejects(svm.retry(failed.messageId, { computeUnits: -1 }), /computeUnits/);
      assert.equal((await svm.retry(failed.messageId, { computeUnits: 1_400_000 })).state, "Success");
    });

    it("retryToSvm retries by the EVM message id, and routeAll never redelivers or retries the failure", async () => {
      await setRejectAll(true);
      const receipt = await sendFromEvm(200_000);
      const [failed] = await routeToSvm(svm, receipt);
      assert.equal(failed.state, "Failure");
      await setRejectAll(false);

      const before = await readCounter();
      const { deliveries, complete } = await routeAll(svm, { lane, fromBlock: 0 });
      assert.equal(complete, true);
      assert.deepEqual(deliveries, [], "routeAll must leave a failed message alone");
      assert.equal(await readCounter(), before);

      const retried = await retryToSvm(svm, failed.evmMessageId);
      assert.equal(retried.state, "Success", retried.error);
      assert.equal(retried.evmMessageId, failed.evmMessageId);
      assert.equal(retried.messageId, failed.messageId);
      assert.equal(await readCounter(), before + 1n);

      const again = await retryToSvm(svm, failed.evmMessageId);
      assert.equal(again.alreadyExecuted, true);
      assert.equal(await readCounter(), before + 1n);
      await assert.rejects(retryToSvm(svm, "0x" + "cd".repeat(32)), /was not delivered to this SvmLocal/);
    });
  });
}
