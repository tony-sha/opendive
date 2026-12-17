// Client Theme Resolution, Zero-FOUC Storage Sync, and macOS/OS Color-Scheme Listener

import { normalizeTheme, type OpenDiveTheme, type ResolvedOpenDiveTheme } from "../core/types";

export const THEME_STORAGE_KEY = "opendive.theme.v1";

export function prefersSystemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(pref: OpenDiveTheme | undefined): ResolvedOpenDiveTheme {
  const mode = normalizeTheme(pref, "light");
  if (mode === "system") {
    return prefersSystemDark() ? "dark" : "light";
  }
  return mode;
}

export function getInitialTheme(): OpenDiveTheme {
  if (typeof window === "undefined") return "light";
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return normalizeTheme(saved, "light");
  } catch {
    return "light";
  }
}

export function saveThemePreference(pref: OpenDiveTheme): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, normalizeTheme(pref, "light"));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function applyThemeToDocument(pref: OpenDiveTheme | undefined): ResolvedOpenDiveTheme {
  const mode = normalizeTheme(pref, "light");
  const resolved = resolveTheme(mode);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeMode = mode;
    document.documentElement.style.colorScheme = resolved;
  }
  return resolved;
}

export function nextCycleTheme(current: OpenDiveTheme | undefined): OpenDiveTheme {
  const mode = normalizeTheme(current, "light");
  if (mode === "light") return "dark";
  if (mode === "dark") return "system";
  return "light";
}

export function subscribeSystemTheme(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = () => onChange();
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }
  if (typeof mq.addListener === "function") {
    mq.addListener(handler);
    return () => mq.removeListener(handler);
  }
  return () => {};
}
