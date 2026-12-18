# Solana (SVM) support

Chainlink Local can deliver CCIP messages and tokens between a Solidity contract and a Solana program, in both
directions. A message is delivered through the real CCIP Solana programs running in a local Surfnet: by default the
CCIP 2.0 programs (OffRamp, Router, RMN Remote, FeeQuoter, CommitteeVerifier), or with `ccipVersion: "1.6"` the CCIP 1.6
programs (OffRamp, Router, RMN Remote, FeeQuoter). The harness is imported from `@chainlink/local/svm`.

## Install

In a Hardhat 3 project:

```sh
npm i -D @chainlink/local@0.3.3-beta @solana/surfpool@1.7.0 "@solana/web3.js@^1.98" "@anchor-lang/core@^1.2" "ethers@^6.17.0" "hardhat@^3.1.10" "@nomicfoundation/hardhat-ethers@^4.0.5"
```

Solana support is in beta, published under the `beta` npm tag from `0.3.2-beta`: a plain `npm i @chainlink/local`
installs the stable release, which does not have `@chainlink/local/svm`.

`@solana/surfpool`, `@solana/web3.js`, `@anchor-lang/core` and `ethers` are peer dependencies that
`@chainlink/local/svm` needs; importing it without them throws an error that lists the missing ones. Hardhat and
`@nomicfoundation/hardhat-ethers` are for the Solidity side of the examples below.

Hardhat 3 compiles the simulator contracts from the package when you list them in `npmFilesToBuild`:

```ts
// hardhat.config.ts
import { defineConfig } from "hardhat/config";
import hardhatEthers from "@nomicfoundation/hardhat-ethers";

export default defineConfig({
  plugins: [hardhatEthers],
  solidity: {
    version: "0.8.24",
    settings: { evmVersion: "cancun" },
    npmFilesToBuild: [
      "@chainlink/local/src/ccip/CCIPLocalSimulator.sol",
      "@chainlink/local/src/ccip/CCIPLocalRouter.sol", // to reach the router by name with getContractAt
      "@chainlink/local/src/ccip/CCIPLocalSvmLane.sol", // validates Solana-bound sends, see "Enable Solana sends on the router"
      "@chainlink/local/src/ccip/BurnMintERC677Helper.sol", // CCIP-BnM, only for tokens
    ],
  },
});
```

## Requirements

- Node.js 22 or newer; 22.18 or newer to run `.ts` test files directly with `node --test`.
- ESM only: `import { startSvmLocal } from "@chainlink/local/svm"`. There is no CommonJS build, so `require` does not work.
- macOS (arm64, x64) and Linux x64 (glibc). Windows, Linux arm64 and Alpine/musl are not supported, because the Surfpool
  validator has no native build for them.
- Network access on the first run of each CCIP version, or a local copy of the programs (see "Runtime downloads").

## Runtime downloads

The CCIP Solana programs are not part of the npm package. The first run of each CCIP version downloads that version's
pinned release (see "CCIP versions"), checks its SHA-256 and extracts it into `~/.cache/chainlink-local/svm`; later runs
use the cache. The programs come from their upstream repositories (`smartcontractkit/chainlink-ccip-solana` and
`smartcontractkit/chainlink-ccip`) and are under those repositories' licenses.

| Environment variable | Effect |
| --- | --- |
| `CHAINLINK_LOCAL_SVM_ARTIFACTS` | Path of an extracted CCIP 2.0 bundle (a directory that contains `target/deploy`); skips the download. |
| `CHAINLINK_LOCAL_SVM_ARTIFACTS_1_6` | The same for the CCIP 1.6 bundle. |
| `CHAINLINK_LOCAL_SVM_OFFLINE=1` | Forbids any download. A version that is not cached or overridden fails with an error. |

Behind a proxy, run Node 22.21 or newer with `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` set, so the download goes through it.

## CCIP versions

`startSvmLocal({ ccipVersion })` picks the lane. `deliver()` and its result are the same. Pick the version of the lane
you will use: Ethereum Sepolia -> Solana devnet and Ethereum -> Solana mainnet run CCIP 2.0; Arbitrum, Base and BNB
Chain -> Solana mainnet run CCIP 1.6 (read from each Router's OnRamp on 4 Dec 2026).

| `ccipVersion` | Pinned release | Download |
| --- | --- | --- |
| `"2.0"` (default) | `smartcontractkit/chainlink-ccip-solana` `contracts/v2.1.0` | about 11 MB extracted |
| `"1.6"` | `smartcontractkit/chainlink-ccip` `solana-v1.6.4` | 2.2 MB, about 9 MB extracted |

`svm.ccipVersion` reports the choice. `exampleReceiver({ ccipVersion })` returns that bundle's `test_ccip_receiver`; the
1.6 bundle ships Anchor 0.29 IDLs, so the returned `idl` is converted to the format `anchor.Program` 1.x reads.

On a 1.6 lane `deliver()` plays both DONs: it commits a one-message Merkle root signed by 2 of 4 local OCR3 keys, then
executes the message, both sent by the one transmitter (the payer). Differences from 2.0 you can observe:

- `messageNumber` is ignored. The sequence number of a message is the OffRamp's next expected one.
- `messageId` is a local id (the OffRamp treats the id as opaque), not the EVM-side id.
- `computeUnits` limits the execute transaction; the commit transaction has its own limit.
- A failed commit returns `state: "Failure"` with `error` starting `commit failed:`. A failed execute still leaves the
  root committed, as on a live lane, and the next `deliver()` commits the next sequence number.

### Receiver account limits (1.6)

The CCIP 1.6.4 OffRamp can execute a message with only a few receiver accounts. The program uses Solana's default
32 KiB bump heap, which never frees memory, and hashing the Merkle leaf allocates about 1 KiB for each receiver
account. With more accounts than the table below allows, `deliver()` returns `Failure` with `error` saying the OffRamp
ran out of heap (`memory allocation failed, out of memory`), before the receiver runs. The live lane has the same
limit, because it runs the same program: the EVM side accepts up to 64 accounts, but the OffRamp cannot execute the
message, and manual execution fails the same way. Adding a `requestHeapFrame` instruction does not help, because the
program's allocator ignores it.

Largest `receiverAccounts` length that delivers on 1.6 (the receiver's own accounts count, the receiver program and
its external-execution signer do not):

| `data` length | data only | data and one token |
| ------------- | --------- | ------------------ |
| 0 bytes       | 14        | 8                  |
| 32 bytes      | 13        | 8                  |
| 128 bytes     | 13        | 7                  |
| 256 bytes     | 12        | 7                  |
| 512 bytes     | 11        | 5                  |

So the 1.6.4 `ping_pong_demo` program, which needs 20 accounts, cannot receive on a 1.6 lane. The 2.0 OffRamp did not
run out of heap at any account count that fits in one transaction.

## Tokens

`deliver({ token })` mints a token to a Solana wallet through the real BurnMint pool, the way a CCIP token transfer does.
Both lane versions support it, with the same API. Only BurnMint pools and classic SPL Token mints are supported
(no lock-and-release pools, no Token-2022).

```ts
const token = await svm.createBurnMintToken({ decimals: 9 }); // { mint, pool, decimals }; decimals default 9
await svm.linkToken(token, { evmToken: "0x...", evmDecimals: 18 }); // evmPool defaults to a derived address; evmDecimals to 18
svm.linkedMint("0x...");                                          // the mint, or undefined

const wallet = Keypair.generate().publicKey;
await svm.createTokenAccount(token.mint, wallet);                 // the wallet's associated token account (ATA), returned
const result = await svm.deliver({ token: { evmToken: "0x...", amount: 1_500_000_000_000_000_000n, receiver: wallet } });
await svm.tokenBalance(token.mint, wallet);                       // 1_500_000_000n; 0n if the ATA does not exist
```

- `createBurnMintToken` writes the mint with the pool's signer as mint authority, deploys the version's
  `burnmint_token_pool` on the first call, and sets up the pool, the Router's token admin registry and the pool lookup
  table, with the payer as every authority. `linkToken` writes the pool's remote config for the EVM chain (token, pool
  and decimals) and records `evmToken` (case-insensitive) as the token's EVM counterpart. Linking a mint or an EVM token
  twice throws.
- `deliver({ token })` sends `amount`, in the EVM token's smallest units. Without `receiverProgram` the delivery is
  token-only (`receiverAccounts`, `receiverWritableBitmap` and `data` must be left out). With `receiverProgram` the
  tokens and the message arrive in one execution. An `evmToken` that is not linked throws.
- Decimals: the pool converts from the EVM token's decimals to the mint's. 1.5e18 of an 18-decimal token becomes
  1,500,000,000 on a 9-decimal mint. Anything below one Solana unit is dropped, not rounded: 999,999,999 wei mints 0
  and still succeeds, and 1,999,999,999 wei mints 1.
- Receiver token account, the one difference between the versions: on 2.0 the OffRamp creates the receiver's ATA if it
  is missing. On 1.6 the ATA must already exist, as on the live lane, or the execution fails with `AccountNotInitialized`;
  call `createTokenAccount` first. A failed execute still leaves its root committed (see "CCIP versions").
- Compute units: a token delivery measured 170,000 to 255,000 units, against about 50,000 for data only. With a
  `token`, the execution limit is `computeUnits` (the receiver's budget, default 200,000) plus 300,000 for the pool,
  as a live executor covers the token's destination gas overhead on top of the receiver's. `computeUnitsUsed` reports
  the real figure.

## Enable Solana sends on the router

Solana-bound sends are validated by `CCIPLocalSvmLane`, a separate contract that is not built into
`CCIPLocalSimulator`, so EVM-only users do not pay for its size. Register it once; without it a send to Solana reverts
`SvmLaneNotSet()`. Sends to EVM destinations never need it.

```solidity
CCIPLocalRouter(router).setSvmLane(address(new CCIPLocalSvmLane(router)));
```

```ts
// Both contracts must be in solidity.npmFilesToBuild, see "Install".
const routerContract = await ethers.getContractAt("CCIPLocalRouter", router);
await routerContract.setSvmLane(await ethers.deployContract("CCIPLocalSvmLane", [router]));
```

## Lane version on both sides

A lane has one CCIP version, and both halves must agree. On Solana, `startSvmLocal({ ccipVersion })` picks the programs.
On the EVM side, `router.setSvmLaneVersion(1)` makes `CCIPLocalRouter` apply the CCIP 1.6 send rules to Solana-bound
messages (0 = `V2_0`, the default; `getSvmLaneVersion()` reads it back). On 1.6 the router rejects at send time what the
live 1.6 lanes reject: more than 400,000 compute units or 1,280 bytes (payload plus 32 bytes per account and 2
fixed ones), a writable bitmap with bits beyond the accounts (`InvalidSVMExtraArgsWritableBitmap`), more than 64
accounts, accounts with a zero receiver. The 2.0 limits are 3,000,000 compute units and 30,000 bytes. `routeToSvm` reads the
router's version from the receipt's provider and throws if it differs from `svm.ccipVersion`.

```ts
await router.setSvmLaneVersion(1); // V1_6
const svm = await startSvmLocal({ ccipVersion: "1.6" });
const receiver = await exampleReceiver({ ccipVersion: "1.6" });
// deploy and initialise the receiver as above, then send and route exactly as for 2.0
const [result] = await routeToSvm(svm, receipt);
```

## Use it

```ts
const { ethers } = await network.connect();
const simulator = await ethers.deployContract("CCIPLocalSimulator");
const [, router] = await simulator.configuration();
await (await ethers.getContractAt("CCIPLocalRouter", router)).setSvmLane(await ethers.deployContract("CCIPLocalSvmLane", [router]));
const sender = await ethers.deployContract("HelloSolana", [router]); // see below

const svm = await startSvmLocal();
await svm.deployProgram(receiverSoPath, receiverProgramId);

const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts, writableBitmap: 0b11n });
const receipt = await (await sender.sendText(16423721717087811551n, receiverProgramId.toBytes(), "hello", extraArgs)).wait();
const [result] = await routeToSvm(svm, receipt); // { state: "Success" | "Failure", error?, evmMessageId, ... }
svm.stop();
```

`HelloSolana` is your own contract. A minimal sender that pays the fee in native:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";

contract HelloSolana {
    IRouterClient public immutable router;

    constructor(address _router) {
        router = IRouterClient(_router);
    }

    function sendText(uint64 destinationChainSelector, bytes32 receiverProgram, string calldata text, bytes calldata extraArgs)
        external
        payable
        returns (bytes32)
    {
        Client.EVM2AnyMessage memory message = Client.EVM2AnyMessage({
            receiver: abi.encodePacked(receiverProgram),
            data: bytes(text),
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: extraArgs
        });
        uint256 fee = router.getFee(destinationChainSelector, message);
        return router.ccipSend{value: fee}(destinationChainSelector, message);
    }
}
```

`svm.ccip` has the local Solana chain's `router` and `offRamp` program ids (`PublicKey`) and its `chainSelector`
(`bigint`, the destination selector for sends from Solidity: `16423721717087811551n`). The example receiver is initialised
with `svm.ccip.router`, the program allowed to call it.

`exampleReceiver()` returns `{ programId, programPath, idl }` for `test_ccip_receiver`, the stand-in receiver program
shipped in the pinned CCIP Solana bundle (downloaded on first use). Pass `programPath` and `programId` to
`svm.deployProgram`, and `idl` to `new anchor.Program(idl as never, provider)`. It does not deploy or initialize
anything, and your own program replaces it in a real project.

## Tokens from Solidity

A Solana-bound `ccipSend` may carry one ERC20 (the sender approves the router for the amount, then calls `ccipSend` with one
`Client.EVMTokenAmount`). The router pulls the token after the fee and emits `SvmMessageSent` with
`token` and `tokenAmount` (both zero without a token); the wallet that receives it on Solana is
`extraArgs.tokenReceiver`. The router does not know which tokens exist on Solana, so link the EVM token before routing:

```ts
const [, router, , , , ccipBnM] = await simulator.configuration();   // CCIP-BnM; BurnMintERC677Helper.drip() mints one
const token = await svm.createBurnMintToken();
await svm.linkToken(token, { evmToken: ccipBnM });                    // routeToSvm throws for an unlinked token
const extraArgs = svmExtraArgs({ computeUnits: 0, accounts: [], writableBitmap: 0n, tokenReceiver: wallet });
// `sender` is your contract: it approves the router for `amount` of the token and sends it with `extraArgs`, here to
// the zero receiver (token only). Its CCIP-BnM balance comes from `BurnMintERC677Helper.drip(sender)`.
const receipt = await (await sender.sendToken(selector, ccipBnM, amount, extraArgs)).wait();
const [result] = await routeToSvm(svm, receipt);
await svm.tokenBalance(token.mint, wallet);                           // amount converted to the mint's decimals
```

- A zero `receiver` is a token-only message: no program runs and `computeUnits` is 0 (a 1.6 lane requires it for a zero
  receiver). A program as `receiver` delivers the tokens and the data together, with `computeUnits` as the receiver's
  budget; the token overhead comes on top.
- On 1.6 the receiver's token account must exist (`svm.createTokenAccount(mint, wallet)`), or the delivery returns
  `Failure` with `AccountNotInitialized`, as on the live lane. On 2.0 the OffRamp creates it.
- 2.0 accepts a zero `tokenReceiver` at send time (as OnRamp 2.0 does) and the OffRamp mints to the token account of the
  all-zero address, where nobody can spend the tokens. 1.6 rejects it at send time (`InvalidTokenReceiver`).

## Sending from Solana

`startSvmLocal()` also sets up the Solana -> EVM direction, so there is no extra call. A message goes through the real
Router (`ccip_send` on 1.6, `ccip_send_v2` on 2.0), is paid in native SOL and comes back decoded from the event the
Router emitted. `send` does not deliver it: `routeFromSvm` does (see "Routing both ways").

```ts
const svm = await startSvmLocal();                                   // or { ccipVersion: "1.6" }
const sender = Keypair.generate();
// The sender pays the CCIP fee in SOL, so fund it first (or send from svm.payer); an unfunded sender fails.
await svm.connection.confirmTransaction(await svm.connection.requestAirdrop(sender.publicKey, 10e9), "confirmed");

const sent = await svm.send({ sender, receiver: "0x2222222222222222222222222222222222222222", data: Buffer.from("hi"), gasLimit: 250_000n });
// sent.messageId, sent.sequenceNumber, sent.receiver, sent.data, sent.gasLimit, sent.sender (32 bytes), sent.signature ...

const token = await svm.createBurnMintToken();
await svm.linkToken(token, { evmToken: "0x1111111111111111111111111111111111111111" });
await svm.mintTokens(token.mint, sender.publicKey, 5_000_000_000n);  // balance and supply, in mint decimals
const withToken = await svm.send({ sender, receiver, token: { mint: token.mint, amount: 1_500_000_000n } });
// withToken.token: { mint, sourcePool, destToken, amount, extraData } ; the pool burned the amount

const [found] = await svm.sentMessages({ signature: sent.signature });                  // one transaction
const newer = await svm.sentMessages({ afterSignature: sent.signature });               // Router transactions after it, oldest first
const all = await svm.sentMessages();                                                    // everything since start
```

- `send({ sender, receiver, data?, gasLimit?, token? })`: `receiver` is a `0x` EVM address, `gasLimit` defaults to
  200,000 and `data` to empty. One token at most, taken from the sender's associated token account: use `mintTokens`
  to fund it. The mint must be linked with `linkToken` (the EVM token is the message's destination token), or `send`
  throws. A transaction Solana rejects (too few tokens, a gas limit above the lane's 3,000,000) throws with the reason.
- `mintTokens(mint, owner, amount)` adds to the owner's associated token account (created if needed) and to the
  mint's supply, which a burn needs; it returns the account. `createBurnMintToken` makes a mint with zero supply.
- The message follows the lane version. 1.6: `sequenceNumber` and `nonce` increase with every message and `gasLimit`
  comes from the `GenericExtraArgsV2` bytes. 2.0: `sequenceNumber` is the `message_number`, `nonce` is 0n, `encodedMessage`
  is the `MessageV1` wire format and `keccak256(encodedMessage) == messageId`. `finality` is `"0x00000000"`.
- Token amounts are in the mint's decimals. `extraData` is `abi.encode(uint8 mintDecimals)`: the EVM pool converts the
  amount to its own decimals, neither Solana lane does.
- `data` is at most 600 bytes: a send is one Solana transaction (1,232 bytes).
- What the EVM side lacks is stood in for. On 2.0 the Router needs a destination OffRamp address, which is a
  placeholder (`0x0303...03`); and the executor is the `NO_EXECUTION` sentinel (`0xeba517d2` + 28 zero bytes), so the
  real Executor program is not initialised and no executor fee is charged. The one committee verifier is the
  CommitteeVerifier that also checks inbound messages.

Real: the Router, FeeQuoter, RMN Remote (curse check and event authority) and, for a token, the BurnMint pool, the
Router's token admin registry, the SPL `Approve` of the Router's fee billing signer and the burn; the lookup table
and account lists of the real transactions; the event the Router emits. Simulated: the prices (SOL $150, on 1.6 LINK $15, EVM
gas 30 gwei at ETH $3,000, set by the harness, so fees are plausible but not live), the FeeQuoter destination limits,
the EVM destination (one chain, the Sepolia selector, 20-byte addresses) and the LINK mint (a stand-in with no supply or
holders; fees are paid in SOL; on 2.0 only the Router's config names it). Delivery to the EVM chain is `CCIPLocalSvmLane`
(see "Routing both ways"), with no commit, verifier or RMN check.

## Your own Solana program

`exampleReceiver()` is a stand-in. Your own program (Anchor or not) receives and sends the same way, through the real
CCIP programs. [`ccip_hello`](https://github.com/smartcontractkit/chainlink-local/blob/v0.3.3-beta/test/smoke/svm/fixtures/ccip-hello/src/lib.rs) is a complete Anchor example of
both, and [`AnchorProgram.test.ts`](https://github.com/smartcontractkit/chainlink-local/blob/v0.3.3-beta/test/smoke/svm/AnchorProgram.test.ts) tests it on both lane versions.

**Receiving.** The OffRamp calls an instruction named `ccip_receive` (Anchor discriminator `[0x0b, 0xf4, 0x09, 0xf9,
0x2c, 0x53, 0x2f, 0xf5]`) with the message as `Any2SVMMessage { message_id: [u8; 32], source_chain_selector: u64,
sender: Vec<u8>, data: Vec<u8>, token_amounts: Vec<SVMTokenAmount { token: Pubkey, amount: u64 }> }`. The first three
accounts are the OffRamp's: its signer PDA (`["external_execution_config", your program id]` of the OffRamp program, a
signer), the OffRamp program, and the Router's `["allowed_offramp", source chain selector (u64 LE), OffRamp]` PDA,
which exists, owned by the Router, only for an OffRamp the Router allows. Check both PDAs against the Router you trust
(stored at initialization: `svm.ccip.router`). Both are needed: any program can sign its own signer PDA for your
program, so the `allowed_offramp` check is what keeps out an OffRamp the Router never allowed (the test calls
`ccip_receive` from such a fake OffRamp). Let only the program's upgrade authority initialize it, so nobody
initializes it first with a Router of their own. These checks say where the call comes from, not who sent the message:
check `source_chain_selector` and `sender` yourself if only some senders may reach you. Your own accounts follow, in
the order of the message's `receiverAccounts` (or the `accounts` of `svmExtraArgs`). Load the program with
`svm.deployProgram(path, programId)` (the payer becomes its upgrade authority), initialize it, and deliver to it with
`deliver`, `routeToSvm` or a fork route.

**Sending by CPI.** For a program that sends, `svm.sendInstruction` builds the Router instruction `send` would run, for
a sender that signs elsewhere, typically your program's PDA:

```ts
const [ccipSender] = PublicKey.findProgramAddressSync([Buffer.from("ccip_sender")], programId);
const routerInstruction = await svm.sendInstruction({ sender: ccipSender, receiver: evmAddress, data, gasLimit: 300_000n });
// Your program forwards routerInstruction.keys and routerInstruction.data to the Router with invoke_signed (the PDA
// signs) and first moves the fee, in SOL, to the PDA. Pass the keys as remaining accounts:
const send = await program.methods.sendToEvm(routerInstruction.data, new anchor.BN(1_000_000_000))
  .accounts({ owner: svm.payer.publicKey })
  .remainingAccounts(routerInstruction.keys.map((key) => ({ ...key, isSigner: false })))
  .instruction();
// Send it in a v0 transaction with an address lookup table and a 1,400,000 compute-unit limit (see below), then:
const [sent] = await svm.sentMessages({ signature });    // the message the Router emitted, sender = the PDA
const [routed] = await routeFromSvm(svm, lane, sent);    // or routeForkFromSvm
```

- `sendInstruction` takes the options of `send`, with `sender` a `PublicKey`, and checks them the same way. It returns
  `ccip_send_v2` (2.0) or `ccip_send` (1.6) with the sender marked as signer. Nothing is sent. On a fork it follows
  `destChainSelector`, like `send`.
- The sender pays the fee in native SOL, so fund the PDA before the CPI: the example moves `max_fee` lamports from its
  owner and returns what the Router did not take. On 1.6 the sender's first send to a chain also pays the rent of its
  nonce account. The local fees are simulated and differ by lane (about 0.0007 SOL on 2.0 and 0.3 SOL on 1.6 for a
  short message), so leave room. A token send also needs the PDA to approve the Router's fee billing signer
  (`["fee_billing_signer"]` of the Router) for the amount, as `send` does for a wallet.
- With the Router's accounts in it, the transaction can pass Solana's 1,232 bytes (on 2.0 it does, by about 20 bytes):
  put the accounts in an address lookup table and send a v0 transaction. Extend the table 20 addresses at a time (an
  extension carries 32 bytes per address; a token send has about 36). A table is usable from the slot after it is
  extended, and the local Surfnet makes a slot per transaction, so send one more transaction before using it.
  [`sendWithLookupTable`](https://github.com/smartcontractkit/chainlink-local/blob/v0.3.3-beta/test/smoke/svm/helpers/lookupTable.ts) does all of this, and
  [`AnchorProgram.test.ts`](https://github.com/smartcontractkit/chainlink-local/blob/v0.3.3-beta/test/smoke/svm/AnchorProgram.test.ts) sets a 1,400,000 compute-unit limit before the program's
  instruction.

## Routing both ways

`routeToSvm` takes EVM -> Solana messages to the real OffRamp; `routeFromSvm` takes Solana -> EVM messages to the EVM
receiver through the lane contract (`CCIPLocalSvmLane`, registered with `router.setSvmLane(lane)`).

```ts
const lane = await ethers.deployContract("CCIPLocalSvmLane", [router]);      // connected to a signer
await router.setSvmLane(lane);

const sent = await svm.send({ sender: wallet, receiver: evmReceiver, data: Buffer.from("hi"), gasLimit: 500_000n });
const [result] = await routeFromSvm(svm, lane, sent);      // also: an array of messages, or a Solana transaction signature
// result: { messageId, state: "Success" | "Failure", gasLimit, gasUsed?, error?, evmTransactionHash, receipt }
await routeFromSvm(svm, lane, sent, { gasLimitOverride: 1_000_000n });   // receiver gas limit, see below
```

`routeFromSvm(svm, lane, messages, options?)` checks every message before it executes any: the destination must be the
local EVM chain, and the router's lane version (`lane.ROUTER()`, then `getSvmLaneVersion()`) must be the version `svm` runs, or it
throws. Then it calls `lane.execute` for each, which does what the OffRamp does: a success cannot run twice (routing it
again reverts with `SkippedAlreadyExecutedMessage`), a failure can be retried (a retry that fails again reverts with
`NoStateProgressMade` on 2.0 and `ExecutionError` on 1.6), the token is released and the receiver called in one
attempt that is rolled back as a whole when either fails, and a CCIP 2.0 receiver that does not accept the message's
finality fails it. A receiver or token failure does not throw: the result is `Failure` and `error` is the decoded
reason, so fix the receiver and call `routeFromSvm` again with the same message.

- **`gasLimitOverride`.** `{ gasLimitOverride?: bigint }` sets the receiver's gas limit for every message of the call,
  as the executor's override does on the live OffRamps (2.0 `execute`, 1.6 `manuallyExecute`): use it to route again a
  message whose receiver ran out of gas, or on the first attempt. `0n` (default) keeps the message's `gasLimit`. A value
  below a message's `gasLimit`, above `2**32 - 1` or negative throws before any message runs (the lane itself reverts
  with `InvalidGasLimitOverride` on 2.0 and `InvalidManualExecutionGasLimit` on 1.6). `result.gasLimit` is the limit
  used. A token-only message ignores it, as on the OffRamp: no receiver is called.
- **Receivers must not decode the sender as an address.** The sender of a Solana message is a 32-byte public key:
  `abi.decode(message.sender, (address))`, which `BasicMessageReceiver` does, reverts. Keep it as `bytes`:
  `bytes public latestSender;` and `latestSender = message.sender;` in `_ccipReceive`. (The repository's
  `SvmMessageReceiver` does this; it is in `src/test/ccip/` and is not part of the npm package.)
- **Tokens.** An EVM -> Solana send puts the token in the lane's escrow. A Solana -> EVM message releases the token from
  that escrow, scaled from the Solana mint's decimals (`extraData`) to the EVM token's, so 1.5e9 of a 9-decimal mint
  release 1.5e18 of CCIP-BnM. A message that releases more than the lane holds fails with `InsufficientEscrow`; to give
  a test a balance Solana-first, transfer the token to the lane.
- **`error`.** The lane keeps 132 bytes of a failure's revert data, as the OffRamp does, which cuts off a receiver's
  reason. `routeFromSvm` therefore runs the receiver's call again (without tokens) to read it, and reports for example
  `receiver reverted: SvmMessageReceiver: told to revert`; other lane errors come as `InsufficientEscrow(token, held, needed)`.
  A receiver that reverts with no data, which is what running out of gas looks like, is reported as such with the
  message's `gasLimit` and says to route it again with `{ gasLimitOverride }`. On a success, `gasUsed` is the gas the
  receiver used, from the router's `MsgExecuted` event.

### routeAll

```ts
// pingPong is your contract: start() sends the first message to Solana, and its ccipReceive sends the next one.
const receipt = await (await pingPong.start(0)).wait();
const { signature: lastRouterSignature } = (await svm.connection.getSignaturesForAddress(svm.ccip.router, { limit: 1 }))[0];
const { deliveries, complete } = await routeAll(svm, {
  lane,
  fromBlock: receipt.blockNumber,                 // required, see below
  afterSignature: lastRouterSignature,            // optional: the newest Router signature before the exchange
  maxMessages: 20,                                // default
  onSolanaDelivery: async (result) => { /* reply from a wallet with svm.send */ },
});
```

`routeAll` alternates both directions until nothing is pending. It reads the `SvmMessageSent` logs of the lane's router
from `fromBlock` and delivers them with `routeToSvm`, then scans `svm.sentMessages({ afterSignature })` and delivers them
with `routeFromSvm`, and repeats, so a message sent while routing (a reply) is routed too. A message is delivered once per
direction. It returns every delivery in order, `{ direction: "evm-to-solana" | "solana-to-evm", result }`, with `message`
for the Solana ones. A `Failure` is a delivery too and is not retried.

- `fromBlock` is required because there is no safe default: the message that starts the exchange has usually been sent
  already, so "the block now" would skip it. Pass the block of the first send (`receipt.blockNumber`) or one before it.
  Every `SvmMessageSent` log of the router since then is delivered, including ones you routed yourself with
  `routeToSvm`, so start after those.
- `afterSignature` defaults to every message since the Solana side started. Pass the newest Router signature when
  earlier tests sent other messages.
- `maxMessages` (default 20) bounds the deliveries. When it is reached with messages still pending, `routeAll` does not
  throw: it returns `complete: false` with the deliveries made so far, so a never-ending exchange (a ping-pong with no
  stop) keeps its record. Check `complete`.
- `onSolanaDelivery(result)` is awaited after every delivery to Solana, before the next scan. **This is where a test
  answers from Solana, because no Solana program can answer locally today:** on 1.6 the OffRamp runs out of heap for a
  receiver that needs more than 14 accounts (see "Receiver account limits (1.6)"), and the 1.6 `ping_pong_demo` needs 20;
  the 2.0 bundle ships no such program. So the hook sends the reply from a funded wallet with `svm.send`, which is what
  the program would have sent.

The repository's [`RouteFromSvm.test.ts`](https://github.com/smartcontractkit/chainlink-local/blob/v0.3.3-beta/test/smoke/svm/RouteFromSvm.test.ts) plays a ping-pong this way: its `SvmPingPong` contract
(`src/test/ccip/`, not part of the npm package) sends `count + 1` to the example receiver program on every message from
Solana until `maxCount`, and the hook replies from a wallet.

## When a message fails

A message that fails returns `state: "Failure"` and an `error` that says what happened, and nothing else changes on
Solana: a failed transaction rolls back. The repository's `FailureTable.test.ts` runs every Solana row below on both versions.

| What went wrong | Where it fails | Error you see | Fix |
| --- | --- | --- | --- |
| Receiver program not deployed (or the address is not executable) | OffRamp, before the receiver runs | `the receiver program <address> is not deployed or not executable (...UnsupportedProgramId...); deploy it...` | `svm.deployProgram(path, id)`, then retry |
| An account the receiver expects is not in `receiverAccounts` | Receiver | `AnchorError ... AccountNotEnoughKeys` (3005), naming the receiver and the account | Add the account, in the receiver's order |
| Receiver not initialised, or an account it reads does not exist | Receiver | `AnchorError ... AccountNotInitialized` (3012), naming the account | Initialise the receiver (or create the account), then retry |
| Sender not on the receiver's allowlist (`example_ccip_receiver`) | Receiver | `AccountNotInitialized` (3012) when the sender's approved-sender account is missing, `ConstraintSeeds` (2006) when the message carries another account | `approve_sender` for the sender, then retry |
| Receiver rejects the message | Receiver | The receiver's own error, for example `RejectAll` (6000) | Fix the receiver's state or logic, then retry |
| Too few compute units | OffRamp or receiver | `compute budget exceeded: used N of M compute units` | Retry with `{ computeUnits }` |
| Receiver's token account missing (1.6) | OffRamp | `AccountNotInitialized` | `svm.createTokenAccount(mint, wallet)`; on 2.0 the OffRamp creates it |
| More than 14 receiver accounts (1.6) | OffRamp, before the receiver runs | `<OffRamp> ran out of heap` | Send fewer accounts; see "Receiver account limits (1.6)" |
| EVM receiver reverts (Solana to EVM) | `routeFromSvm` | `receiver reverted: <reason>` | Fix the receiver, route the same message again |
| EVM receiver runs out of gas (Solana to EVM) | `routeFromSvm` | `receiver ran out of gas or reverted without data (gas limit N)` | Route again with `{ gasLimitOverride }` above N |

### Retry

Fix the cause, then run the same message again: nothing is signed again and the message id stays.

```ts
const failed = await svm.deliver({ receiverProgram, receiverAccounts, data: "hi" });  // state: "Failure"
// ...deploy or initialise the receiver, approve the sender...
const retried = await svm.retry(failed.messageId);                    // or { computeUnits: 400_000 }

const [routed] = await routeToSvm(svm, receipt);                     // a message from Solidity
await retryToSvm(svm, routed.evmMessageId);                           // by the id ccipSend returned
```

- **2.0** runs `execute_v2` again: the OffRamp stores only successes, so a failed message is still executable, by anyone.
- **1.6** runs `manually_execute`, the OffRamp's retry path for any signer. It is allowed once
  `enable_manual_execution_after` has passed since the commit; the Surfnet clock does not follow wall time, so `retry`
  moves it just past that point. Calling `deliver` again instead would commit the next sequence number: a different
  message, and a second execution once both succeed.
- `computeUnits` sets the retry transaction's limit (default: the first attempt's; at most Solana's 1,400,000). The
  message's own `computeUnits` stay as signed.
- `svm.retry` returns a `RetryResult` and `retryToSvm` a `RetryToSvmResult` (the same plus `evmMessageId`); both are exported
  types of `@chainlink/local/svm`. They are a `deliver()` result with `alreadyExecuted?: boolean`.
- A message that already succeeded is not executed again: the result is `Success` with `alreadyExecuted: true`.
- `routeAll` never retries a failure; retry it yourself once it is fixed.
- Solana -> EVM: call `routeFromSvm` again with the same message (see "Routing both ways"), with `{ gasLimitOverride }`
  when the receiver ran out of gas.

## Fork mode

Fork mode runs the same flow against live state: a Hardhat 3 fork of an EVM chain of `SVM_FORK_LANES`, whose live
Router and OnRamp take your `ccipSend` and charge the live fee, and a fork of Solana devnet or mainnet-beta, whose live
CCIP programs execute it. Both forks are local: nothing is broadcast.

| EVM fork | Solana fork | CCIP | `SVM_FORK_LANES` key | Hardhat network, RPC variable (this repo's `hardhat.config.ts`) |
| --- | --- | --- | --- | --- |
| Ethereum Sepolia | devnet | 2.0 | `11155111` | `sepoliaFork`, `ETHEREUM_SEPOLIA_RPC_URL` |
| Arbitrum Sepolia | devnet | 1.6 | `421614` | `arbitrumSepoliaFork`, `ARBITRUM_SEPOLIA_RPC_URL` |
| Base Sepolia | devnet | 1.6 | `84532` | `baseSepoliaFork`, `BASE_SEPOLIA_RPC_URL` |
| BNB Chain testnet | devnet | 1.6 | `97` | `bnbTestnetFork`, `BNB_TESTNET_RPC_URL` |
| Ethereum mainnet | mainnet-beta | 2.0 | `1` | `ethereumMainnetFork`, `ETHEREUM_MAINNET_RPC_URL` |
| Arbitrum | mainnet-beta | 1.6 | `42161` | `arbitrumMainnetFork`, `ARBITRUM_MAINNET_RPC_URL` |
| Base | mainnet-beta | 1.6 | `8453` | `baseMainnetFork`, `BASE_MAINNET_RPC_URL` |
| BNB Chain | mainnet-beta | 1.6 | `56` | `bnbMainnetFork`, `BNB_MAINNET_RPC_URL` |

The CCIP column is the version each lane ran on 4 Dec 2026. Fork mode does not rely on it: it reads the version of
each message and of the live programs, so a lane that moves to another CCIP version keeps working.

`SVM_FORK_LANES[chainId]` gives the lane's live `router`, `evmChainSelector`, `solanaChainSelector` and `cluster`,
`ccipBnM` (the EVM token and its devnet mint) on the testnet lanes, and `ccipVersion`, the CCIP column above. Only the
Router is registered: the OnRamp and OffRamp are resolved on-chain. Use an archive-capable RPC URL for the EVM chain (BNB Chain testnet: a
provider endpoint that forks, e.g. `https://bsc-testnet-rpc.publicnode.com`). Fork the EVM chain in
`hardhat.config.ts`, with the RPC URL read from the environment (or the Hardhat keystore):

```ts
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  // plugins and solidity as in "Install"
  networks: {
    sepoliaFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 11155111,
      forking: { url: configVariable("ETHEREUM_SEPOLIA_RPC_URL") },
    },
  },
});
```

```ts
const connection = await network.connect("sepoliaFork");
const { ethers } = connection;
const lane = SVM_FORK_LANES[11155111];

const svm = await startSvmFork({ cluster: lane.cluster });
await svm.deployProgram(receiverSoPath, receiverProgramId);   // the cluster does not have your program
// initialise it with svm.ccip.router as the allowed caller, as in local mode

// EVM -> Solana: your sender on the live Router, paying the live fee
const hello = await ethers.deployContract("HelloSolana", [lane.router]);
const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts, writableBitmap: 0b11n });
const tx = await hello.sendText(lane.solanaChainSelector, receiverProgramId.toBytes(), "hello", extraArgs, {
  value: ethers.parseEther("0.01"),
});
const [result] = await routeForkToSvm(svm, await tx.wait(), { provider: ethers.provider });

// Solana -> EVM: a message from Solana (what `svm.send` returns), run on the live OffRamp
const [back] = await routeForkFromSvm(connection, message);   // { state, error?, gasLimit, evmTransactionHash, ... }
if (back.state === "Failure") await routeForkFromSvm(connection, message, { gasLimitOverride: 1_000_000n });  // retry
svm.stop();
```

- `startSvmFork({ cluster, rpcUrl? })` forks `"devnet"` or `"mainnet-beta"`. The endpoint is `rpcUrl`, else
  `SOLANA_DEVNET_RPC_URL` / `SOLANA_MAINNET_RPC_URL`, else the cluster's public endpoint, which is rate limited: use
  your own for repeated runs. It fails after 10 s on an unreachable endpoint, and throws unless the live OffRamp reports
  CCIP 2.x. Its errors name only the endpoint's origin, because a provider URL often holds an API key.
- It returns an `SvmFork` (an `SvmLocal` plus `deliverEvmMessage`): `deliver`, `retry`, `deliverEncoded`,
  `deployProgram`, `connection` and `stop` work as in local mode, and `svm.ccip.chainSelector` is the cluster's
  selector. `send` and the token helpers work too, with the limits below.
- The fork serves these EVM chains, each on the CCIP version the live programs run for it, read when the fork starts
  and per direction. To Solana: CCIP 2.0 when the live 2.0 OffRamp has the chain enabled, else 1.6. From Solana: 2.0
  when the live Router has a 2.0 destination config for the chain and the live FeeQuoter has it enabled, else 1.6 on
  the same terms.

  | Cluster | EVM chains |
  | --- | --- |
  | devnet | Ethereum Sepolia, Arbitrum Sepolia, Base Sepolia, BNB Chain testnet |
  | mainnet-beta | Ethereum, Arbitrum, Base, BNB Chain |

  `svm.deliver({ sourceChainSelector })` and `svm.send({ destChainSelector })` pick the lane by the chain's selector
  (default: Sepolia on devnet, Ethereum on mainnet-beta); `svm.retry(messageId)` follows the lane the message was
  delivered on. A selector that is not one of the cluster's lanes throws and lists the supported chains with their
  versions. The fork installs the local committee for every 2.0 source chain. A 1.6 delivery commits a one-message root and executes it, from the onRamp
  the live OffRamp holds for the chain and with the live next sequence number. A 1.6 `send` needs no setup either; it is
  out-of-order (nonce 0), as the live destination configs require, with the fee in native SOL. Tokens work as above, with
  `destChainSelector`: the live pool's chain config for that chain is used.
- `svm.deliverEvmMessage(message)` runs a CCIP 1.6 message as its EVM OnRamp emitted it (`EvmToSvmMessage`: the
  `CCIPMessageSent` fields `messageId`, `sourceChainSelector`, `sequenceNumber`, `nonce`, `sender`, `data`, `receiver`,
  `extraArgs`, `tokenAmounts`). It commits a root with the message's own id and sequence number (which must be the one
  the live OffRamp expects next) and executes it with the compute units, accounts and token receiver of its
  `SVMExtraArgsV1`. It works for any chain the live 1.6 OffRamp has enabled, whichever version its lane runs. `retryToSvm(svm, messageId)` and `svm.retry(messageId)` retry a
  failure.
- Deploy your own receiver program with `svm.deployProgram`, as the cluster does not have it. Do not reuse the id of a
  program that already exists on the cluster: its state is live state.
- `svm.send` goes through the live Router to `destChainSelector` (default: Sepolia on devnet, Ethereum on
  mainnet-beta), on the version of that chain's lane. No
  send setup runs, so the live FeeQuoter and Router configuration is untouched, the live default executor applies, and
  the fee is the live one, in native SOL (fund the sender; paying in LINK is not supported). Tokens are the cluster's
  live mints only, classic SPL Token or Token-2022 (devnet CCIP-BnM is Token-2022). `send({ token })` needs the mint in
  the live token admin registry with a pool chain config for the EVM chain, and throws a clear error otherwise; the live
  pool burns it. `tokenBalance` reads any mint, and `mintTokens` / `createTokenAccount` write the wallet's token
  account with the `surfnet_setTokenAccount` cheatcode, the one cheatcode of a live mint (the cluster has no faucet,
  and only the pool can mint): the amount is added to the balance, and the supply is raised only if it is below it.
  `createBurnMintToken`, `linkToken`, `linkedMint` and `deliver({ token })` throw on a fork: a live pool has no index
  from an EVM token to its mint, so deliver incoming tokens with `routeForkToSvm` or `deliverEncoded`.
- `routeForkToSvm(svm, receipt, { provider })` delivers every message the transaction sent to Solana, in log order. It
  reads the live OnRamp's own `CCIPMessageSent` (the emitter must be `Router.getOnRamp`, and
  `keccak256(encodedMessage)` the message id) and runs it with `svm.deliverEncoded` and the compute units it encodes.
  The Solana message id is the EVM one, so `retryToSvm(svm, result.evmMessageId)` retries a failure. It throws when the
  receipt sent nothing to Solana or `svm` forks the other cluster. `readSvmSends(receipt, { provider })` returns the
  messages without delivering them. Both need only an ethers `Provider` connected to the EVM fork. They also read a CCIP
  1.6 OnRamp's `CCIPMessageSent` (same emitter check), whichever the live OnRamp emitted; `readSvmSends` returns it as an
  `EvmToSvmMessage` (`send.message`: ids, sequence number, sender, data, 32-byte receiver, raw `extraArgs`, token
  amounts), and `routeForkToSvm` hands it to the Solana fork's `svm.deliverEvmMessage`.
- `svm.deliverEncoded(encodedMessage, { computeUnits? })` executes a CCIP 2.0 message that is already encoded
  (`MessageV1`, as the OnRamp emits it). It also works in local mode, on 2.0 only.
- `routeForkFromSvm(connection, messages, { gasLimitOverride? })` takes a Hardhat 3 `network.connect()` result with
  `hardhat-ethers` and one or more messages with an `encodedMessage` (CCIP 2.0, as `svm.send` returns). It runs the live
  CCIP 2.x OffRamp (found through `Router.getOffRamps()`) with `execute`, so the OffRamp's own checks apply: source
  chain, onRamp, OffRamp and destination in the message, RMN curse, execution state, gas limit override, the token pool
  and the Router call. The one cheatcode: the CCV (verifier) is a `VersionedVerifierResolver`, so its owner is
  impersonated once to point a `FORK` verifier-results version at a no-op verifier, and the impersonation stops.
  Source selector, onRamp, OffRamp, destination and override are checked in TypeScript first, for readable errors,
  before any message runs. Each runs with an explicit transaction gas of its limit plus 2,000,000: an estimate
  undershoots and records a Failure. It returns `{ messageId, state, gasLimit, error?, evmTransactionHash, receipt }`
  per message. A receiver or token failure is a `Failure` with the decoded reason (a receiver out of gas says so);
  call again to retry, with `gasLimitOverride` at least the message's limit. A message already executed, or a retry
  that fails again, throws. On anvil, pass `evmForkConnection(provider)` as `connection` (see "Foundry").
- `routeForkFromSvm` runs `SvmSentMessage`s with `ccipVersion: "1.6"` on the live 1.6 OffRamp instead, with `commit`
  and then `execute`; one call takes messages of one version. A chain can have both OffRamps for Solana. The one cheatcode: the OffRamp's `owner()` is impersonated once to install
  local OCR3 signers (commit: 4 keys, 2 sign) and your first signer as transmitter, and the impersonation stops; the
  live configs' verification flags stay. Each message is committed as a Merkle root of its own (the live source config
  has RMN verification off, so it goes in the unblessed roots). Checked first, before any message runs: source and
  destination selector, source chain enabled, the onRamp, the sender (32 bytes), nonce 0, `gasLimitOverride` and the
  sequence number: the first new message must carry the OffRamp's `minSeqNr` and the next ones follow without gaps.
  The result has the same shape (`gasUsed` comes from the OffRamp's event). A Failure is retried with the OffRamp's
  `manuallyExecute` and `gasLimitOverride` as the receiver's gas limit (a fresh message given an override that fails is
  retried with it at once); a retry that fails again throws.
- Sending from Solana, with CCIP-BnM on a devnet fork and on to a Sepolia fork with `routeForkFromSvm`:

  ```ts
  const bnm = new PublicKey("3PjyGzj1jGVgHSKS4VR1Hr1memm63PmN8L9rtPDKwzZ6");   // Token-2022, 9 decimals
  const wallet = Keypair.generate();
  await svm.connection.requestAirdrop(wallet.publicKey, 10 * LAMPORTS_PER_SOL);   // the fee is native SOL
  await svm.mintTokens(bnm, wallet.publicKey, 10n ** 9n);                          // the cheatcode: no faucet
  const sent = await svm.send({ sender: wallet, receiver: evmReceiver, token: { mint: bnm, amount: 10n ** 9n } });
  // sent.token.destToken is the Sepolia BnM; the live pool burned the tokens: svm.tokenBalance(bnm, wallet.publicKey)
  const [result] = await routeForkFromSvm(connection, sent);                       // the live Sepolia pool mints 1e18
  ```

- `routeToSvm`, `routeFromSvm` and `routeAll` are for local mode. They read `CCIPLocalRouter` and `CCIPLocalSvmLane`,
  which a fork does not have.

Real: on the EVM side, the live Router, OnRamp and fee, and for Solana -> EVM the live OffRamp (2.0 or 1.6) and token
pool. On Solana, the live CCIP 2.0 and 1.6 programs with their live configuration: the OffRamps' source-chain configs
and the onRamps they accept, and the RMN Remote curse state.

Simulated: on Solana, the trust anchor. Nobody has the live committees' keys, so `startSvmFork` rewrites the owner of the
CommitteeVerifier (2.0) in the forked state and calls its own `set_signer_config` to install the local committee for the
EVM source chain, and does the same for the 1.6 OffRamp: it makes the payer the owner and calls the program's own
`set_ocr_config` to install the local commit signers and transmitter, and the payer as the execution transmitter. On the
EVM side, `routeForkFromSvm` impersonates the owner: on 2.0 it replaces the live verifier's implementation with a no-op,
as `CCIPLocalSimulatorFork` does for EVM lanes, so the committee's signatures are not checked; on 1.6 it calls the
OffRamp's own `setOCR3Configs` to install local commit signers, and commits a one-message root they sign.
Only the forks' local state changes.

The first calls on a fork fetch the live accounts they touch, so expect seconds rather than the milliseconds of local mode.

## Foundry

No EVM tool runs Solana programs, so the Solana side always runs in Node; Foundry owns the Solidity: contracts,
`forge script`, `forge test`. Nothing in the TypeScript API needs Hardhat: it takes ethers receipts, contracts and
providers, so a `JsonRpcProvider` connected to anvil works.

Requirements: Foundry (`foundryup`; tested with 1.8.3), Node.js 22.18 or newer (to run `.mts` scripts directly), and the
package with its Solana peers, without Hardhat:

```sh
npm i -D @chainlink/local@0.3.3-beta @solana/surfpool@1.7.0 "@solana/web3.js@^1.98" "@anchor-lang/core@^1.2" "ethers@^6.17.0"
```

In `foundry.toml`, set `libs = ["node_modules"]` and `evm_version = "cancun"`, plus `ffi = true` only for the
`forge test --ffi` variant below. List the "Foundry (npm)" remappings of the root `README.md` in `remappings.txt`.

**Local mode, with anvil.** Start `anvil`. A `forge script` deploys `CCIPLocalSimulator`, registers `CCIPLocalSvmLane`
(see "Enable Solana sends on the router"), deploys your contracts and sends to Solana:
`forge script script/SendToSolana.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`
(anvil's first account, unlocked).
Then a Node script delivers that send and answers from Solana:

```ts
// solana/route.mts, run with `node solana/route.mts`
const provider = new JsonRpcProvider("http://127.0.0.1:8545", undefined, { cacheTimeout: -1 });
const run = JSON.parse(fs.readFileSync("broadcast/SendToSolana.s.sol/31337/run-latest.json", "utf8"));
const deployed = (name: string) => run.transactions.find((tx: { contractName?: string }) => tx.contractName === name).contractAddress;
const sendHash = run.transactions.find((tx: { function?: string }) => tx.function?.startsWith("sendText")).hash;

const svm = await startSvmLocal();
// deploy and initialise your Solana program, as in "Use it"
const [toSolana] = await routeToSvm(svm, (await provider.getTransactionReceipt(sendHash))!);

const laneAbi = JSON.parse(fs.readFileSync("out/CCIPLocalSvmLane.sol/CCIPLocalSvmLane.json", "utf8")).abi;
const lane = new Contract(deployed("CCIPLocalSvmLane"), laneAbi, await provider.getSigner(0));
const sent = await svm.send({ sender: svm.payer, receiver: deployed("HelloFromSolana"), data: Buffer.from("hi"), gasLimit: 500_000n });
const [toEvm] = await routeFromSvm(svm, lane, sent);
svm.stop();
```

`cacheTimeout: -1` turns off ethers' 250 ms request cache: anvil mines a transaction just after it returns the hash,
and with the cache `tx.wait()` can read a stale "no receipt" and then wait for a block that never comes.

**`forge test --ffi`.** The test records the router's `SvmMessageSent` log and hands it to a Node script:

```solidity
vm.recordLogs();
hello.sendText(SOLANA_SELECTOR, receiverProgram, "hello", extraArgs);
Vm.Log[] memory logs = vm.getRecordedLogs();
for (uint256 i; i < logs.length; ++i) {
    if (logs[i].topics[0] != CCIPLocalRouter.SvmMessageSent.selector) continue;
    string[] memory command = new string[](3);
    command[0] = "node";
    command[1] = "solana/deliver.mts";
    command[2] = vm.toString(abi.encode(logs[i].emitter, logs[i].topics, logs[i].data));
    (bool success, uint64 counter, string memory error) = abi.decode(vm.ffi(command), (bool, uint64, string));
    assertTrue(success, error);
}
```

`deliver.mts` decodes its argument, starts `startSvmLocal()`, sets up the receiver, calls
`routeToSvm(svm, { logs: [{ address: emitter, topics, data }] })` and writes only `abi.encode(success, counter, error)`
as hex to stdout: forge decodes a hex stdout into bytes, so anything else printed there breaks the test.

**Fork mode.** Fork the EVM chain with `anvil --fork-url <RPC URL> --hardfork <the chain's hardfork>` (`osaka` for
Ethereum Sepolia and Ethereum), send through the live Router of `SVM_FORK_LANES[chainId]` (with
`forge script --broadcast` or ethers), then:

```ts
const provider = new JsonRpcProvider("http://127.0.0.1:8545", undefined, { cacheTimeout: -1 });
const svm = await startSvmFork({ cluster: "devnet" });
// deploy and initialise your program on the Solana fork, as in "Fork mode"
const [toSolana] = await routeForkToSvm(svm, (await provider.getTransactionReceipt(sendHash))!, { provider });

const sent = await svm.send({ sender: svm.payer, receiver: helloFromSolana, data: Buffer.from("hi"), gasLimit: 300_000n });
const [toEvm] = await routeForkFromSvm(evmForkConnection(provider), sent);
svm.stop();
```

`evmForkConnection(provider)` gives `routeForkFromSvm` what it otherwise takes from a Hardhat connection: anvil's
unlocked accounts as signers, and its `hardhat_impersonateAccount`, `hardhat_setBalance` and `evm_mine` methods. It
throws unless the provider has `cacheTimeout: -1`. Both CCIP 2.0 and 1.6 lanes work.

Pass `--hardfork`: anvil's default, `latest`, can be a hardfork the chain does not run yet, with other gas costs. On
anvil 1.10, new storage costs far more under it, so a receiver that runs on the chain within its gas limit can run out
of gas on the fork.

Limits:

- Solana -> EVM needs anvil: Node cannot reach the EVM inside `forge test`, so the ffi variant is EVM -> Solana only.
- Each `vm.ffi` call starts a new Solana chain (about 1 s), so Solana state does not carry over between calls.
- `ffi = true` lets tests run any command on your machine; anvil with a Node script does not need it.
- The receiver program's accounts (PDAs) are computed in Node; pass them to Solidity as constants or with
  `vm.envBytes32`.

## Timing

Measured on a MacBook (Apple silicon), warm cache unless noted; ranges over several runs.

| Step | CCIP 2.0 | CCIP 1.6 |
| --- | --- | --- |
| First run, cold program cache: `startSvmLocal()` (includes the download) | 668–1163 ms | not measured |
| `startSvmLocal()` (includes the send setup, about 100–260 ms) | 320–750 ms | 160–480 ms |
| One `send()` of data, or of a token (`SendFromSolana.test.ts`) | 25–45 ms, 40–50 ms | 22–30 ms, 30–35 ms |
| One `deliver()` (receiver-only test, first call) | 39–51 ms | 33–41 ms |
| Journey 2, from `send` to result | 56–65 ms | 52–56 ms |
| `MessageToSolana.test.ts`, whole file | 836–1096 ms | 1844 ms |

A 1.6 `deliver()` sends two transactions (commit, then execute) and is still about as fast as 2.0. The cold-cache
download time depends on the network.

## What is real and what is simulated

Real:

- The CCIP 2.0 Solana programs, at the pinned release, executing `execute_v2` with the real account resolution,
  CommitteeVerifier signature check, RMN Remote curse check, source-chain and onRamp check, and the receiver's CPI.
- With `ccipVersion: "1.6"`, the CCIP 1.6 programs executing the real `commit` (OCR3 signature check, Merkle root
  stored per source chain, sequence-interval and onRamp checks) and `execute` (transmitter check, Merkle proof of the
  message and its receiver accounts, RMN Remote curse check, the receiver's CPI).
- The EVM side of the send, through `CCIPLocalRouter` and its `CCIPLocalSvmLane`:
  - 2.0 lane (default): the Router 1.2 and OnRamp 2.0 checks for Solana (extra-args tag, 3,000,000 compute-unit cap,
    255 accounts, one token at most, 30,000-byte payload, 32-byte receiver) and nothing more.
  - 1.6 lane (`setSvmLaneVersion(1)`): the Router 1.2, OnRamp 1.6.0 and FeeQuoter 2.0.0 checks of the live 1.6
    lanes to Solana (Arbitrum, Base, BNB Chain), in their order and with their errors: 400,000 compute
    units, 1,280 bytes (payload plus 32
    bytes per account and 2 fixed ones), at most 64 accounts, the writable bitmap, no accounts for a zero receiver, a
    token receiver when tokens are sent, one token at most.
- The OffRamp accepts one onRamp for the EVM source chain, as a live lane does: the router that emitted the first
  routed message. A message from another onRamp fails on Solana: on 2.0 with the OffRamp's `InvalidOnrampAddress` at
  execution, on 1.6 with `OnrampNotConfigured` at commit.
- Solana decides the outcome of anything the EVM side lets through: on 2.0 a stray writable-bitmap bit, a receiver
  that is not a program, or a compute-unit limit above 1,400,000 are not rejected by the harness.

Simulated:

- On 2.0 the committee is local: `deliver()` signs the message with keys it generated and the CommitteeVerifier trusts
  them (threshold 1 of 8). There is no commit, no finality wait and no executor or offchain network. (A send uses the
  `NO_EXECUTION` executor; see "Sending from Solana".)
- On 1.6 the commit and execution DONs are local: 4 deterministic signer keys with F = 1 (2 signatures per commit), the
  payer as the only transmitter and no RMN signatures. Only the send setup initialises the FeeQuoter and sets prices.
- There is one EVM source chain (selector 16015286601757825753) and one Solana chain (devnet selector).
- Fees are the router's `setFee` value on the EVM side, with no Solana-side pricing; sends from Solana are billed by the
  real FeeQuoter at local prices (see "Sending from Solana").
- Tokens: the Solana side of a transfer is real (see "Tokens"); the EVM side is the router pulling the token and
  emitting the event (see "Tokens from Solidity"), with no EVM pool, so nothing is burned on the EVM side. There is no
  rate limit on the pool and no pool-side attestation.
- Surfnet clamps a compute-unit limit above 1,400,000 to 1,400,000, as a validator does, while a 2.0 EVM send allows
  3,000,000. A message that needs more than 1.4M compute units cannot succeed on real Solana either.
- Until the first routed message, that one onRamp is a placeholder registered at startup, so `deliver()` works
  without an EVM chain. `deliver()` without `onRampAddress` always uses the onRamp the lane currently accepts.

## Developing in this repository

This section is for contributors to `@chainlink/local`, not for users of the package. Clone with
`git clone --recurse-submodules` (or run `git submodule update --init --recursive`): the Solidity build reads the git
submodules in `lib/`, which a project installing from npm does not need.

```sh
git submodule update --init --recursive && npm ci && npm run test:svm
```

It compiles the Solidity contracts, builds `dist/svm`, then runs the unit tests and the smoke tests, which include
`test/smoke/svm/MessageToSolana.test.ts`. The smoke tests run once per lane version, and timing lines carry the version
as a suffix. Expected output ends with every test passing, and prints lines such as:

```
[svm-timing] startSvmLocal@2.0 342ms
[svm-timing] journey-2 send-to-result@2.0 62ms
[svm-timing] startSvmLocal@1.6 173ms
[svm-timing] journey-2 send-to-result@1.6 55ms
[svm-timing] journey-3 token-only send-to-result@2.0 80ms
[svm-result] BnM token-only@2.0: 168488 compute units
[svm-result] 1000 CU: compute budget exceeded: used 1000 of 1000 compute units; raise computeUnits
```

The fork-mode tests are separate, because they need network access and EVM RPC URLs:

```sh
npm run test:svm-fork        # Solana devnet and mainnet-beta forks
npm run test:svm-fork-evm    # with Hardhat and anvil forks; needs ETHEREUM_SEPOLIA_RPC_URL and ETHEREUM_MAINNET_RPC_URL
```

Both read the variables from the environment or from a `.env` file in the repository root (the environment wins), so
`SOLANA_DEVNET_RPC_URL` and `SOLANA_MAINNET_RPC_URL` there replace the rate-limited public endpoints.

In CI they run in the manual "Fork tests" job of `test.yml` (run it from the Actions tab), with the RPC URLs from the
repository secrets. `SOLANA_DEVNET_RPC_URL` and `SOLANA_MAINNET_RPC_URL` are optional there: without them the public
Solana endpoints are used.
