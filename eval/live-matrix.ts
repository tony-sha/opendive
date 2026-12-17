#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runLiveMatrixCliMain } from "../src/core/eval/live-matrix.js";

export * from "../src/core/eval/live-matrix.js";

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runLiveMatrixCliMain().catch((err) => {
    console.error("[eval/live-matrix] Fatal error:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
