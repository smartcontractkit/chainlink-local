import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unsupportedPlatformMessage } from "../../../scripts/svm/platform.ts";

describe("unsupportedPlatformMessage", () => {
  it("accepts macOS arm64 and x64 and Linux x64 with glibc", () => {
    assert.equal(unsupportedPlatformMessage("darwin", "arm64", undefined), undefined);
    assert.equal(unsupportedPlatformMessage("darwin", "x64", undefined), undefined);
    assert.equal(unsupportedPlatformMessage("linux", "x64", "2.35"), undefined);
  });

  it("rejects Windows, Linux arm64 and other machines, naming platform and arch", () => {
    assert.equal(
      unsupportedPlatformMessage("win32", "x64", undefined),
      "@chainlink/local/svm runs on macOS (arm64, x64) and Linux x64 (glibc), where the Surfpool validator ships a native build. This machine is win32-x64.",
    );
    assert.match(unsupportedPlatformMessage("linux", "arm64", "2.35")!, /This machine is linux-arm64\.$/);
  });

  it("rejects Linux x64 on musl", () => {
    assert.match(unsupportedPlatformMessage("linux", "x64", undefined)!, /This machine is linux-x64 \(musl\)\.$/);
  });
});
