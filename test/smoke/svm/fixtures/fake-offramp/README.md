# fake_offramp test program

A test-only attacker for `test/smoke/svm/AnchorProgram.test.ts`: an "OffRamp" the CCIP Router never allowed. Any
program can sign its own `["external_execution_config", receiver]` PDA, so it passes a receiver's signer check; the
test shows that `ccip_hello`'s `allowed_offramp` check refuses it. Built from `src/lib.rs` with Anchor 1.1.2 and
Solana 3.1.14, the same way as `../ccip-hello` (with `fake-offramp` in place of `ccip-hello`).
