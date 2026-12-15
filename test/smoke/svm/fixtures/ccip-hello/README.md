# ccip_hello test program

An Anchor program that receives CCIP messages (`ccip_receive`) and sends them through the CCIP Router by CPI
(`send_to_evm`), for `test/smoke/svm/AnchorProgram.test.ts`. `ccip_hello.so` and `ccip_hello.json` (its IDL) are built
from `src/lib.rs` with Anchor 1.1.2 and Solana 3.1.14. The test reads the program id from the IDL.

To rebuild: `anchor init ccip-hello`, replace `programs/ccip-hello/src/lib.rs` with `src/lib.rs`, run
`anchor keys sync` (it sets `declare_id!` to the new project's key) and `anchor build`, then copy
`target/deploy/ccip_hello.so` and `target/idl/ccip_hello.json` here.
