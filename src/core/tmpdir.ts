import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SafeTmpDirOptions {
  /**
   * Optional maximum path length on POSIX (e.g., 50 for AF_UNIX sun_path safety).
   * If `os.tmpdir()` exceeds this length on non-Windows platforms, falls back to `/tmp`.
   */
  maxLength?: number;
}

function isWritableDirectory(dirPath: string): boolean {
  if (!dirPath) return false;
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function fallbackTmpRoot(): string {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    return path.join(systemRoot, "Temp");
  }
  return "/tmp";
}

/**
 * Returns a verified, writable temporary directory.
 * Prefers `os.tmpdir()` when it exists, is writable, and satisfies `maxLength`
 * (and is not an ephemeral `/oacp-` dir that may vanish); otherwise falls back to
 * `/tmp` (creating it recursively if needed).
 */
export function resolveSafeTmpDir(options: SafeTmpDirOptions = {}): string {
  const sysTmp = os.tmpdir().trim();
  const maxLength = options.maxLength;
  const isEphemeralAgentTmp = process.platform !== "win32" && sysTmp.includes("/oacp-");
  const exceedsLimit =
    process.platform !== "win32" && typeof maxLength === "number" && sysTmp.length > maxLength;

  if (!isEphemeralAgentTmp && !exceedsLimit && isWritableDirectory(sysTmp)) {
    return sysTmp;
  }

  const fallback = fallbackTmpRoot();
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

/**
 * Creates a unique temporary directory under a verified writable base directory.
 * Guarantees parent directory existence and retries against `/tmp` if `mkdtempSync`
 * encounters ENOENT/EACCES due to transient parent cleanup.
 */
export function makeSafeTempDirSync(prefix: string, options: SafeTmpDirOptions = {}): string {
  const base = resolveSafeTmpDir(options);
  try {
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const fallback = fallbackTmpRoot();
    if ((code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") && base !== fallback) {
      fs.mkdirSync(fallback, { recursive: true });
      return fs.mkdtempSync(path.join(fallback, prefix));
    }
    throw err;
  }
}
