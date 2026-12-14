// Tokens on a fork of a live cluster: only the cluster's own mints, with their live pools and registry entries.
//
// Nothing about a token is created or changed here (`deployPool` and the local registry/lookup-table writes would
// overwrite live state). The one cheatcode is `mintTokens`: the cluster has no faucet to give a test wallet a balance,
// and only the pool's PDA can mint, so the wallet's token account is written directly.

import { PublicKey } from "@solana/web3.js";
import { pda, selectorSeed } from "./constants.ts";
import type { SvmRuntime } from "./runtime.ts";
import { createTokenAccount, mintTokens, tokenBalance, type DeliverToken, type ResolvedToken, type TokenOps } from "./tokens.ts";
import type { AnchorProgram } from "./trust.ts";

/** Index of the pool program in a token's pool lookup table (the layout the Router and OffRamp expect). */
const POOL_PROGRAM_INDEX = 2;
const LIVE_MINT_HINT = "use a live mint, e.g. CCIP-BnM on devnet (3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6)";

export interface ForkTokensContext {
  runtime: SvmRuntime;
  /** Anchor client of the live Router. */
  router: AnchorProgram;
  routerId: PublicKey;
  /** The EVM chain `send` goes to. */
  destChainSelector: bigint;
  cluster: string;
}

export class ForkTokens implements TokenOps {
  private readonly context: ForkTokensContext;

  constructor(context: ForkTokensContext) {
    this.context = context;
  }

  // Async, so that the caller gets a rejection like from the local implementation.
  async createBurnMintToken(): Promise<never> {
    throw new Error(`createBurnMintToken is not supported on a fork: the live programs own the token configuration; ${LIVE_MINT_HINT}`);
  }

  async linkToken(): Promise<never> {
    throw new Error(`linkToken is not supported on a fork: tokens are linked in the live pools; ${LIVE_MINT_HINT}`);
  }

  linkedMint(): never {
    throw new Error("linkedMint is not supported on a fork: the live links are in each pool's chain config, which has no index by EVM token");
  }

  createTokenAccount(mint: PublicKey, owner: PublicKey): Promise<PublicKey> {
    return createTokenAccount(this.context.runtime, mint, owner);
  }

  tokenBalance(mint: PublicKey, owner: PublicKey): Promise<bigint> {
    return tokenBalance(this.context.runtime, mint, owner);
  }

  /** The `surfnet_setTokenAccount` cheatcode; the mint's supply is raised only if it is below the new balance. */
  mintTokens(mint: PublicKey, owner: PublicKey, amount: bigint): Promise<PublicKey> {
    return mintTokens(this.context.runtime, mint, owner, amount, "cover");
  }

  /**
   * A mint is sendable when the live Router has a token admin registry entry with a pool lookup table for it, and
   * that pool has a chain config for the destination: what the Router and the pool need to burn and name the EVM token.
   */
  async assertSendable(mint: PublicKey): Promise<void> {
    const { runtime, router, routerId, destChainSelector, cluster } = this.context;
    const unsupported = (why: string) =>
      new Error(`send: mint ${mint.toBase58()} is not supported by the live ${cluster} lane to chain selector ${destChainSelector}: ${why}; ${LIVE_MINT_HINT}`);

    const registry = await router.account.tokenAdminRegistry.fetchNullable(pda([Buffer.from("token_admin_registry"), mint.toBuffer()], routerId));
    if (!registry) throw unsupported("it has no entry in the Router's token admin registry");
    const table = await runtime.connection.getAddressLookupTable(registry.lookupTable);
    const poolProgram = table.value?.state.addresses[POOL_PROGRAM_INDEX];
    if (!poolProgram) throw unsupported("it has no pool in the token admin registry");
    const chainConfig = pda([Buffer.from("ccip_tokenpool_chainconfig"), selectorSeed(destChainSelector), mint.toBuffer()], poolProgram);
    if (!(await runtime.connection.getAccountInfo(chainConfig))) throw unsupported("its pool has no chain config for that chain");
  }

  resolve(token: DeliverToken): ResolvedToken {
    throw new Error(
      `deliver({ token }) is not supported on a fork: the live pools hold no index from EVM token ${token.evmToken} to a Solana mint. ` +
        "Use routeForkToSvm with a real ccipSend, or deliverEncoded with a MessageV1 that carries the token transfer",
    );
  }
}
