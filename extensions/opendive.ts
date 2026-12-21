import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.resolve(thisDir, "../dist-server/pi/extension.js");
const srcEntry = path.resolve(thisDir, "../src/pi/extension.ts");

function resolveEntryPath(): string {
  if (fs.existsSync(distEntry)) return distEntry;
  if (fs.existsSync(srcEntry)) return srcEntry;
  throw new Error(
    `OpenDive Pi extension entry not found. Checked "${distEntry}" and "${srcEntry}".`
  );
}

type ExtensionFactory = (pi: unknown) => unknown;

export default async function loadOpenDiveExtension(pi: unknown): Promise<unknown> {
  const target = resolveEntryPath();
  const mod = (await import(pathToFileURL(target).href)) as {
    default?: ExtensionFactory | { default?: ExtensionFactory };
  };
  const factory =
    typeof mod?.default === "function"
      ? mod.default
      : typeof mod?.default?.default === "function"
        ? mod.default.default
        : undefined;
  if (!factory) {
    throw new Error(`OpenDive Pi extension at "${target}" does not export a default factory function.`);
  }
  return await factory(pi);
}
