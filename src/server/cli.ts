#!/usr/bin/env node
// OpenDive CLI: serve | run | demo | doctor | mcp

import { execFileSync } from "node:child_process";
import path from "node:path";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import { DesktopSession } from "../core/session.js";
import type { ExecutionMode, PlatformName } from "../core/types.js";
import { discoverProviderCatalog, resolveProvider } from "../providers/index.js";
import { startOpenDiveServer } from "./index.js";

function getArg(args: string[], flag: string, fallback?: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

function checkCmd(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const [, , cmd = "serve", ...args] = process.argv;

  if (cmd === "doctor") {
    console.log("OpenDive Doctor");
    console.log("───────────────");
    console.log(`OS Platform : ${process.platform} (${process.arch})`);
    console.log(`Node.js     : ${process.version}`);
    console.log(`X11 xdotool : ${checkCmd("xdotool") ? "available" : "not installed (sandbox works everywhere)"}`);
    console.log(`scrot       : ${checkCmd("scrot") ? "available" : "not installed"}`);
    console.log("\nDiscovered Model Sources:");
    const catalog = await discoverProviderCatalog();
    for (const src of catalog.sources) {
      console.log(`  [${src.status.toUpperCase()}] ${src.label} — ${src.statusDetail}`);
      for (const p of src.models.slice(0, 6)) {
        console.log(`    [${p.configured ? "✓" : " "}] ${p.spec.padEnd(42)} ${p.label}`);
      }
      if (src.models.length > 6) {
        console.log(`    ... and ${src.models.length - 6} more`);
      }
    }
    return;
  }

  if (cmd === "demo" || cmd === "run") {
    const prompt = getArg(args, "--text") ?? "Remove the duplicate charges";
    const provider = getArg(args, "--provider", "demo:opendive")!;
    const mode = (getArg(args, "--mode", cmd === "demo" ? "drive" : "dry-run") as ExecutionMode) ?? "drive";
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec),
      settings: { provider, mode }
    });
    await session.bootstrap();
    console.log(`OpenDive [${mode}] (${provider}) -> "${prompt}"\n`);
    const res = await session.submitPrompt(prompt, "text");
    for (const r of res.results) {
      const icon = r.ok ? (r.skipped ? "○" : "✓") : "✗";
      console.log(`  ${icon} [${r.durationMs.toFixed(1)}ms] ${r.raw}${r.reason ? ` (${r.reason})` : ""}`);
    }
    const summary = session.getProfiler().getSummary();
    console.log(
      `\nSix-Clock Summary: ${summary.sampleCount} cmds · avg=${summary.avgTotalMs}ms · p95=${summary.p95TotalMs}ms · rate=${summary.actionsPerMinute} cmds/min`
    );
    return;
  }

  if (cmd === "serve") {
    const port = Number(getArg(args, "--port", "8765"));
    const host = getArg(args, "--host", "127.0.0.1")!;
    const platform = (getArg(args, "--platform", "sandbox") as PlatformName) ?? "sandbox";
    const provider =
      getArg(args, "--provider") ??
      process.env.OPENDIVE_PROVIDER ??
      process.env.SKYDIVE_PROVIDER ??
      (platform === "macos" && process.env.OPENAI_API_KEY
        ? "openai:gpt-4o"
        : undefined);
    const staticDir = getArg(args, "--static");
    const persistPath = getArg(args, "--db") ?? path.join(process.cwd(), ".opendive-state.json");

    const srv = await startOpenDiveServer({
      port,
      host,
      platform,
      provider,
      staticDir,
      persistPath
    });
    console.log(`OpenDive Realtime Server listening on ${srv.url}`);
    console.log(`  WebSocket /realtime/od : ${srv.wsUrl}`);
    if (srv.settingsSocketPath) {
      console.log(`  Settings Unix Socket   : ${srv.settingsSocketPath}`);
    }
    console.log(`  Platform Adapter       : ${platform}`);
    console.log(`  Active Provider        : ${srv.session.getSettings().provider}`);

    process.on("uncaughtException", (err) => {
      console.error("[opendive] uncaughtException (kept alive):", err);
    });
    process.on("unhandledRejection", (reason) => {
      console.error("[opendive] unhandledRejection (kept alive):", reason);
    });

    const shutdown = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  console.error(`Unknown command: ${cmd}. Use serve | run | demo | doctor | mcp`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
