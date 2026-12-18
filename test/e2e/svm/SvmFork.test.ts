// Fork mode: a Surfnet that forks live Solana devnet / mainnet-beta, takes over the live CommitteeVerifier with the
// local committee and executes CCIP 2.0 messages through the live programs. Uses the public RPC endpoints (no secrets),
// or SOLANA_DEVNET_RPC_URL / SOLANA_MAINNET_RPC_URL when set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { getAddress, getBytes, keccak256 } from "ethers";
import { readIdl, resolveArtifacts } from "../../../scripts/svm/artifacts.ts";
import { decodeMessage, encodeDestBlob, encodeMessage } from "../../../scripts/svm/codec.ts";
import { convertLegacyIdl } from "../../../scripts/svm/legacyIdl.ts";
import { CCIP_PROGRAMS, CCIP_PROGRAMS_1_6 } from "../../../scripts/svm/programs.ts";
import { exampleReceiver, retryToSvm, startSvmFork, svmExtraArgs, type EvmToSvmMessage, type SvmCluster, type SvmFork } from "../../../scripts/svm/index.ts";
import { PLACEHOLDER_OFFRAMP_2_0 } from "../../../scripts/svm/send20.ts";
import { sendWithLookupTable } from "../../smoke/svm/helpers/lookupTable.ts";
import { deployReceiver16 } from "./forkReceiver16.ts";

const { AnchorProvider, Program, Wallet } = anchor;

/** An EVM chain other than the cluster's default one, and its CCIP-BnM token on the testnets. */
type Lane = { chain: string; selector: bigint; bnm?: string };

const CLUSTERS: { cluster: SvmCluster; chainSelector: bigint; sourceChainSelector: bigint; chains: Lane[] }[] = [
  {
    cluster: "devnet",
    chainSelector: 16423721717087811551n,
    sourceChainSelector: 16015286601757825753n,
    chains: [
      { chain: "Arbitrum Sepolia", selector: 3478487238524512106n, bnm: "0xA8C0c11bf64AF62CDCA6f93D3769B88BdD7cb93D" },
      { chain: "Base Sepolia", selector: 10344971235874465080n, bnm: "0x88A2d74F47a237a62e7A51cdDa67270CE381555e" },
      { chain: "BNB Chain testnet", selector: 13264668187771770619n, bnm: "0xbFA2ACd33ED6EEc0ed3Cc06bF1ac38d22b36B9e9" },
    ],
  },
  {
    cluster: "mainnet-beta",
    chainSelector: 124615329519749607n,
    sourceChainSelector: 5009297550715157269n,
    chains: [
      { chain: "Arbitrum", selector: 4949039107694359620n },
      { chain: "Base", selector: 15971525489660198786n },
      { chain: "BNB Chain", selector: 11344663589394136015n },
    ],
  },
];
/** The CCIP-BnM pool on Base Sepolia, a source pool the live devnet pool accepts. */
const BASE_SEPOLIA_BNM_POOL = "0xcf7371f9bab265ecda53ba89dc7a48c10856a6d3";
/** CCIP-BnM on devnet: a Token-2022 mint (9 decimals) with a live BurnMint pool, and its Sepolia token (18 decimals). */
const DEVNET_BNM = new PublicKey("3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6");
const SEPOLIA_BNM = "0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05";
const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const EVM_RECEIVER = "0x2222222222222222222222222222222222222222";
const LIVE = {
  offRamp: "off43sBHBsmWTU6VbfwKYCNwyJ4rSDhunYvz3QL7bF9",
  router: "Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C",
};

type Version = "2.0" | "1.6";

/**
 * The CCIP versions of a chain's live lanes, read from the raw accounts (independently of `startSvmFork`), so the tests
 * expect whatever the live programs run. To Solana: 2.0 when the 2.0 OffRamp has the chain enabled and the
 * CommitteeVerifier has its config, else 1.6 when the 1.6 OffRamp has it enabled. From Solana: 2.0 when the Router has a
 * 2.0 destination config, else 1.6. `enabled16`: the 1.6 OffRamp has the chain enabled.
 */
async function liveLane(connection: Connection, selector: bigint): Promise<{ to?: Version; from?: Version; enabled16: boolean }> {
  const seed = new anchor.BN(selector.toString()).toArrayLike(Buffer, "le", 8);
  const at = (seeds: Buffer[], program: string) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0];
  const [source, verifier, source16, destination, destination16, fees, fees16] = await connection.getMultipleAccountsInfo([
    at([Buffer.from("source_chain_state"), seed], CCIP_PROGRAMS.ccip_offramp),
    at([Buffer.from("remote_chain"), seed], CCIP_PROGRAMS.committee_verifier),
    at([Buffer.from("source_chain_state"), seed], CCIP_PROGRAMS_1_6.ccip_offramp),
    at([Buffer.from("dest_chain_state_v2"), seed], CCIP_PROGRAMS.ccip_router),
    at([Buffer.from("dest_chain_state"), seed], CCIP_PROGRAMS.ccip_router),
    at([Buffer.from("dest_chain_v2"), seed], CCIP_PROGRAMS.fee_quoter),
    at([Buffer.from("dest_chain"), seed], CCIP_PROGRAMS.fee_quoter),
  ]);
  // `is_enabled` is byte 18 of the 2.0 OffRamp `SourceChain` (discriminator, version, bump, selector) and byte 25 of the
  // 1.6 one (discriminator, version, selector, min_seq_nr); byte 54 of the FeeQuoter `DestChainV2` (discriminator,
  // version, bump, selector, 36-byte state) and byte 53 of its `DestChain` (the same without the bump).
  const enabled16 = source16?.data[25] === 1;
  const to = source && verifier && source.data[18] === 1 ? "2.0" : enabled16 ? "1.6" : undefined;
  const from = destination && fees?.data[54] === 1 ? "2.0" : destination16 && fees16?.data[53] === 1 ? "1.6" : undefined;
  return { to, from, enabled16 };
}

async function timed<T>(step: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const value = await work();
  console.log(`[svm-timing] ${step} ${Math.round(performance.now() - start)}ms`);
  return value;
}

for (const { cluster, chainSelector, sourceChainSelector, chains } of CLUSTERS) {
  describe(`CCIP 2.0 fork of ${cluster}`, () => {
    let svm: SvmFork;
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

      it("sendInstruction builds a send the live Router accepts, signed by its sender", async () => {
        const instruction = await svm.sendInstruction({ sender: wallet.publicKey, receiver: EVM_RECEIVER, data: Buffer.from("signed"), gasLimit: 250_000n });
        const signature = await sendWithLookupTable(svm, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction], [wallet]);
        const [sent] = await svm.sentMessages({ signature });
        assert.equal(sent.ccipVersion, "2.0");
        assert.equal(sent.destChainSelector, sourceChainSelector);
        assert.deepEqual(sent.sender, wallet.publicKey.toBytes());
        assert.equal(Buffer.from(sent.data).toString(), "signed");
      });
    });

    describe("the other EVM chains, each on the version of its live lane", () => {
      const lanes = new Map<bigint, Awaited<ReturnType<typeof liveLane>>>();
      /** The first chain whose lane to Solana runs CCIP 1.6, for the 1.6 OffRamp tests. */
      let lane16: Lane | undefined;
      let receiver16: Awaited<ReturnType<typeof exampleReceiver>>;
      let counter16: PublicKey;
      let accounts16: PublicKey[];
      let offRamp16: InstanceType<typeof Program>;
      let router16: InstanceType<typeof Program>;
      const wallet = Keypair.generate();

      const readCounter16 = async () => (await svm.connection.getAccountInfo(counter16))!.data.readBigUInt64LE(8);
      const base16 = () => ({ sourceChainSelector: lane16!.selector, receiverProgram: receiver16.programId, receiverAccounts: accounts16, receiverWritableBitmap: 0b11n });
      const sourceChainState = (selector: bigint) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (offRamp16.account as any).sourceChain.fetch(
          PublicKey.findProgramAddressSync([Buffer.from("source_chain_state"), new anchor.BN(selector.toString()).toArrayLike(Buffer, "le", 8)], offRamp16.programId)[0],
        );
      const nextSequence = async (selector: bigint) => BigInt((await sourceChainState(selector)).state.minSeqNr.toString());
      /** A 1.6 message from `selector` to the 1.6 receiver, as an OnRamp emits it, with the live next sequence number. */
      const evmMessage16 = async (selector: bigint, tag: string): Promise<EvmToSvmMessage> => ({
        messageId: keccak256(Buffer.from(`fork-test-evm-message-16:${cluster}:${tag}`)),
        sourceChainSelector: selector,
        sequenceNumber: await nextSequence(selector),
        nonce: 0n,
        sender: "0x" + "ab".repeat(20),
        data: Buffer.from(`from an onRamp: ${tag}`),
        receiver: receiver16.programId.toBytes(),
        extraArgs: getBytes(svmExtraArgs({ computeUnits: 300_000, accounts: accounts16, writableBitmap: 0b11n })),
        tokenAmounts: [],
      });

      before(async () => {
        for (const { selector } of chains) lanes.set(selector, await liveLane(svm.connection, selector));
        lane16 = chains.find(({ selector }) => lanes.get(selector)!.to === "1.6");
        receiver16 = await exampleReceiver({ ccipVersion: "1.6" });
        ({ counter: counter16 } = await deployReceiver16(svm, receiver16));
        accounts16 = [PublicKey.findProgramAddressSync([Buffer.from("external_execution_config")], receiver16.programId)[0], counter16, SystemProgram.programId];
        const bundleDir = await resolveArtifacts({ ccipVersion: "1.6" });
        const provider = new AnchorProvider(svm.connection, new Wallet(svm.payer), { commitment: "confirmed" });
        const program = (name: string, id: string) => new Program(convertLegacyIdl(readIdl(bundleDir, name), id) as never, provider);
        offRamp16 = program("ccip_offramp", CCIP_PROGRAMS_1_6.ccip_offramp);
        router16 = program("ccip_router", CCIP_PROGRAMS_1_6.ccip_router);
        await svm.connection.confirmTransaction(await svm.connection.requestAirdrop(wallet.publicKey, 20 * LAMPORTS_PER_SOL), "confirmed");
      });

      it("serves every chain in both directions", () => {
        for (const { chain, selector } of chains) {
          assert.ok(lanes.get(selector)!.to, `${chain} has a lane to Solana`);
          assert.ok(lanes.get(selector)!.from, `${chain} has a lane from Solana`);
        }
      });

      it("delivers a message from each chain on the version of its lane: Success, the receiver counter goes up by one", async () => {
        for (const { chain, selector } of chains) {
          const { to } = lanes.get(selector)!;
          const on16 = to === "1.6";
          const read = on16 ? readCounter16 : readCounter;
          const before = await read();
          const message = on16 ? base16() : base();
          const result = await timed(`deliver ${to} ${chain}`, () => svm.deliver({ ...message, sourceChainSelector: selector, data: `from ${chain}` }));
          assert.equal(result.state, "Success", `${chain}: ${result.error}\n${result.logs.join("\n")}`);
          assert.equal(await read(), before + 1n, chain);
        }
      });

      it("a failing 1.6 delivery succeeds on retry", async (t) => {
        if (!lane16) return t.skip("no lane to Solana runs CCIP 1.6");
        const before = await readCounter16();
        const failed = await svm.deliver({ ...base16(), data: "retry me 1.6", computeUnits: 1_000 });
        assert.equal(failed.state, "Failure");
        assert.equal(await readCounter16(), before);

        const retried = await svm.retry(failed.messageId, { computeUnits: 300_000 });
        assert.equal(retried.state, "Success", `${retried.error}\n${retried.logs.join("\n")}`);
        assert.equal(retried.messageId, failed.messageId);
        assert.equal(await readCounter16(), before + 1n);
        assert.equal((await svm.retry(failed.messageId)).alreadyExecuted, true);
      });

      it("deliverEvmMessage runs a 1.6 message from every chain the live 1.6 OffRamp has enabled, and retryToSvm knows it", async () => {
        for (const { chain, selector } of chains) {
          if (!lanes.get(selector)!.enabled16) continue;
          const message = await evmMessage16(selector, chain);
          const before = await readCounter16();
          const result = await svm.deliverEvmMessage(message);
          assert.equal(result.state, "Success", `${chain}: ${result.error}\n${result.logs.join("\n")}`);
          assert.equal(result.messageId, message.messageId);
          assert.equal(await readCounter16(), before + 1n, chain);

          assert.equal((await retryToSvm(svm, message.messageId)).alreadyExecuted, true);
          assert.equal((await svm.retry(message.messageId)).alreadyExecuted, true);
          assert.equal(await readCounter16(), before + 1n, "nothing ran again");
        }
      });

      it("deliverEvmMessage rejects a message that is not out-of-order, and a chain without a lane", async (t) => {
        if (!lane16) return t.skip("no lane to Solana runs CCIP 1.6");
        const message = { messageId: "0x" + "11".repeat(32), sourceChainSelector: lane16.selector, sequenceNumber: 1n, nonce: 5n, sender: "0x" + "22".repeat(20), data: new Uint8Array(), receiver: new Uint8Array(32), extraArgs: getBytes(svmExtraArgs({ computeUnits: 0, accounts: [], writableBitmap: 0n })), tokenAmounts: [] };
        await assert.rejects(svm.deliverEvmMessage(message), /nonce is 5/);
        await assert.rejects(svm.deliverEvmMessage({ ...message, nonce: 0n, sourceChainSelector: 1n }), new RegExp(`chain selector 1 has no lane to the ${cluster} fork`));
      });

      it("delivers BnM from Base Sepolia through deliverEvmMessage with the live pool", async (t) => {
        const baseSepolia = chains.find(({ chain }) => chain === "Base Sepolia");
        if (!baseSepolia) return t.skip("CCIP-BnM exists on devnet only");
        if (!lanes.get(baseSepolia.selector)!.enabled16) return t.skip("the live 1.6 OffRamp does not have Base Sepolia enabled");
        const tokenReceiver = Keypair.generate().publicKey;
        await svm.createTokenAccount(DEVNET_BNM, tokenReceiver);
        const message: EvmToSvmMessage = {
          ...(await evmMessage16(baseSepolia.selector, "bnm")),
          data: new Uint8Array(),
          receiver: new Uint8Array(32),
          extraArgs: getBytes(svmExtraArgs({ computeUnits: 0, accounts: [], writableBitmap: 0n, tokenReceiver })),
          tokenAmounts: [
            {
              sourcePoolAddress: BASE_SEPOLIA_BNM_POOL,
              destTokenAddress: DEVNET_BNM.toBytes(),
              // abi.encode(uint8 decimals) of the 18-decimal EVM token, and abi.encode(uint32 destGasAmount).
              extraData: Buffer.concat([Buffer.alloc(31), Buffer.from([18])]),
              amount: 10n ** 18n,
              destExecData: Buffer.concat([Buffer.alloc(28), Buffer.from([0, 0, 0, 100])]),
            },
          ],
        };
        const result = await svm.deliverEvmMessage(message);
        assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
        assert.equal(await svm.tokenBalance(DEVNET_BNM, tokenReceiver), 10n ** 9n, "1 BnM, in the Solana mint's 9 decimals");
      });

      for (const { chain, selector } of chains) {
        it(`sends to ${chain} through the live Router, on the version of its lane, with the fee in SOL`, async () => {
          const { from } = lanes.get(selector)!;
          // On 1.6 the Router's destination state gives the next sequence number.
          const state16 =
            from === "1.6"
              ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (router16.account as any).destChain.fetch(
                  PublicKey.findProgramAddressSync([Buffer.from("dest_chain_state"), new anchor.BN(selector.toString()).toArrayLike(Buffer, "le", 8)], router16.programId)[0],
                )
              : undefined;
          const balance = await svm.connection.getBalance(wallet.publicKey);
          const sent = await timed(`send ${from} ${chain}`, () =>
            svm.send({ sender: wallet, destChainSelector: selector, receiver: EVM_RECEIVER, data: Buffer.from(`to ${chain}`), gasLimit: 250_000n }),
          );
          assert.ok((await svm.connection.getBalance(wallet.publicKey)) < balance, "the fee is paid in SOL");
          assert.equal(sent.ccipVersion, from);
          assert.equal(sent.nonce, 0n);
          assert.equal(sent.sourceChainSelector, chainSelector);
          assert.equal(sent.destChainSelector, selector);
          assert.equal(sent.receiver, EVM_RECEIVER);
          assert.equal(sent.gasLimit, 250_000n);
          assert.equal(Buffer.from(sent.data).toString(), `to ${chain}`);
          if (state16) assert.equal(sent.sequenceNumber, BigInt(state16.state.sequenceNumber.toString()) + 1n);
          else assert.equal(decodeMessage(sent.encodedMessage!).destChainSelector, selector);
          assert.ok((await svm.sentMessages()).some((message) => message.messageId === sent.messageId));
        });
      }

      it("sendInstruction follows destChainSelector to each chain's lane", async () => {
        for (const { chain, selector } of chains) {
          const instruction = await svm.sendInstruction({ sender: wallet.publicKey, destChainSelector: selector, receiver: EVM_RECEIVER, data: Buffer.from(`signed ${chain}`) });
          const signature = await sendWithLookupTable(svm, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction], [wallet]);
          const [sent] = await svm.sentMessages({ signature });
          assert.equal(sent.ccipVersion, lanes.get(selector)!.from, chain);
          assert.equal(sent.destChainSelector, selector);
          assert.equal(sent.nonce, 0n);
          assert.equal(Buffer.from(sent.data).toString(), `signed ${chain}`);
        }
      });

      for (const { chain, selector, bnm } of chains) {
        it(bnm ? `sends CCIP-BnM to ${chain}: the live pool burns it` : `has no CCIP-BnM to send to ${chain}`, async (t) => {
          if (!bnm) return t.skip("CCIP-BnM exists on devnet only");
          const amount = 10n ** 9n;
          await svm.mintTokens(DEVNET_BNM, wallet.publicKey, amount);
          const supply = BigInt((await svm.connection.getTokenSupply(DEVNET_BNM)).value.amount);
          const sent = await svm.send({ sender: wallet, destChainSelector: selector, receiver: EVM_RECEIVER, token: { mint: DEVNET_BNM, amount } });
          assert.equal(sent.ccipVersion, lanes.get(selector)!.from);
          assert.equal(await svm.tokenBalance(DEVNET_BNM, wallet.publicKey), 0n);
          assert.equal(BigInt((await svm.connection.getTokenSupply(DEVNET_BNM)).value.amount), supply - amount, "burned");
          assert.equal(sent.token?.mint.toBase58(), DEVNET_BNM.toBase58());
          assert.equal(sent.token?.destToken, getAddress(bnm));
          assert.equal(sent.token?.amount, amount);
          assert.equal(sent.nonce, 0n);
        });
      }

      it("keeps the default chain: deliver and send without a selector still go to it", async () => {
        const before = await readCounter();
        const delivered = await svm.deliver({ ...base(), data: "default chain" });
        assert.equal(delivered.state, "Success", `${delivered.error}\n${delivered.logs.join("\n")}`);
        assert.equal(await readCounter(), before + 1n);
        const sent = await svm.send({ sender: wallet, receiver: EVM_RECEIVER, data: Buffer.from("default chain") });
        assert.equal(sent.ccipVersion, "2.0");
        assert.equal(sent.destChainSelector, sourceChainSelector);
      });

      it("throws for a chain that is not one of the fork's lanes, and lists the supported ones with their versions", async () => {
        await assert.rejects(
          svm.deliver({ ...base(), sourceChainSelector: 1n }),
          new RegExp(`chain selector 1 has no lane to the ${cluster} fork; supported chains: .*\\(${sourceChainSelector}, CCIP 2\\.0\\)`),
        );
        await assert.rejects(svm.send({ sender: wallet, destChainSelector: 1n, receiver: EVM_RECEIVER }), new RegExp(`chain selector 1 has no lane from the ${cluster} fork`));
      });
    });
  });
}
