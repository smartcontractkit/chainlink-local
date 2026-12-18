// Test helper: sends instructions in a v0 transaction whose accounts are in a new address lookup table, as a send by
// CPI (or any send with all of the Router's accounts) needs to stay within Solana's 1,232 bytes.

import {
  AddressLookupTableProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type Keypair,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { SvmLocal } from "../../../../scripts/svm/index.ts";

/** Signed by the harness payer (the fee payer) and `signers`. Throws with the logs when the transaction fails. */
export async function sendWithLookupTable(svm: SvmLocal, instructions: TransactionInstruction[], signers: Keypair[] = []): Promise<string> {
  const { connection, payer } = svm;
  const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: await connection.getSlot("finalized") });
  const addresses = [...new Set(instructions.flatMap((ix) => ix.keys.map((key) => key.pubkey.toBase58())))].map((key) => new PublicKey(key));
  await svm.sendAndConfirm(new Transaction().add(create));
  // An extension carries 32 bytes per address, so add them 20 at a time to stay within a transaction.
  for (let i = 0; i < addresses.length; i += 20) {
    const extend = AddressLookupTableProgram.extendLookupTable({ lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses: addresses.slice(i, i + 20) });
    await svm.sendAndConfirm(new Transaction().add(extend));
  }
  // A table is usable from the slot after it is extended, and Surfnet makes a slot per transaction.
  await svm.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 0 })));
  const lookupTable = (await connection.getAddressLookupTable(table)).value!;
  const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: (await connection.getLatestBlockhash()).blockhash, instructions }).compileToV0Message([lookupTable]);
  const transaction = new VersionedTransaction(message);
  transaction.sign([payer, ...signers]);
  const signature = await connection.sendTransaction(transaction);
  await connection.confirmTransaction(signature, "confirmed");
  const confirmed = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  if (confirmed?.meta?.err) throw new Error(`transaction failed: ${JSON.stringify(confirmed.meta.err)}\n${(confirmed.meta.logMessages ?? []).join("\n")}`);
  return signature;
}
