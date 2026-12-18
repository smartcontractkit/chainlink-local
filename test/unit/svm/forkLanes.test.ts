import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { SEEDS, pda, selectorSeed } from "../../../scripts/svm/constants.ts";
import { readLanes } from "../../../scripts/svm/fork.ts";
import { CCIP_PROGRAMS, CCIP_PROGRAMS_1_6 } from "../../../scripts/svm/programs.ts";

const chain = { chain: "Test chain", selector: 1234567890123456789n };
const seed = selectorSeed(chain.selector);
const at = (prefix: string, program: string) => pda([Buffer.from(prefix), seed], new PublicKey(program)).toBase58();

/** The accounts `readLanes` reads, by the role they play. */
const ADDRESSES = {
  source: at(SEEDS.sourceChain, CCIP_PROGRAMS.ccip_offramp),
  verifier: at(SEEDS.remoteChain, CCIP_PROGRAMS.committee_verifier),
  source16: at(SEEDS.sourceChain, CCIP_PROGRAMS_1_6.ccip_offramp),
  router: at("dest_chain_state_v2", CCIP_PROGRAMS.ccip_router),
  router16: at("dest_chain_state", CCIP_PROGRAMS.ccip_router),
  feeQuoter: at("dest_chain_v2", CCIP_PROGRAMS.fee_quoter),
  feeQuoter16: at("dest_chain", CCIP_PROGRAMS.fee_quoter),
};
type Role = keyof typeof ADDRESSES;
/** The Anchor account each role decodes as; roles without one are only checked for existence. */
const DECODED_AS: Partial<Record<Role, string>> = {
  source: "sourceChain",
  source16: "sourceChain",
  feeQuoter: "destChainV2",
  feeQuoter16: "destChain",
};

/**
 * Fake account data: the role and its `is_enabled`. The fake coder decodes it and fails if `readLanes` decodes an
 * account as the wrong type, so the test also pins which account gates which version.
 */
const account = (role: Role, isEnabled = true) => ({ data: Buffer.from(JSON.stringify({ role, isEnabled })) });
const coder = {
  coder: {
    accounts: {
      decode(name: string, data: Buffer) {
        const { role, isEnabled } = JSON.parse(data.toString()) as { role: Role; isEnabled: boolean };
        assert.equal(name, DECODED_AS[role], `${role} decoded as ${name}`);
        return { config: { isEnabled } };
      },
    },
  },
};
const programs = { offRamp: coder, feeQuoter: coder };

async function lanes(accounts: Partial<Record<Role, boolean>>, withPrograms16 = true) {
  const byAddress = new Map(Object.entries(accounts).map(([role, isEnabled]) => [ADDRESSES[role as Role], account(role as Role, isEnabled)]));
  const connection = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((key) => byAddress.get(key.toBase58()) ?? null),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [lane] = await readLanes(connection as any, [chain], programs as any, withPrograms16 ? (programs as any) : undefined);
  return { toSolana: lane.toSolana, fromSolana: lane.fromSolana };
}

const BOTH_ROUTER_CONFIGS = { router: true, router16: true };

describe("readLanes", () => {
  it("prefers 2.0 from Solana when both versions are enabled", async () => {
    assert.deepEqual((await lanes({ ...BOTH_ROUTER_CONFIGS, feeQuoter: true, feeQuoter16: true })).fromSolana, ["2.0", "1.6"]);
  });

  it("sends on 1.6 when the 2.0 FeeQuoter config is disabled, though the 2.0 Router config exists", async () => {
    assert.deepEqual((await lanes({ ...BOTH_ROUTER_CONFIGS, feeQuoter: false, feeQuoter16: true })).fromSolana, ["1.6"]);
  });

  it("sends on 2.0 only when the 1.6 FeeQuoter config is disabled", async () => {
    assert.deepEqual((await lanes({ ...BOTH_ROUTER_CONFIGS, feeQuoter: true, feeQuoter16: false })).fromSolana, ["2.0"]);
  });

  it("has no lane from Solana when both FeeQuoter configs are disabled or missing", async () => {
    assert.deepEqual((await lanes({ ...BOTH_ROUTER_CONFIGS, feeQuoter: false, feeQuoter16: false })).fromSolana, []);
    assert.deepEqual((await lanes(BOTH_ROUTER_CONFIGS)).fromSolana, []);
  });

  it("needs the Router config as well as the FeeQuoter config", async () => {
    assert.deepEqual((await lanes({ feeQuoter: true, feeQuoter16: true })).fromSolana, []);
  });

  it("has no 1.6 lane when the cluster has no 1.6 OffRamp", async () => {
    const lane = await lanes({ ...BOTH_ROUTER_CONFIGS, feeQuoter: false, feeQuoter16: true, source16: true }, false);
    assert.deepEqual(lane, { toSolana: [], fromSolana: [] });
  });

  it("reads to Solana from the enabled OffRamp source configs, 2.0 also needing the verifier config", async () => {
    assert.deepEqual((await lanes({ source: true, verifier: true, source16: true })).toSolana, ["2.0", "1.6"]);
    assert.deepEqual((await lanes({ source: false, verifier: true, source16: true })).toSolana, ["1.6"]);
    assert.deepEqual((await lanes({ source: true, source16: false })).toSolana, []);
  });
});
