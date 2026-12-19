import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "darwin")(
  "Native macOS Live status ordering and PCM capture ownership regression",
  () => {
    it("executes Swift ordering and synthetic PCM self-tests without capturing the screen or microphone", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-live-order-"));
      const binary = path.join(tmpDir, "live-status-order-selftest");
      try {
        const compile = spawnSync(
          "xcrun",
          [
            "swiftc",
            "-D",
            "DEBUG",
            path.resolve("native/macos/OpenDiveMacApp.swift"),
            "-framework",
            "AppKit",
            "-framework",
            "AVFoundation",
            "-framework",
            "Speech",
            "-framework",
            "CoreGraphics",
            "-framework",
            "ApplicationServices",
            "-framework",
            "Carbon",
            "-framework",
            "Security",
            "-o",
            binary
          ],
          { encoding: "utf8", timeout: 90_000 }
        );
        expect(compile.status, compile.stderr).toBe(0);

        const run = spawnSync(binary, ["--self-test-live-status-order"], {
          encoding: "utf8",
          timeout: 30_000
        });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toContain("LIVE_STATUS_ORDER_SELFTEST_OK");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 120_000);
  }
);
