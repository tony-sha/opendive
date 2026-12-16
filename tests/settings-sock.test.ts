import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync, resolveSafeTmpDir } from "../src/core/tmpdir.js";
import { resolveProvider } from "../src/providers/index.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";
import { OpenDiveSettingsSocketServer } from "../src/server/settings-sock.js";

let sockServer: OpenDiveSettingsSocketServer | null = null;
let httpServer: RunningOpenDiveServer | null = null;
const originalTmpDir = process.env.TMPDIR;
const createdPaths: string[] = [];

afterEach(async () => {
  if (originalTmpDir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = originalTmpDir;
  }
  if (sockServer) {
    await sockServer.close();
    sockServer = null;
  }
  if (httpServer) {
    await httpServer.close();
    httpServer = null;
  }
  while (createdPaths.length > 0) {
    const p = createdPaths.pop()!;
    fs.rmSync(p, { recursive: true, force: true });
  }
});

describe("Authentic Unix Settings Socket (/tmp/opendive-*/settings.sock)", () => {
  it("rejects wrong auth tokens and syncs settings over NDJSON with valid 32-byte hex token", async () => {
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    sockServer = new OpenDiveSettingsSocketServer(session);
    const { socketPath, authToken } = await sockServer.start();
    expect(authToken).toHaveLength(64); // 32 random bytes hex

    // 1. Invalid token should close connection immediately
    await new Promise<void>((resolve) => {
      const badClient = net.createConnection(socketPath, () => {
        badClient.write("wrong_token\n");
      });
      badClient.once("close", () => resolve());
    });

    // 2. Valid token receives sections and allows live setting mutation
    const client = net.createConnection(socketPath);
    const rl = readline.createInterface({ input: client });

    const lines: Array<Record<string, unknown>> = [];
    const nextLine = () =>
      new Promise<Record<string, unknown>>((resolve) => {
        rl.once("line", (l) => {
          const parsed = JSON.parse(l) as Record<string, unknown>;
          lines.push(parsed);
          resolve(parsed);
        });
      });

    client.write(`${authToken}\n`);
    const initial = await nextLine();
    expect(initial.settingsReady).toBe(true);
    expect(Array.isArray(initial.sections)).toBe(true);

    client.write(
      JSON.stringify({ sequence: 42, setControl: { id: "modelSpeed", value: "Default" } }) + "\n"
    );
    const updated = await nextLine();
    expect(updated.sequence).toBe(42);
    expect(session.getSettings().modelSpeed).toBe("Default");

    client.destroy();
  });

  it("falls back to /tmp and starts settings socket + server when TMPDIR points to a deleted /oacp- directory", async () => {
    process.env.TMPDIR = "/tmp/oacp-501/deleted-session/run-missing";
    const resolved = resolveSafeTmpDir();
    expect(resolved).toBe("/tmp");

    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    sockServer = new OpenDiveSettingsSocketServer(session);
    const { socketPath, authToken } = await sockServer.start();
    expect(socketPath.startsWith("/tmp/opendive-")).toBe(true);
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(authToken).toHaveLength(64);

    await sockServer.close();
    sockServer = null;

    httpServer = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath: null,
      enableSettingsSocket: true
    });
    expect(httpServer.settingsSocketPath?.startsWith("/tmp/opendive-")).toBe(true);
    const healthRes = await fetch(`${httpServer.url}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; settingsSocketPath?: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.settingsSocketPath).toBe(httpServer.settingsSocketPath);
  });

  it("falls back to /tmp when TMPDIR points to an existing non-directory file or /oacp- dir", () => {
    const tmpFile = path.join(makeSafeTempDirSync("opendive-tmpdir-file-"), "not-a-dir");
    createdPaths.push(path.dirname(tmpFile));
    fs.writeFileSync(tmpFile, "x");

    process.env.TMPDIR = tmpFile;
    expect(resolveSafeTmpDir()).toBe("/tmp");

    const oacpExisting = "/tmp/oacp-test-ephemeral-dir";
    fs.mkdirSync(oacpExisting, { recursive: true });
    createdPaths.push(oacpExisting);
    process.env.TMPDIR = oacpExisting;
    expect(resolveSafeTmpDir()).toBe("/tmp");
  });
});
