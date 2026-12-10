// Fork mode: a Surfnet that forks live Solana devnet / mainnet-beta, takes over the live CommitteeVerifier with the
// local committee and executes CCIP 2.0 messages through the live programs. Uses the public RPC endpoints (no secrets),
// or SOLANA_DEVNET_RPC_URL / SOLANA_MAINNET_RPC_URL when set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getAddress, keccak256 } from "ethers";
import { readIdl, resolveArtifacts } from "../../../scripts/svm/artifacts.ts";
import { decodeMessage, encodeDestBlob, encodeMessage } from "../../../scripts/svm/codec.ts";
import { PLACEHOLDER_OFFRAMP_2_0, exampleReceiver, startSvmFork, type SvmCluster, type SvmLocal } from "../../../scripts/svm/index.ts";

const { AnchorProvider, Program, Wallet } = anchor;

const CLUSTERS: { cluster: SvmCluster; chainSelector: bigint; sourceChainSelector: bigint }[] = [
  { cluster: "devnet", chainSelector: 16423721717087811551n, sourceChainSelector: 16015286601757825753n },
  { cluster: "mainnet-beta", chainSelector: 124615329519749607n, sourceChainSelector: 5009297550715157269n },
];
/** CCIP-BnM on devnet: a Token-2022 mint (9 decimals) with a live BurnMint pool, and its Sepolia token (18 decimals). */
const DEVNET_BNM = new PublicKey("3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6");
const SEPOLIA_BNM = "0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05";
const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const EVM_RECEIVER = "0x2222222222222222222222222222222222222222";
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

    describe("send from Solana", () => {
      const wallet = Keypair.generate();
      const supplyOf = async (mint: PublicKey) => BigInt((await svm.connection.getTokenSupply(mint)).value.amount);

      before(async () => {
        // The fee is native SOL taken from the sender, so it is funded first.
        await svm.connection.confirmTransaction(await svm.connection.requestAirdrop(wallet.publicKey, 10 * LAMPORTS_PER_SOL), "confirmed");
      });

      it("sends a data-only message to the cluster's EVM chain through the live Router", async () => {
        const balance = await svm.connection.getBalance(wallet.publicKey);
        const sent = await timed(`send ${cluster}`, () =>
          svm.send({ sender: wallet, receiver: EVM_RECEIVER, data: Buffer.from("hello evm"), gasLimit: 250_000n }),
        );
        assert.ok((await svm.connection.getBalance(wallet.publicKey)) < balance, "the fee is paid in SOL");
        assert.equal(sent.sourceChainSelector, chainSelector);
        assert.equal(sent.destChainSelector, sourceChainSelector);
        assert.equal(sent.receiver, EVM_RECEIVER);
        assert.equal(Buffer.from(sent.data).toString(), "hello evm");
        assert.equal(sent.token, undefined);
        assert.ok(sent.encodedMessage);
        assert.equal(keccak256(sent.encodedMessage), sent.messageId);

        // The OffRamp the message names is the live lane's, not the local placeholder.
        const message = decodeMessage(sent.encodedMessage);
        const offRamp = "0x" + Buffer.from(message.offRampAddress).toString("hex");
        assert.equal(message.offRampAddress.length, 20);
        assert.notEqual(offRamp, PLACEHOLDER_OFFRAMP_2_0);
        assert.notEqual(offRamp, "0x" + "00".repeat(20));

        assert.deepEqual((await svm.sentMessages()).map((m) => m.messageId), [sent.messageId]);
      });

      it("rejects a mint the live lane does not support", async () => {
        const mint = Keypair.generate().publicKey;
        await assert.rejects(
          svm.send({ sender: wallet, receiver: EVM_RECEIVER, token: { mint, amount: 1n } }),
          new RegExp(`${mint.toBase58()} is not supported by the live ${cluster} lane`),
        );
      });

      it("createBurnMintToken, linkToken and deliver({ token }) throw on a fork", async () => {
        await assert.rejects(svm.createBurnMintToken(), /not supported on a fork.*live mint/);
        await assert.rejects(svm.linkToken({ mint: Keypair.generate().publicKey }, { evmToken: SEPOLIA_BNM }), /not supported on a fork.*live mint/);
        await assert.rejects(
          svm.deliver({ token: { evmToken: SEPOLIA_BNM, amount: 1n, receiver: wallet.publicKey } }),
          /not supported on a fork.*routeForkToSvm/,
        );
      });

      // Mainnet-beta has no CCIP-BnM.
      it(cluster === "devnet" ? "mintTokens gives a wallet CCIP-BnM (Token-2022), and send burns it through the live pool" : "has no CCIP-BnM to send", async (t) => {
        if (cluster !== "devnet") return t.skip("CCIP-BnM exists on devnet only");
        const amount = 10n ** 9n; // 1 BnM, 9 decimals
        const account = await svm.mintTokens(DEVNET_BNM, wallet.publicKey, amount);
        assert.equal((await svm.connection.getAccountInfo(account))?.owner.toBase58(), TOKEN_2022.toBase58());
        assert.equal(await svm.tokenBalance(DEVNET_BNM, wallet.publicKey), amount);
        assert.equal((await svm.mintTokens(DEVNET_BNM, wallet.publicKey, amount)).toBase58(), account.toBase58());
        assert.equal(await svm.tokenBalance(DEVNET_BNM, wallet.publicKey), 2n * amount, "adds to the balance");
        const supply = await supplyOf(DEVNET_BNM);

        const sent = await timed("send BnM devnet", () =>
          svm.send({ sender: wallet, receiver: EVM_RECEIVER, token: { mint: DEVNET_BNM, amount } }),
        );
        assert.equal(await svm.tokenBalance(DEVNET_BNM, wallet.publicKey), amount);
        assert.equal(await supplyOf(DEVNET_BNM), supply - amount, "the live pool burned the tokens");
        assert.equal(sent.token?.mint.toBase58(), DEVNET_BNM.toBase58());
        assert.equal(sent.token?.amount, amount);
        assert.equal(sent.token?.destToken, getAddress(SEPOLIA_BNM));
        assert.equal(sent.destChainSelector, sourceChainSelector);
      });

      it("createTokenAccount creates an empty account for any mint and tokenBalance reads it", async (t) => {
        if (cluster !== "devnet") return t.skip("CCIP-BnM exists on devnet only");
        const owner = Keypair.generate().publicKey;
        const account = await svm.createTokenAccount(DEVNET_BNM, owner);
        assert.equal((await svm.connection.getAccountInfo(account))?.owner.toBase58(), TOKEN_2022.toBase58());
        assert.equal(await svm.tokenBalance(DEVNET_BNM, owner), 0n);
      });
    });
  });
}
