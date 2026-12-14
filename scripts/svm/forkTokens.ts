// Tokens on a fork of a live cluster: only the cluster's own mints, with their live pools and registry entries.
//
// Nothing about a token is created or changed here (`deployPool` and the local registry/lookup-table writes would
// overwrite live state). The one cheatcode is `mintTokens`: the cluster has no faucet to give a test wallet a balance,
// and only the pool's PDA can mint, so the wallet's token account is written directly.

import { PublicKey } from "@solana/web3.js";
import { getAddress } from "ethers";
import { pda, selectorSeed } from "./constants.ts";
import type { SvmRuntime } from "./runtime.ts";
import { associatedTokenAddress, createTokenAccount, mintTokens, tokenBalance, tokenProgramOf, type DeliverToken, type ResolvedToken, type TokenOps } from "./tokens.ts";
import type { AnchorProgram } from "./trust.ts";

/** Index of the pool program in a token's pool lookup table (the layout the Router and OffRamp expect). */
const POOL_PROGRAM_INDEX = 2;
/** FeeQuoter, the same program on both CCIP versions. */
const FEE_QUOTER = new PublicKey("FeeQPGkKDeRV1MgoYfMH6L8o3KeuYjwUZrgn4LRKfjHi");
/** Byte offsets in the Router's token admin registry: the pool lookup table, then `writable_indexes` (a u128). */
const REGISTRY_LOOKUP_TABLE_OFFSET = 73;
const REGISTRY_WRITABLE_INDEXES_OFFSET = 105;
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
  protected readonly context: ForkTokensContext;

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

  linkedMint(_evmToken: string): PublicKey | undefined {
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
  async assertSendable(mint: PublicKey, destChainSelector: bigint = this.context.destChainSelector): Promise<void> {
    await this.liveChainConfig(mint, destChainSelector);
  }

  /** Checks that `mint` is sendable to `destChainSelector` and returns the pool's chain config account data. */
  protected async liveChainConfig(mint: PublicKey, destChainSelector: bigint): Promise<Buffer> {
    const { runtime, router, routerId, cluster } = this.context;
    const unsupported = (why: string) =>
      new Error(`send: mint ${mint.toBase58()} is not supported by the live ${cluster} lane to chain selector ${destChainSelector}: ${why}; ${LIVE_MINT_HINT}`);

    const registry = await router.account.tokenAdminRegistry.fetchNullable(pda([Buffer.from("token_admin_registry"), mint.toBuffer()], routerId));
    if (!registry) throw unsupported("it has no entry in the Router's token admin registry");
    const table = await runtime.connection.getAddressLookupTable(registry.lookupTable);
    const poolProgram = table.value?.state.addresses[POOL_PROGRAM_INDEX];
    if (!poolProgram) throw unsupported("it has no pool in the token admin registry");
    const chainConfig = pda([Buffer.from("ccip_tokenpool_chainconfig"), selectorSeed(destChainSelector), mint.toBuffer()], poolProgram);
    const account = await runtime.connection.getAccountInfo(chainConfig);
    if (!account) throw unsupported("its pool has no chain config for that chain");
    return account.data;
  }

  resolve(token: DeliverToken): ResolvedToken {
    throw new Error(
      `deliver({ token }) is not supported on a fork: the live pools hold no index from EVM token ${token.evmToken} to a Solana mint. ` +
        "Use routeForkToSvm with a real ccipSend, or deliverEncoded with a MessageV1 that carries the token transfer",
    );
  }
}

/**
 * The live tokens of a fork's CCIP 1.6 lanes. Everything is read from the live Router's token admin registry: the pool
 * lookup table and its `writable_indexes` give the accounts of a send or of an execution.
 */
export class ForkTokens16 extends ForkTokens {
  /** Per EVM token (checksummed): the Solana mint a send to that chain named it by. Filled by `assertSendable`. */
  private readonly mintsByEvmToken = new Map<string, PublicKey>();

  override async assertSendable(mint: PublicKey, destChainSelector?: bigint): Promise<void> {
    if (destChainSelector === undefined) throw new Error("send: a CCIP 1.6 send needs a destChainSelector");
    const config = await this.liveChainConfig(mint, destChainSelector);
    // Pool chain config: 8-byte discriminator, `remote.pool_addresses` (u32 count, then u32 length + bytes each), then
    // `remote.token_address` (u32 length + the EVM token, left-padded to 32 bytes).
    let offset = 8;
    const count = config.readUInt32LE(offset);
    offset += 4;
    for (let i = 0; i < count; i++) offset += 4 + config.readUInt32LE(offset);
    const length = config.readUInt32LE(offset);
    const token = config.subarray(offset + 4, offset + 4 + length);
    this.mintsByEvmToken.set(getAddress("0x" + token.subarray(token.length - 20).toString("hex")), mint);
  }

  /** The mint of an EVM token a send of this fork named; undefined if none did. */
  override linkedMint(evmToken: string): PublicKey | undefined {
    return this.mintsByEvmToken.get(getAddress(evmToken));
  }

  /** The accounts `ccip_send` takes after its fixed ones for one token: the sender's token account, the FeeQuoter and pool configs, then the pool's lookup table. */
  async sendAccounts16(mint: PublicKey, sender: PublicKey, destChainSelector: bigint): Promise<{ pubkey: PublicKey; isWritable: boolean }[]> {
    const live = await this.liveToken(mint);
    return [
      { pubkey: associatedTokenAddress(mint, sender, live.tokenProgram), isWritable: true },
      ...this.chainAccounts(mint, destChainSelector, live),
    ];
  }

  /**
   * The accounts of the OffRamp's `execute` for a token transfer from `sourceChainSelector`, appended after the
   * messaging accounts: the Router's pool signer, the receiver's token account, then the same as a send.
   */
  async receiveAccounts16(mint: PublicKey, receiver: PublicKey, sourceChainSelector: bigint, offRamp: PublicKey): Promise<{ pubkey: PublicKey; isWritable: boolean }[]> {
    const live = await this.liveToken(mint);
    return [
      { pubkey: pda([Buffer.from("external_token_pools_signer"), live.poolProgram.toBuffer()], offRamp), isWritable: false },
      { pubkey: associatedTokenAddress(mint, receiver, live.tokenProgram), isWritable: true },
      ...this.chainAccounts(mint, sourceChainSelector, live),
    ];
  }

  /** `deliver({ token })` needs a link the live pools do not have; the local accounts do not exist on a fork. */
  accounts16(): never {
    throw new Error("deliver({ token }) is not supported on a fork: use deliverEvmMessage16 with the message's tokenAmounts");
  }

  private chainAccounts(mint: PublicKey, chainSelector: bigint, live: LiveToken): { pubkey: PublicKey; isWritable: boolean }[] {
    return [
      { pubkey: pda([Buffer.from("per_chain_per_token_config"), selectorSeed(chainSelector), mint.toBuffer()], FEE_QUOTER), isWritable: false },
      { pubkey: pda([Buffer.from("ccip_tokenpool_chainconfig"), selectorSeed(chainSelector), mint.toBuffer()], live.poolProgram), isWritable: true },
      { pubkey: live.lookupTable, isWritable: false },
      // Lookup table entries 1.. in order; `writable_indexes` is MSB first: bit (127 - i) set = entry i is writable.
      ...live.entries.slice(1).map((pubkey, i) => ({ pubkey, isWritable: ((live.writable >> BigInt(127 - (i + 1))) & 1n) === 1n })),
    ];
  }

  private async liveToken(mint: PublicKey): Promise<LiveToken> {
    const { runtime, routerId } = this.context;
    const registry = await runtime.connection.getAccountInfo(pda([Buffer.from("token_admin_registry"), mint.toBuffer()], routerId));
    if (!registry) throw new Error(`mint ${mint.toBase58()} has no entry in the Router's token admin registry; ${LIVE_MINT_HINT}`);
    const lookupTable = new PublicKey(registry.data.subarray(REGISTRY_LOOKUP_TABLE_OFFSET, REGISTRY_LOOKUP_TABLE_OFFSET + 32));
    const writable = BigInt("0x" + Buffer.from(registry.data.subarray(REGISTRY_WRITABLE_INDEXES_OFFSET, REGISTRY_WRITABLE_INDEXES_OFFSET + 16)).reverse().toString("hex"));
    const entries = (await runtime.connection.getAddressLookupTable(lookupTable)).value?.state.addresses;
    if (!entries?.[POOL_PROGRAM_INDEX]) throw new Error(`mint ${mint.toBase58()} has no pool in the token admin registry; ${LIVE_MINT_HINT}`);
    return { lookupTable, writable, entries, poolProgram: entries[POOL_PROGRAM_INDEX], tokenProgram: await tokenProgramOf(runtime.connection, mint) };
  }
}

interface LiveToken {
  lookupTable: PublicKey;
  writable: bigint;
  entries: PublicKey[];
  poolProgram: PublicKey;
  tokenProgram: PublicKey;
}
