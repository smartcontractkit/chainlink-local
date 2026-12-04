import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { ARTIFACTS, BUNDLES, ENV_ARTIFACTS, ENV_ARTIFACTS_1_6, ENV_OFFLINE, resolveArtifacts } from "../../../scripts/svm/artifacts.ts";

describe("resolveArtifacts", () => {
  let cacheDir: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "svm-artifacts-"));
    delete process.env[ENV_ARTIFACTS];
    delete process.env[ENV_ARTIFACTS_1_6];
    delete process.env[ENV_OFFLINE];
  });

  afterEach(() => {
    mock.restoreAll();
    process.env = { ...savedEnv };
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("uses the cache and makes no download on a hit", async () => {
    const bundle = path.join(cacheDir, ARTIFACTS.release.replace("/", "-"));
    fs.mkdirSync(path.join(bundle, "target", "deploy"), { recursive: true });
    fs.mkdirSync(path.join(bundle, "target", "idl"), { recursive: true });
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called");
    });

    assert.equal(await resolveArtifacts({ cacheDir }), bundle);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("rejects a download whose sha256 is wrong, and extracts nothing", async () => {
    mock.method(globalThis, "fetch", async () => new Response(Buffer.from("not the real tarball")));

    await assert.rejects(resolveArtifacts({ cacheDir }), /Digest mismatch.*expected sha256 [0-9a-f]{64}, got [0-9a-f]{64}/s);
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  });

  it("fails a cold cache in offline mode with instructions, without downloading", async () => {
    process.env[ENV_OFFLINE] = "1";
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called");
    });

    await assert.rejects(resolveArtifacts({ cacheDir }), (error: Error) => {
      assert.match(error.message, new RegExp(ENV_OFFLINE));
      assert.match(error.message, new RegExp(ENV_ARTIFACTS));
      return true;
    });
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("honours the override variable and skips the cache and the network", async () => {
    const extracted = path.join(cacheDir, "mine");
    fs.mkdirSync(path.join(extracted, "target", "deploy"), { recursive: true });
    fs.mkdirSync(path.join(extracted, "target", "idl"), { recursive: true });
    process.env[ENV_ARTIFACTS] = extracted;
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called");
    });

    assert.equal(await resolveArtifacts({ cacheDir: path.join(cacheDir, "unused") }), extracted);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("rejects an override that is not a bundle", async () => {
    process.env[ENV_ARTIFACTS] = cacheDir;
    await assert.rejects(resolveArtifacts(), /does not contain target\/deploy/);
  });

  it("pins one release per CCIP version and keeps 2.0 as the default", () => {
    assert.equal(ARTIFACTS, BUNDLES["2.0"]);
    assert.equal(BUNDLES["2.0"].release, "contracts/v2.1.0");
    assert.equal(BUNDLES["1.6"].release, "solana-v1.6.4");
    assert.notEqual(BUNDLES["1.6"].sha256, BUNDLES["2.0"].sha256);
  });

  it("caches each version in its own directory", async () => {
    for (const bundle of [BUNDLES["2.0"], BUNDLES["1.6"]]) {
      const dir = path.join(cacheDir, bundle.release.replace("/", "-"));
      fs.mkdirSync(path.join(dir, "target", "deploy"), { recursive: true });
      fs.mkdirSync(path.join(dir, "target", "idl"), { recursive: true });
    }
    assert.equal(await resolveArtifacts({ cacheDir, ccipVersion: "1.6" }), path.join(cacheDir, "solana-v1.6.4"));
    assert.equal(await resolveArtifacts({ cacheDir }), path.join(cacheDir, "contracts-v2.1.0"));
  });

  it("checks a 1.6 download against the 1.6 digest and names the 1.6 override in the offline error", async () => {
    mock.method(globalThis, "fetch", async () => new Response(Buffer.from("not the real tarball")));
    await assert.rejects(resolveArtifacts({ cacheDir, ccipVersion: "1.6" }), /Digest mismatch.*chainlink-ccip\/releases.*expected sha256 d6305e9d/s);

    process.env[ENV_OFFLINE] = "1";
    await assert.rejects(resolveArtifacts({ cacheDir, ccipVersion: "1.6" }), new RegExp(ENV_ARTIFACTS_1_6));
  });

  it("applies each override variable to its own version only", async () => {
    const extracted = path.join(cacheDir, "mine");
    fs.mkdirSync(path.join(extracted, "target", "deploy"), { recursive: true });
    fs.mkdirSync(path.join(extracted, "target", "idl"), { recursive: true });
    process.env[ENV_ARTIFACTS_1_6] = extracted;
    assert.equal(await resolveArtifacts({ cacheDir, ccipVersion: "1.6" }), extracted);

    mock.method(globalThis, "fetch", async () => new Response(Buffer.from("not the real tarball")));
    await assert.rejects(resolveArtifacts({ cacheDir }), /Digest mismatch/);
  });
  it("names version, URL, cause and every remedy when the network fails", async () => {
    mock.method(globalThis, "fetch", async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND github.com") });
    });

    await assert.rejects(resolveArtifacts({ cacheDir }), (error: Error) => {
      assert.ok(error.message.includes(BUNDLES["2.0"].release));
      assert.ok(error.message.includes(BUNDLES["2.0"].url));
      assert.match(error.message, /fetch failed \(getaddrinfo ENOTFOUND github\.com\)/);
      for (const remedy of [ENV_ARTIFACTS, ENV_ARTIFACTS_1_6, ENV_OFFLINE, "NODE_USE_ENV_PROXY=1", "HTTPS_PROXY"]) {
        assert.ok(error.message.includes(remedy), `missing ${remedy}`);
      }
      return true;
    });
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  });

  it("reports a non-2xx answer with its status and the same remedies, naming the 1.6 override for 1.6", async () => {
    mock.method(globalThis, "fetch", async () => new Response("nope", { status: 404, statusText: "Not Found" }));

    await assert.rejects(resolveArtifacts({ cacheDir, ccipVersion: "1.6" }), (error: Error) => {
      assert.ok(error.message.includes(BUNDLES["1.6"].url));
      assert.match(error.message, /HTTP 404 Not Found/);
      assert.match(error.message, new RegExp(`set ${ENV_ARTIFACTS_1_6} to the extracted directory`));
      assert.ok(error.message.includes("NODE_USE_ENV_PROXY=1"));
      return true;
    });
  });

  it("gives fetch a 120 s timeout signal", async () => {
    const fetchMock = mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      assert.ok(init?.signal instanceof AbortSignal);
      return new Response("nope", { status: 500 });
    });
    await assert.rejects(resolveArtifacts({ cacheDir }), /HTTP 500/);
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it("keeps a complete bundle another process installed while this one downloaded", async () => {
    // A real, tiny bundle whose digest is swapped in for the pin, so the whole download -> extract path runs.
    const src = path.join(cacheDir, "src");
    fs.mkdirSync(path.join(src, "target", "deploy"), { recursive: true });
    fs.mkdirSync(path.join(src, "target", "idl"), { recursive: true });
    const tarballPath = path.join(cacheDir, "artifacts.tar.gz");
    execFileSync("tar", ["-czf", tarballPath, "-C", src, "target"]);
    const tarball = fs.readFileSync(tarballPath);
    const pinned = BUNDLES["2.0"] as { sha256: string };
    const originalDigest = pinned.sha256;
    pinned.sha256 = createHash("sha256").update(tarball).digest("hex");

    const cache = path.join(cacheDir, "cache");
    const bundleDir = path.join(cache, "contracts-v2.1.0");
    mock.method(globalThis, "fetch", async () => {
      // The "other process" finishes first and is already using its bundle.
      fs.mkdirSync(path.join(bundleDir, "target", "deploy"), { recursive: true });
      fs.mkdirSync(path.join(bundleDir, "target", "idl"), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, "in-use"), "x");
      return new Response(tarball);
    });

    try {
      assert.equal(await resolveArtifacts({ cacheDir: cache }), bundleDir);
      assert.ok(fs.existsSync(path.join(bundleDir, "in-use")), "the existing bundle was deleted");
      assert.deepEqual(fs.readdirSync(cache), ["contracts-v2.1.0"], "staging copy left behind");
    } finally {
      pinned.sha256 = originalDigest;
    }
  });

  it("replaces an incomplete leftover in the cache with the fresh download", async () => {
    const src = path.join(cacheDir, "src");
    fs.mkdirSync(path.join(src, "target", "deploy"), { recursive: true });
    fs.mkdirSync(path.join(src, "target", "idl"), { recursive: true });
    fs.writeFileSync(path.join(src, "target", "deploy", "fresh"), "x");
    const tarballPath = path.join(cacheDir, "artifacts.tar.gz");
    execFileSync("tar", ["-czf", tarballPath, "-C", src, "target"]);
    const tarball = fs.readFileSync(tarballPath);
    const pinned = BUNDLES["2.0"] as { sha256: string };
    const originalDigest = pinned.sha256;
    pinned.sha256 = createHash("sha256").update(tarball).digest("hex");

    const cache = path.join(cacheDir, "cache");
    const bundleDir = path.join(cache, "contracts-v2.1.0");
    // An interrupted copy: the folder exists but is not a bundle (no target/idl).
    fs.mkdirSync(path.join(bundleDir, "target", "deploy"), { recursive: true });
    mock.method(globalThis, "fetch", async () => new Response(tarball));

    try {
      assert.equal(await resolveArtifacts({ cacheDir: cache }), bundleDir);
      assert.ok(fs.existsSync(path.join(bundleDir, "target", "deploy", "fresh")), "the leftover was not replaced");
      assert.deepEqual(fs.readdirSync(cache), ["contracts-v2.1.0"], "staging copy left behind");
    } finally {
      pinned.sha256 = originalDigest;
    }
  });
});
