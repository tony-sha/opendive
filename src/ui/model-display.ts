import type { UILanguage } from "./i18n";

export function formatCleanDisplayModelName(rawSpec: string): string {
  let stripped = String(rawSpec ?? "").trim();
  if (!stripped) return "";
  const prefixes = [
    "magpie:",
    "custom:",
    "openai:",
    "anthropic:",
    "gemini:",
    "deepseek:",
    "codex/",
    "deepseek/",
    "auto/",
    "openai/",
    "anthropic/",
    "google/",
    "gemini/"
  ];
  let changed = true;
  while (changed) {
    changed = false;
    const lower = stripped.toLowerCase();
    for (const p of prefixes) {
      if (lower.startsWith(p)) {
        stripped = stripped.slice(p.length);
        changed = true;
      }
    }
  }
  const slashIdx = stripped.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < stripped.length) {
    stripped = stripped.slice(slashIdx + 1);
  }
  const lower = stripped.toLowerCase();
  if (lower.startsWith("gpt-6.1-sol")) return "GPT-6.1-Sol";
  if (lower.startsWith("gpt-6.1-terra")) return "GPT-6.1-Terra";
  if (lower.startsWith("gpt-4o-realtime") || lower === "gpt-realtime") return "GPT-Realtime";
  if (lower === "gpt-4o") return "GPT-4o";
  if (lower.startsWith("deepseek-v4.1-flash")) return "DeepSeek-V4.1-Flash";
  if (lower.startsWith("qwen3.8-omni")) return "Qwen3.8-Omni";
  if (lower.startsWith("qwen-omni")) return "Qwen-Omni";
  if (lower === "gemini-2.5-flash") return "Gemini-2.5-Flash";
  if (lower.startsWith("gemini-2.5-flash-live")) return "Gemini-Live";
  if (lower.startsWith("claude-sonnet-4")) return "Claude-Sonnet-4";
  if (lower.endsWith("-standard")) stripped = stripped.slice(0, -"-standard".length);
  return stripped
    .replace(/^gpt-/i, "GPT-")
    .replace(/^deepseek-/i, "DeepSeek-")
    .replace(/^claude-/i, "Claude-")
    .replace(/^gemini-/i, "Gemini-")
    .replace(/^qwen/i, "Qwen");
}

/**
 * Formats model IDs in evaluation leaderboards & scene routing profiles into clean bilingual labels
 * (turning `demo:fast` / `demo:balanced` / `demo:accurate` into user-friendly baseline labels).
 */
export function formatLeaderboardModelName(rawModel: string, lang: UILanguage): string {
  const trimmed = String(rawModel ?? "").trim();
  const lower = trimmed.toLowerCase();
  const isZh = lang !== "en-US";
  if (lower === "demo:balanced") {
    return isZh ? "离线基准 · 均衡档" : "Offline Baseline · Balanced";
  }
  if (lower === "demo:fast") {
    return isZh ? "离线基准 · 极速档" : "Offline Baseline · Fast";
  }
  if (lower === "demo:accurate") {
    return isZh ? "离线基准 · 高精度档" : "Offline Baseline · Accurate";
  }
  if (lower === "demo:opendive") {
    return isZh ? "离线基准 · 默认档" : "Offline Baseline · Default";
  }
  return formatCleanDisplayModelName(trimmed) || trimmed;
}
