# ccip_hello test program

An Anchor program that receives CCIP messages (`ccip_receive`) and sends them through the CCIP Router by CPI
(`send_to_evm`), for `test/smoke/svm/AnchorProgram.test.ts`. `ccip_hello.so` and `ccip_hello.json` (its IDL) are built
from `src/lib.rs` with Anchor 1.1.2 and Solana 3.1.14. The test reads the program id from the IDL.

To rebuild:

```bash
anchor init ccip-hello --no-git --no-install && cd ccip-hello
rm -rf programs/ccip-hello/src/instructions programs/ccip-hello/src/instructions.rs programs/ccip-hello/src/constants.rs programs/ccip-hello/src/error.rs programs/ccip-hello/src/state.rs programs/ccip-hello/tests
sed -i.bak '/^\[dev-dependencies\]/,/^$/d' programs/ccip-hello/Cargo.toml && rm programs/ccip-hello/Cargo.toml.bak
cp <this folder>/src/lib.rs programs/ccip-hello/src/lib.rs
anchor keys sync && anchor build
```

The `rm` and `sed` remove the template's files and its Rust tests, which no longer compile once `lib.rs` is replaced
(`anchor build` compiles them to generate the IDL). `anchor keys sync` sets `declare_id!` to the new project's key.
Then copy `target/deploy/ccip_hello.so` and `target/idl/ccip_hello.json` here.
