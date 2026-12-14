import { configVariable, defineConfig } from "hardhat/config";
import hardhatEthers from "@nomicfoundation/hardhat-ethers";
import * as dotenv from "dotenv";

dotenv.config();

// Forked networks used by the JavaScript fork helper tests (`npm run hardhat-test-js`). RPC URLs are only read from the
// environment when a network is connected to.
const fork = (chainId: number, rpcUrlVariable: string) => ({
  type: "edr-simulated" as const,
  chainType: "generic" as const,
  chainId,
  forking: { url: configVariable(rpcUrlVariable) },
});

export default defineConfig({
  plugins: [hardhatEthers],
  solidity: {
    compilers: [
      {
        version: "0.8.24",
        settings: {
          evmVersion: "cancun"
        },
      }
    ]
  },
  networks: {
    sepoliaFork: fork(11155111, "ETHEREUM_SEPOLIA_RPC_URL"),
    ethereumMainnetFork: fork(1, "ETHEREUM_MAINNET_RPC_URL"),
    arbitrumSepoliaFork: fork(421614, "ARBITRUM_SEPOLIA_RPC_URL"),
    baseSepoliaFork: fork(84532, "BASE_SEPOLIA_RPC_URL"),
    bnbTestnetFork: fork(97, "BNB_TESTNET_RPC_URL"),
    arbitrumMainnetFork: fork(42161, "ARBITRUM_MAINNET_RPC_URL"),
    baseMainnetFork: fork(8453, "BASE_MAINNET_RPC_URL"),
    bnbMainnetFork: fork(56, "BNB_MAINNET_RPC_URL"),
    fujiFork: fork(43113, "AVALANCHE_FUJI_RPC_URL"),
  },
  paths: {
    sources: "./src",
  },
  docgen: {
    pages: "files",
    pageExtension: ".mdx",
    exclude: ["test", "vendor"],
    outputDir: "api_reference/solidity",
  },
});
