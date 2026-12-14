# Try the Solana POC

A Solidity contract sends a CCIP message to a Solana program. The message is delivered through the real CCIP Solana
programs running in a local Surfnet: by default the CCIP 2.0 programs (OffRamp, Router, RMN Remote, FeeQuoter,
CommitteeVerifier), or with `ccipVersion: "1.6"` the CCIP 1.6 programs (OffRamp, Router, RMN Remote, FeeQuoter).

## Requirements

- Node.js 22.18 or newer (the tests are TypeScript files run by `node --test`).
- macOS or Linux x64.
- The git submodules in `lib/`, which the Solidity build reads: clone with `git clone --recurse-submodules`, or run
  `git submodule update --init --recursive` in an existing checkout. A project that installs `@chainlink/local` from
  npm does not need them.
- The first run of each CCIP version downloads its pinned Solana programs (SHA-256 verified) into
  `~/.cache/chainlink-local/svm`. Set `CHAINLINK_LOCAL_SVM_ARTIFACTS` (2.0) or `CHAINLINK_LOCAL_SVM_ARTIFACTS_1_6`
  (1.6) to an extracted bundle to skip the download, and `CHAINLINK_LOCAL_SVM_OFFLINE=1` to forbid it.

## CCIP versions

`startSvmLocal({ ccipVersion })` picks the lane. `deliver()` and its result are the same.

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
// Hardhat 3: add "@chainlink/local/src/ccip/CCIPLocalSvmLane.sol" and "@chainlink/local/src/ccip/CCIPLocalRouter.sol"
// to solidity.npmFilesToBuild.
const routerContract = await ethers.getContractAt("CCIPLocalRouter", router);
await routerContract.setSvmLane(await ethers.deployContract("CCIPLocalSvmLane", [router]));
```

## Lane version on both sides

A lane has one CCIP version, and both halves must agree. On Solana, `startSvmLocal({ ccipVersion })` picks the programs.
On the EVM side, `router.setSvmLaneVersion(1)` makes `CCIPLocalRouter` apply the CCIP 1.6 send rules to Solana-bound
messages (0 = `V2_0`, the default; `getSvmLaneVersion()` reads it back). On 1.6 the router rejects at send time what the
live 1.6 lane rejects: more than 1,400,000 compute units or 1,280 bytes (payload plus 32 bytes per account and 2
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

## Run it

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

## Use it

```ts
const { ethers } = await network.connect();
const simulator = await ethers.deployContract("CCIPLocalSimulator");
const [, router, , , link] = await simulator.configuration();
await (await ethers.getContractAt("CCIPLocalRouter", router)).setSvmLane(await ethers.deployContract("CCIPLocalSvmLane", [router]));
const sender = await ethers.deployContract("SvmMessageSender", [router, link]);

const svm = await startSvmLocal();
await svm.deployProgram(receiverSoPath, receiverProgramId);

const extraArgs = svmExtraArgs({ computeUnits: 200_000, accounts, writableBitmap: 0b11n });
const receipt = await (await sender.send(16423721717087811551n, receiverProgramId.toBytes(), "0x68656c6c6f", extraArgs, ethers.ZeroAddress)).wait();
const [result] = await routeToSvm(svm, receipt); // { state: "Success" | "Failure", error?, evmMessageId, ... }
svm.stop();
```

`exampleReceiver()` returns `{ programId, programPath, idl }` for `test_ccip_receiver`, the stand-in receiver program
shipped in the pinned CCIP Solana bundle (downloaded on first use). Pass `programPath` and `programId` to
`svm.deployProgram`, and `idl` to `new anchor.Program(idl as never, provider)`. It does not deploy or initialize
anything, and your own program replaces it in a real project.

## Tokens from Solidity

A Solana-bound `ccipSend` may carry one ERC20 (`SvmMessageSender.sendToken` in `src/test/ccip/` is a minimal sender; the
sender approves the router for the amount). The router pulls the token after the fee and emits `SvmMessageSent` with
`token` and `tokenAmount` (both zero without a token); the wallet that receives it on Solana is
`extraArgs.tokenReceiver`. The router does not know which tokens exist on Solana, so link the EVM token before routing:

```ts
const [, router, , , , ccipBnM] = await simulator.configuration();   // CCIP-BnM; BurnMintERC677Helper.drip() mints one
const token = await svm.createBurnMintToken();
await svm.linkToken(token, { evmToken: ccipBnM });                    // routeToSvm throws for an unlinked token
const extraArgs = svmExtraArgs({ computeUnits: 0, accounts: [], writableBitmap: 0n, tokenReceiver: wallet });
const receipt = await (await sender.sendToken(selector, new Uint8Array(32), "0x", extraArgs, ethers.ZeroAddress, ccipBnM, amount)).wait();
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
- What the EVM side lacks is stood in for. On 2.0 the Router needs a destination OffRamp address, which is
  `PLACEHOLDER_OFFRAMP_2_0` (`0x0303...03`, exported); and the executor is `NO_EXECUTION_EXECUTOR` (the `NO_EXECUTION`
  sentinel `0xeba517d2` + 28 zero bytes), so the real Executor program is not initialised and no executor fee is
  charged. The one committee verifier is the CommitteeVerifier that also checks inbound messages.

Real: the Router, FeeQuoter, RMN Remote (curse check and event authority) and, for a token, the BurnMint pool, the
Router's token admin registry, the SPL `Approve` of the Router's fee billing signer and the burn; the lookup table
and account lists of the real transactions; the event the Router emits. Simulated: the prices (SOL $150, on 1.6 LINK $15, EVM
gas 30 gwei at ETH $3,000, set by the harness, so fees are plausible but not live), the FeeQuoter destination limits,
the EVM destination (one chain, the Sepolia selector, 20-byte addresses) and the LINK mint (a stand-in with no supply or
holders; fees are paid in SOL; on 2.0 only the Router's config names it). Delivery to the EVM chain is `CCIPLocalSvmLane`
(see "Routing both ways"), with no commit, verifier or RMN check.

## Routing both ways

`routeToSvm` takes EVM -> Solana messages to the real OffRamp; `routeFromSvm` takes Solana -> EVM messages to the EVM
receiver through the lane contract (`CCIPLocalSvmLane`, registered with `router.setSvmLane(lane)`).

```ts
const lane = await ethers.deployContract("CCIPLocalSvmLane", [router]);      // connected to a signer
await router.setSvmLane(lane);

const sent = await svm.send({ sender: wallet, receiver: evmReceiver, data: Buffer.from("hi"), gasLimit: 500_000n });
const [result] = await routeFromSvm(svm, lane, sent);      // also: an array of messages, or a Solana transaction signature
// result: { messageId, state: "Success" | "Failure", gasLimit, gasUsed?, error?, evmTransactionHash, receipt }
```

`routeFromSvm(svm, lane, messages)` checks every message before it executes any: the destination must be the local EVM
chain, and the router's lane version (`lane.ROUTER()`, then `getSvmLaneVersion()`) must be the version `svm` runs, or it
throws. Then it calls `lane.execute` for each, which does what the OffRamp does: a success cannot run twice (routing it
again reverts with `SkippedAlreadyExecutedMessage`), a failure can be retried (a retry that fails again reverts with
`NoStateProgressMade` on 2.0 and `ExecutionError` on 1.6), the token is released and the receiver called in one
attempt that is rolled back as a whole when either fails, and a CCIP 2.0 receiver that does not accept the message's
finality fails it. A receiver or token failure does not throw: the result is `Failure` and `error` is the decoded
reason, so fix the receiver and call `routeFromSvm` again with the same message.

- **Receivers must not decode the sender as an address.** The sender of a Solana message is a 32-byte public key:
  `abi.decode(message.sender, (address))`, which `BasicMessageReceiver` does, reverts. Keep it as `bytes`
  (`SvmMessageReceiver` in `src/test/ccip/` records it so).
- **Tokens.** An EVM -> Solana send puts the token in the lane's escrow. A Solana -> EVM message releases the token from
  that escrow, scaled from the Solana mint's decimals (`extraData`) to the EVM token's, so 1.5e9 of a 9-decimal mint
  release 1.5e18 of CCIP-BnM. A message that releases more than the lane holds fails with `InsufficientEscrow`; to give
  a test a balance Solana-first, transfer the token to the lane.
- **`error`.** The lane keeps 132 bytes of a failure's revert data, as the OffRamp does, which cuts off a receiver's
  reason. `routeFromSvm` therefore runs the receiver's call again (without tokens) to read it, and reports for example
  `receiver reverted: SvmMessageReceiver: told to revert`; other lane errors come as `InsufficientEscrow(token, held, needed)`.
  A receiver that reverts with no data, which is what running out of gas looks like, is reported as such with the
  message's `gasLimit`. On a success, `gasUsed` is the gas the receiver used, from the router's `MsgExecuted` event.

### routeAll

```ts
const receipt = await (await pingPong.start(0)).wait();
const { deliveries, complete } = await routeAll(svm, {
  lane,
  fromBlock: receipt.blockNumber,                 // required, see below
  afterSignature: await newestRouterSignature(),  // optional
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

`test/smoke/svm/RouteFromSvm.test.ts` plays a ping-pong this way: `SvmPingPong` (`src/test/ccip/`) sends `count + 1` to
the example receiver program on every message from Solana until `maxCount`, and the hook replies from a wallet.

## When a message fails

A message that fails returns `state: "Failure"` and an `error` that says what happened, and nothing else changes on
Solana: a failed transaction rolls back. `FailureTable.test.ts` runs every Solana row below on both versions.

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
| EVM receiver runs out of gas (Solana to EVM) | `routeFromSvm` | `receiver ran out of gas or reverted without data (gas limit N)` | Send again with a higher `gasLimit` |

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
- A message that already succeeded is not executed again: the result is `Success` with `alreadyExecuted: true`.
- `routeAll` never retries a failure; retry it yourself once it is fixed.
- Solana -> EVM: call `routeFromSvm` again with the same message (see "Routing both ways").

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
  - 1.6 lane (`setSvmLaneVersion(1)`): the Router 1.2, OnRamp 1.6.0 and FeeQuoter 2.0.0 checks of the live mainnet
    Ethereum -> Solana lane, in its order and with its errors: 1,400,000 compute units, 1,280 bytes (payload plus 32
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
