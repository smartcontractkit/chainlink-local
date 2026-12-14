// One test per way an EVM->Solana message fails on Solana (see "When a message fails" in scripts/svm/README.md).
// Rows covered elsewhere, not repeated here: too few compute units (ReceiverOnly), the receiver's token account is
// missing on 1.6 (TokenToSolana, TokenFromSolidity) and the 1.6 OffRamp running out of heap above 14 receiver
// accounts (ReceiverOnly).

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { exampleReceiver, startSvmLocal, type CcipVersion, type SvmLocal } from "../../../scripts/svm/index.ts";
import { exampleCcipReceiver, type ExampleCcipReceiver } from "./helpers/exampleCcipReceiver.ts";

const { AnchorProvider, Program, Wallet } = anchor;

for (const ccipVersion of ["2.0", "1.6"] as CcipVersion[]) {
  describe(`CCIP ${ccipVersion}: failure table (EVM to Solana)`, () => {
    let svm: SvmLocal;
    let allowlist: ExampleCcipReceiver;
    const approved = Buffer.alloc(20, 2);
    const unapproved = Buffer.alloc(20, 3);

    before(async () => {
      svm = await startSvmLocal({ ccipVersion });
      allowlist = await exampleCcipReceiver(svm);
      await allowlist.deploy();
      await allowlist.initialize();
      await allowlist.approveSender(approved);
    });
    after(() => svm?.stop());

    const toAllowlist = (sender: Buffer, approvedSender: PublicKey) =>
      svm.deliver({ receiverProgram: allowlist.programId, receiverAccounts: [approvedSender, allowlist.state], sender, data: "x" });

    it("1. the receiver program is not deployed", async () => {
      const ghost = PublicKey.unique();
      const result = await svm.deliver({ receiverProgram: ghost, receiverAccounts: [], data: "x" });
      assert.equal(result.state, "Failure");
      assert.match(result.error ?? "", new RegExp(`^the receiver program ${ghost.toBase58()} is not deployed or not executable \\(.*UnsupportedProgramId.*\\); deploy it with svm\\.deployProgram, then retry$`));
    });

    it("1b. the receiver address is a wallet, not a program", async () => {
      const result = await svm.deliver({ receiverProgram: svm.payer.publicKey, receiverAccounts: [], data: "x" });
      assert.equal(result.state, "Failure");
      assert.match(result.error ?? "", /not deployed or not executable/);
    });

    describe("test_ccip_receiver", () => {
      let receiverId: PublicKey;
      let counter: PublicKey;
      let config: PublicKey;
      let accounts: PublicKey[];
      let program: anchor.Program;

      before(async () => {
        const example = await exampleReceiver({ ccipVersion });
        receiverId = example.programId;
        await svm.deployProgram(example.programPath, receiverId);
        counter = PublicKey.findProgramAddressSync([Buffer.from("counter")], receiverId)[0];
        config = PublicKey.findProgramAddressSync([Buffer.from("external_execution_config")], receiverId)[0];
        accounts = [config, counter, SystemProgram.programId];
        program = new Program(example.idl as never, new AnchorProvider(svm.connection, new Wallet(svm.payer), { commitment: "confirmed" }));
      });

      const deliver = (receiverAccounts: PublicKey[]) =>
        svm.deliver({ receiverProgram: receiverId, receiverAccounts, receiverWritableBitmap: 0b11n, data: "x" });

      it("3. the receiver is not initialised", async () => {
        const result = await deliver(accounts);
        assert.equal(result.state, "Failure");
        assert.match(result.error ?? "", /AccountNotInitialized.*The account external_execution_config has not been created: initialise the receiver/);
      });

      it("2. an account the receiver expects is missing from the message", async () => {
        await svm.sendAndConfirm(
          new Transaction().add(
            await program.methods
              .initialize(svm.ccip.router)
              .accounts({ counter, externalExecutionConfig: config, authority: svm.payer.publicKey, systemProgram: SystemProgram.programId })
              .instruction(),
          ),
        );
        const result = await deliver(accounts.slice(0, 2));
        assert.equal(result.state, "Failure");
        assert.match(result.error ?? "", new RegExp(`AccountNotEnoughKeys.*${receiverId.toBase58()} expects an account \\(system_program\\) that is not in the message's accounts`));
      });

      it("5. the receiver rejects the message", async () => {
        await svm.sendAndConfirm(
          new Transaction().add(
            await program.methods.setRejectAll(true).accounts({ counter, authority: svm.payer.publicKey }).instruction(),
          ),
        );
        const result = await deliver(accounts);
        assert.equal(result.state, "Failure");
        assert.match(result.error ?? "", /AnchorError.*Error Code: RejectAll\. Error Number: 6000/);
      });
    });

    it("4. the sender is not on the allowlist: its approved-sender account does not exist", async () => {
      const result = await toAllowlist(unapproved, allowlist.approvedSender(unapproved));
      assert.equal(result.state, "Failure");
      assert.match(result.error ?? "", /AccountNotInitialized.*The account approved_sender has not been created: .*approve the sender/);
    });

    it("4b. the sender is not approved and the message carries another sender's approval", async () => {
      const result = await toAllowlist(unapproved, allowlist.approvedSender(approved));
      assert.equal(result.state, "Failure");
      assert.match(result.error ?? "", /ConstraintSeeds.*The account approved_sender is not the address .* derives for this message/);
    });

    it("an approved sender is delivered (control)", async () => {
      const result = await toAllowlist(approved, allowlist.approvedSender(approved));
      assert.equal(result.state, "Success", result.error);
    });
  });
}
