// Test helper for the CCIP 1.6 lanes of a fork: the bundle's 1.6 example receiver has the id of a receiver that already
// exists on devnet and mainnet-beta, with state in an older layout. After `deployProgram` its `initialize` fails ("already
// in use"), so the test rewrites its two PDAs in the bundle receiver's layout. Applications deploy their own program, so
// this is not part of the library.
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import type { ExampleReceiver, SvmLocal } from "../../../scripts/svm/index.ts";

const accountDiscriminator = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);

async function setAccountData(svm: SvmLocal, address: PublicKey, data: Buffer): Promise<void> {
  const response = await fetch(svm.connection.rpcEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_setAccount", params: [address.toBase58(), { data: data.toString("hex") }] }),
  });
  const body = (await response.json()) as { error?: unknown };
  if (body.error) throw new Error(`surfnet_setAccount failed: ${JSON.stringify(body.error)}`);
}

/** Deploys the 1.6 example receiver and gives it a fresh counter and external execution config. Returns the accounts a message passes to it. */
export async function deployReceiver16(svm: SvmLocal, receiver: ExampleReceiver) {
  await svm.deployProgram(receiver.programPath, receiver.programId);
  const [counter] = PublicKey.findProgramAddressSync([Buffer.from("counter")], receiver.programId);
  const [externalExecutionConfig] = PublicKey.findProgramAddressSync([Buffer.from("external_execution_config")], receiver.programId);
  // Counter { value: u64, reject_all: bool, BaseState { owner, proposed_owner, router } }.
  await setAccountData(
    svm,
    counter,
    Buffer.concat([accountDiscriminator("Counter"), Buffer.alloc(9), svm.payer.publicKey.toBuffer(), PublicKey.default.toBuffer(), svm.ccip.router.toBuffer()]),
  );
  await setAccountData(svm, externalExecutionConfig, accountDiscriminator("ExternalExecutionConfig"));
  return { counter, externalExecutionConfig };
}
