// Test helper for the `example_ccip_receiver` program shipped in each CCIP bundle: deploy it, initialise it and
// approve a sender, with raw instructions so the same code serves the Anchor 0.29 (1.6) and 1.x (2.0) builds.

import { createHash } from "node:crypto";
import path from "node:path";
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { resolveArtifacts } from "../../../../scripts/svm/artifacts.ts";
import { EVM_CHAIN_SELECTOR, pda, programDataAddress } from "../../../../scripts/svm/constants.ts";
import type { SvmLocal } from "../../../../scripts/svm/index.ts";

// Not in `programIds`: the receiver is not part of the lane, only a bundle example.
const PROGRAM_IDS = {
  "2.0": "22441JJX6T5G5TiPGjfkFPEuUqdtfbMD77zSuzf8x5Di",
  "1.6": "48LGpn6tPn5SjTtK2wL9uUx48JUWZdZBv11sboy2orCc",
};

const discriminator = (instruction: string) =>
  createHash("sha256").update(`global:${instruction}`).digest().subarray(0, 8);
const u64 = (value: bigint) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
};

export interface ExampleCcipReceiver {
  programId: PublicKey;
  /** The receiver's `state` PDA: the account every message must carry. */
  state: PublicKey;
  /** The PDA `approve_sender` creates for a sender on a source chain (default: the local EVM chain). */
  approvedSender(sender: Uint8Array, sourceChainSelector?: bigint): PublicKey;
  /** Deploys the program at its own id. */
  deploy(): Promise<void>;
  /** Creates the `state` account, with `svm`'s router. */
  initialize(): Promise<void>;
  /** Adds `sender` to the allowlist. */
  approveSender(sender: Uint8Array, sourceChainSelector?: bigint): Promise<void>;
}

export async function exampleCcipReceiver(svm: SvmLocal): Promise<ExampleCcipReceiver> {
  const bundleDir = await resolveArtifacts({ ccipVersion: svm.ccipVersion });
  const programId = new PublicKey(PROGRAM_IDS[svm.ccipVersion]);
  const state = pda([Buffer.from("state")], programId);
  const tokenAdmin = pda([Buffer.from("receiver_token_admin")], programId);
  const payer = svm.payer.publicKey;
  const approvedSender = (sender: Uint8Array, sourceChainSelector = EVM_CHAIN_SELECTOR) =>
    pda([Buffer.from("approved_ccip_sender"), u64(sourceChainSelector), Buffer.from([sender.length]), Buffer.from(sender)], programId);
  const account = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });

  return {
    programId,
    state,
    approvedSender,
    deploy: () => svm.deployProgram(path.join(bundleDir, "target", "deploy", "example_ccip_receiver.so"), programId),
    async initialize() {
      const instruction = new TransactionInstruction({
        programId,
        data: Buffer.concat([discriminator("initialize"), svm.ccip.router.toBuffer()]),
        keys: [
          account(state, false, true),
          account(tokenAdmin, false, true),
          account(payer, true, true),
          account(SystemProgram.programId, false, false),
          // The 2.0 build checks the upgrade authority through the program data account.
          ...(svm.ccipVersion === "2.0" ? [account(programId, false, false), account(programDataAddress(programId), false, false)] : []),
        ],
      });
      await svm.sendAndConfirm(new Transaction().add(instruction));
    },
    async approveSender(sender, sourceChainSelector = EVM_CHAIN_SELECTOR) {
      const bytes = Buffer.from(sender);
      const length = Buffer.alloc(4);
      length.writeUInt32LE(bytes.length);
      const instruction = new TransactionInstruction({
        programId,
        data: Buffer.concat([discriminator("approve_sender"), u64(sourceChainSelector), length, bytes]),
        keys: [
          account(state, false, false),
          account(approvedSender(sender, sourceChainSelector), false, true),
          account(payer, true, true),
          account(SystemProgram.programId, false, false),
        ],
      });
      await svm.sendAndConfirm(new Transaction().add(instruction));
    },
  };
}
