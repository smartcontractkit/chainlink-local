// Fork mode: a Surfnet that forks live Solana devnet / mainnet-beta, takes over the live CommitteeVerifier with the
// local committee and executes CCIP 2.0 messages through the live programs. Uses the public RPC endpoints (no secrets),
// or SOLANA_DEVNET_RPC_URL / SOLANA_MAINNET_RPC_URL when set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { keccak256 } from "ethers";
import { readIdl, resolveArtifacts } from "../../../scripts/svm/artifacts.ts";
import { encodeDestBlob, encodeMessage } from "../../../scripts/svm/codec.ts";
import { exampleReceiver, startSvmFork, type SvmCluster, type SvmLocal } from "../../../scripts/svm/index.ts";

const { AnchorProvider, Program, Wallet } = anchor;

const CLUSTERS: { cluster: SvmCluster; chainSelector: bigint; sourceChainSelector: bigint }[] = [
  { cluster: "devnet", chainSelector: 16423721717087811551n, sourceChainSelector: 16015286601757825753n },
  { cluster: "mainnet-beta", chainSelector: 124615329519749607n, sourceChainSelector: 5009297550715157269n },
];
const LIVE = {
  offRamp: "off43sBHBsmWTU6VbfwKYCNwyJ4rSDhunYvz3QL7bF9",
  router: "Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C",
};

async function timed<T>(step: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const value = await work();
  console.log(`[svm-timing] ${step} ${Math.round(performance.now() - start)}ms`);
  return value;
}

for (const { cluster, chainSelector, sourceChainSelector } of CLUSTERS) {
  describe(`CCIP 2.0 fork of ${cluster}`, () => {
    let svm: SvmLocal;
    let receiver: Awaited<ReturnType<typeof exampleReceiver>>;
    let counter: PublicKey;
    let accounts: PublicKey[];

    const readCounter = async () => (await svm.connection.getAccountInfo(counter))!.data.readBigUInt64LE(8);
    const base = () => ({ receiverProgram: receiver.programId, receiverAccounts: accounts, receiverWritableBitmap: 0b11n });

    before(async () => {
      receiver = await exampleReceiver({ ccipVersion: "2.0" });
      try {
        svm = await timed(`fork-boot-and-takeover ${cluster}`, () => startSvmFork({ cluster }));
      } catch (error) {
        throw new Error(`cannot fork ${cluster}: the Solana RPC endpoint is unreachable or refused the requests (${(error as Error).message})`);
      }
      await svm.deployProgram(receiver.programPath, receiver.programId);
      counter = PublicKey.findProgramAddressSync([Buffer.from("counter")], receiver.programId)[0];
      const config = PublicKey.findProgramAddressSync([Buffer.from("external_execution_config")], receiver.programId)[0];
      accounts = [config, counter, SystemProgram.programId];
      const program = new Program(receiver.idl as never, new AnchorProvider(svm.connection, new Wallet(svm.payer), { commitment: "confirmed" }));
      const init = await program.methods
        .initialize(svm.ccip.router)
        .accounts({ counter, externalExecutionConfig: config, authority: svm.payer.publicKey, systemProgram: SystemProgram.programId })
        .instruction();
      await svm.sendAndConfirm(new Transaction().add(init));
    });

    after(() => svm?.stop());

    it("runs the live CCIP 2.0 programs with the cluster's chain selector", () => {
      assert.equal(svm.ccipVersion, "2.0");
      assert.equal(svm.ccip.offRamp.toBase58(), LIVE.offRamp);
      assert.equal(svm.ccip.router.toBase58(), LIVE.router);
      assert.equal(svm.ccip.chainSelector, chainSelector);
    });

    it("deploys the example receiver, which the cluster does not have", async () => {
      const info = await svm.connection.getAccountInfo(receiver.programId);
      assert.equal(info?.executable, true);
    });

    it("delivers a message: Success, the receiver counter goes up by one", async () => {
      const before = await readCounter();
      const result = await timed(`deliver ${cluster}`, () => svm.deliver({ ...base(), data: "hello fork" }));
      assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
      assert.equal(await readCounter(), before + 1n);
    });

    it("a failing delivery succeeds on retry", async () => {
      const before = await readCounter();
      const failed = await svm.deliver({ ...base(), data: "retry me", computeUnits: 5_000 });
      assert.equal(failed.state, "Failure");
      assert.match(failed.error ?? "", /compute budget exceeded/);
      assert.equal(await readCounter(), before);

      const retried = await svm.retry(failed.messageId, { computeUnits: 300_000 });
      assert.equal(retried.state, "Success", `${retried.error}\n${retried.logs.join("\n")}`);
      assert.equal(retried.messageId, failed.messageId);
      assert.equal(await readCounter(), before + 1n);
    });

    it("deliverEncoded executes an encoded message and records it for retry", async () => {
      // The onRamp the live OffRamp holds for the cluster's EVM chain: a message from any other onRamp fails.
      const bundleDir = await resolveArtifacts();
      const offRamp = new Program(readIdl(bundleDir, "ccip_offramp") as never, new AnchorProvider(svm.connection, new Wallet(svm.payer), { commitment: "confirmed" }));
      const sourceChain = PublicKey.findProgramAddressSync(
        [Buffer.from("source_chain_state"), new anchor.BN(sourceChainSelector.toString()).toArrayLike(Buffer, "le", 8)],
        svm.ccip.offRamp,
      )[0];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const [entry] = ((await (offRamp.account as any).sourceChain.fetch(sourceChain)).config.onRamps) as { bytes: number[]; len: number }[];
      const encodedMessage = encodeMessage({
        sourceChainSelector,
        destChainSelector: chainSelector,
        messageNumber: 9_000_001n,
        executionGasLimit: 200_000,
        ccipReceiveGasLimit: 200_000,
        onRampAddress: Buffer.from(entry.bytes.slice(0, entry.len)),
        offRampAddress: svm.ccip.offRamp.toBuffer(),
        sender: Buffer.alloc(20, 7),
        receiver: receiver.programId.toBuffer(),
        destBlob: encodeDestBlob({ accounts, accountIsWritableBitmap: 0b11n, useAta: 0 }),
        data: Buffer.from("encoded"),
      });

      const before = await readCounter();
      const result = await svm.deliverEncoded(encodedMessage);
      assert.equal(result.messageId, keccak256(encodedMessage));
      assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
      assert.equal(await readCounter(), before + 1n);

      const again = await svm.retry(result.messageId);
      assert.equal(again.alreadyExecuted, true);
    });
  });
}
