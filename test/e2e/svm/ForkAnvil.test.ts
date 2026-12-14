// Fork mode end to end on anvil instead of a Hardhat network: `anvil --fork-url` forks Ethereum Sepolia (CCIP 2.0) and
// Arbitrum Sepolia (CCIP 1.6), the test contracts are deployed from their compiled artifacts with plain ethers, a real
// `ccipSend` goes to a Solana devnet fork with `routeForkToSvm`, and a real `svm.send` comes back through the live EVM
// OffRamp with `routeForkFromSvm(evmForkConnection(provider), sent)`. Nothing here uses the Hardhat runtime. Run with
// `npm run test:svm-fork-evm`; needs anvil (Foundry) on the PATH and ETHEREUM_SEPOLIA_RPC_URL and ARBITRUM_SEPOLIA_RPC_URL
// in the environment or in `.env` (Solana uses SOLANA_DEVNET_RPC_URL when set, else the public endpoint).
import "dotenv/config"; // as hardhat.config.ts does for the Hardhat fork tests
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";
import anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ContractFactory, JsonRpcProvider, ZeroAddress, hexlify, toUtf8Bytes, type BaseContract, type Signer } from "ethers";
import {
  SVM_FORK_LANES,
  evmForkConnection,
  exampleReceiver,
  routeForkFromSvm,
  routeForkToSvm,
  startSvmFork,
  svmExtraArgs,
  type SvmFork,
} from "../../../scripts/svm/index.ts";
import { deployReceiver16 } from "./forkReceiver16.ts";

const { AnchorProvider, Program, Wallet } = anchor;

const PAIRS = [
  { name: "Ethereum Sepolia", rpcVariable: "ETHEREUM_SEPOLIA_RPC_URL", chainId: 11155111, ccipVersion: "2.0" },
  { name: "Arbitrum Sepolia", rpcVariable: "ARBITRUM_SEPOLIA_RPC_URL", chainId: 421614, ccipVersion: "1.6" },
] as const;

/** Hides the RPC URLs in an error: anvil's upstream errors and ethers errors can carry them. */
function redact(error: unknown): Error {
  let text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  for (const variable of [...PAIRS.map((pair) => pair.rpcVariable), "SOLANA_DEVNET_RPC_URL"]) {
    const url = process.env[variable];
    if (url) text = text.split(url).join(`<${variable}>`);
  }
  return new Error(text);
}
const redacting = (fn: () => Promise<void>) => async () => {
  try {
    await fn();
  } catch (error) {
    throw redact(error);
  }
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Starts `anvil --fork-url <url>` on a free port and waits until it answers. Its output is never shown: it names the URL.
 * `--hardfork osaka` (Ethereum Sepolia's): anvil's default, `latest`, can be a hardfork the chains do not run yet, with
 * other gas costs; on anvil 1.10 new storage costs far more under it, and the receivers run out of gas.
 */
async function startAnvil(forkUrl: string): Promise<{ process: ChildProcess; url: string }> {
  const port = await freePort();
  const child = spawn("anvil", ["--fork-url", forkUrl, "--hardfork", "osaka", "--port", String(port), "--silent"], { stdio: "ignore" });
  const exited = new Promise<never>((_, reject) => {
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new Error("anvil is not on the PATH: install Foundry (https://getfoundry.sh) to run this fork test.") : error),
    );
    child.once("exit", (code) => reject(new Error(`anvil exited with code ${code} before it answered (check the RPC URL)`)));
  });
  exited.catch(() => {}); // only awaited while starting
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const ready = fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    }).then((response) => response.ok, () => false);
    if (await Promise.race([ready, exited])) return { process: child, url };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  child.kill();
  throw new Error("anvil did not answer within 60 s");
}

/** The compiled artifact of a contract of `src/test/ccip` (`npx hardhat build`), deployed with plain ethers. */
async function deployTestContract(signer: Signer, name: string, ...args: unknown[]): Promise<BaseContract> {
  const { default: artifact } = await import(`../../../artifacts/src/test/ccip/${name}.sol/${name}.json`, { with: { type: "json" } });
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

for (const pair of PAIRS) {
  describe(`fork mode on anvil, CCIP ${pair.ccipVersion}: ${pair.name} <-> Solana devnet`, () => {
    const lane = SVM_FORK_LANES[pair.chainId];
    let anvil: ChildProcess | undefined;
    let provider: JsonRpcProvider;
    let svm: SvmFork;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let sender: any;
    let receiverProgram: PublicKey;
    let counter: PublicKey;
    let accounts: PublicKey[];
    const readCounter = async () => (await svm.connection.getAccountInfo(counter))!.data.readBigUInt64LE(8);

    before(
      redacting(async () => {
        const forkUrl = process.env[pair.rpcVariable];
        if (!forkUrl) throw new Error(`Set ${pair.rpcVariable} to an archive-capable RPC URL of the chain (id ${pair.chainId}) to run this fork test.`);
        const started = await startAnvil(forkUrl);
        anvil = started.process;
        // cacheTimeout -1: see evmForkConnection; with the default cache, tx.wait() can hang on anvil.
        provider = new JsonRpcProvider(started.url, undefined, { staticNetwork: true, cacheTimeout: -1 });
        assert.equal((await provider.getNetwork()).chainId, BigInt(pair.chainId));

        const [deployer] = await provider.listAccounts();
        sender = await deployTestContract(deployer, "SvmMessageSender", lane.router, ZeroAddress);
        await (await deployer.sendTransaction({ to: await sender.getAddress(), value: 10n ** 18n })).wait();

        svm = await startSvmFork({ cluster: "devnet" });
        const receiver = await exampleReceiver({ ccipVersion: pair.ccipVersion });
        receiverProgram = receiver.programId;
        if (pair.ccipVersion === "1.6") {
          const deployed = await deployReceiver16(svm, receiver);
          counter = deployed.counter;
          accounts = [deployed.externalExecutionConfig, counter, SystemProgram.programId];
          return;
        }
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
      }),
    );

    after(() => {
      svm?.stop();
      provider?.destroy();
      anvil?.kill();
    });

    it(
      "delivers a real ccipSend from anvil through the live programs on both sides",
      redacting(async () => {
        const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts, writableBitmap: 0b11n });
        const receipt = await (
          await sender.send(lane.solanaChainSelector, hexlify(receiverProgram.toBytes()), toUtf8Bytes("hello from anvil"), extraArgs, ZeroAddress)
        ).wait();

        const [result] = await routeForkToSvm(svm, receipt, { provider });
        assert.equal(result.state, "Success", `${result.error}\n${result.logs.join("\n")}`);
        assert.equal(await readCounter(), 1n);
      }),
    );

    it(
      "sends from Solana and delivers through the live EVM OffRamp on anvil",
      redacting(async () => {
        const [deployer] = await provider.listAccounts();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const evmReceiver: any = await deployTestContract(deployer, "SvmMessageReceiver", lane.router);
        const sent = await svm.send({
          sender: svm.payer,
          receiver: await evmReceiver.getAddress(),
          data: Buffer.from("hello anvil"),
          gasLimit: 300_000n,
          ...(pair.ccipVersion === "1.6" ? { destChainSelector: lane.evmChainSelector } : {}),
        });

        const [result] = await routeForkFromSvm(evmForkConnection(provider), sent);
        assert.equal(result.state, "Success", result.error);
        assert.equal(result.messageId, sent.messageId);
        assert.equal(await evmReceiver.latestData(), hexlify(Buffer.from("hello anvil")));
        assert.equal(await evmReceiver.latestSender(), hexlify(svm.payer.publicKey.toBytes()));
      }),
    );
  });
}
