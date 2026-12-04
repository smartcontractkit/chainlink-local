// Platform check for `@chainlink/local/svm`. Kept apart from index.ts so it can be unit-tested without loading the
// Solana libraries.

/**
 * Returns an error message when the Surfpool validator has no native build for this machine, otherwise undefined.
 * Surfpool ships binaries for macOS (arm64, x64) and Linux x64 with glibc only.
 *
 * @param glibcVersion `process.report.getReport().header.glibcVersionRuntime`; undefined on musl and on non-Linux.
 */
export function unsupportedPlatformMessage(platform: string, arch: string, glibcVersion: string | undefined): string | undefined {
  const isMusl = platform === "linux" && glibcVersion === undefined;
  const supported = (platform === "darwin" && (arch === "arm64" || arch === "x64")) || (platform === "linux" && arch === "x64" && !isMusl);
  if (supported) return undefined;
  return (
    `@chainlink/local/svm runs on macOS (arm64, x64) and Linux x64 (glibc), where the Surfpool validator ships a native build. ` +
    `This machine is ${platform}-${arch}${isMusl ? " (musl)" : ""}.`
  );
}

/** Throws the message above for the machine this process runs on. */
export function assertSupportedPlatform(): void {
  // Only Linux needs the report (glibc or musl); building it elsewhere would only slow the import.
  const glibcVersion =
    process.platform === "linux"
      ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime
      : undefined;
  const message = unsupportedPlatformMessage(process.platform, process.arch, glibcVersion);
  if (message) throw new Error(message);
}
