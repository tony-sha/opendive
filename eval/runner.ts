#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runEvalCliMain } from "../src/core/eval/runner.js";

export * from "../src/core/eval/runner.js";

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runEvalCliMain().catch((err) => {
    console.error("[eval/runner] Fatal error:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
