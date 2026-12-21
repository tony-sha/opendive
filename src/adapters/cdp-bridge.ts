// Chrome / Arc / Edge DevTools Protocol (CDP) Focus-Free DOM Light Channel
// Connects via loopback HTTP (/json/version, /json/list) + `ws` WebSocket to a browser
// launched with `--remote-debugging-port` (default 9222, configurable via OPENDIVE_CDP_PORT).
// Fast 1.5s probe timeout with graceful `{ available: false, fallbackRecommended: true }` fallback.

import { WebSocket } from "ws";
import {
  BACKGROUND_CONTROL_ERROR_CODES,
  type BackgroundControlErrorCode
} from "../core/background-errors.js";
import { PRIVATE_WINDOW_TITLE_PATTERNS } from "../core/safety.js";
import { validateHttpUrl } from "./browser-bridge.js";

export const DEFAULT_CDP_PORT = 9222;
export const DEFAULT_CDP_PROBE_TIMEOUT_MS = 1500;
export const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 5000;
export const DEFAULT_CDP_MAX_BASE64_CHARS = 1_500_000;

export interface CdpWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CdpBridgeOptions {
  port?: number;
  host?: string;
  probeTimeoutMs?: number;
  commandTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (wsUrl: string) => CdpWebSocketLike;
}

export interface CdpStatusResult {
  available: boolean;
  port: number;
  host: string;
  browser?: string;
  protocolVersion?: string;
  userAgent?: string;
  webSocketDebuggerUrl?: string;
  pageCount?: number;
  fallbackRecommended: boolean;
  reason?: string;
}

export interface CdpPageInfo {
  id: string;
  title: string;
  url: string;
  type: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpPagesResult {
  available: boolean;
  port: number;
  pages: CdpPageInfo[];
  fallbackRecommended: boolean;
  error?: string;
}

export interface CdpInteractiveElement {
  index: number;
  tag: string;
  role: string;
  type?: string;
  text: string;
  label?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  selector: string;
  rect: { x: number; y: number; width: number; height: number };
  disabled?: boolean;
}

export interface CdpExtractElementsResult {
  ok: boolean;
  available: boolean;
  pageId: string;
  url?: string;
  title?: string;
  elements: CdpInteractiveElement[];
  fallbackRecommended: boolean;
  error?: string;
}

export interface CdpBatchCommand {
  method: string;
  params?: Record<string, unknown>;
}

export interface CdpActionResult {
  ok: boolean;
  available: boolean;
  pageId: string;
  selector?: string;
  url?: string;
  code?: BackgroundControlErrorCode | string;
  detail?: Record<string, unknown>;
  fallbackRecommended: boolean;
  error?: string;
}

export interface CdpCaptureScreenshotOptions extends CdpBridgeOptions {
  format?: "jpeg" | "png";
  quality?: number;
  maxBase64Chars?: number;
  maxImageEdge?: number;
}

export interface CdpCaptureScreenshotResult {
  ok: boolean;
  available: boolean;
  pageId: string;
  format?: "jpeg" | "png";
  base64?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  scale?: number;
  code?: BackgroundControlErrorCode | string;
  fallbackRecommended: boolean;
  error?: string;
}

export interface CdpScrollParams {
  deltaX?: number;
  deltaY: number;
  x?: number;
  y?: number;
}

export interface CdpPressKeyParams {
  key: string;
  modifiers?: string[] | number;
}

const PRIVILEGED_CDP_URL_SCHEMES = [
  "chrome:",
  "chrome-extension:",
  "devtools:",
  "edge:",
  "about:",
  "file:",
  "view-source:",
  "javascript:",
  "data:"
];

export function isPrivilegedCdpUrl(rawUrl: string): boolean {
  const cleaned = String(rawUrl ?? "").trim().toLowerCase();
  if (!cleaned) return false;
  return PRIVILEGED_CDP_URL_SCHEMES.some((scheme) => cleaned.startsWith(scheme));
}

export function isPrivateCdpTitle(title: string): boolean {
  const cleaned = String(title ?? "").trim();
  if (!cleaned) return false;
  return PRIVATE_WINDOW_TITLE_PATTERNS.some((re) => re.test(cleaned));
}

/**
 * Strictly resolves a CDP page target.
 * In background mode without explicit `pageId`, never silently falls back to `pages[0]`:
 * requires a unique match against the target window title/URL, otherwise fails closed with CDP_TARGET_AMBIGUOUS.
 */
export function resolveCdpPageIdStrict(
  pages: CdpPageInfo[],
  criteria?: {
    pageId?: string;
    title?: string;
    url?: string;
    background?: boolean;
  }
): { ok: true; page: CdpPageInfo } | { ok: false; code: BackgroundControlErrorCode; error: string } {
  const cleanId = criteria?.pageId?.trim();
  if (cleanId) {
    const exact = pages.find((p) => p.id === cleanId);
    if (!exact) {
      return {
        ok: false,
        code: BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS,
        error: `CDP page "${cleanId}" not found`
      };
    }
    return { ok: true, page: exact };
  }

  if (pages.length === 0) {
    return {
      ok: false,
      code: BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS,
      error: "No CDP pages available"
    };
  }

  const targetUrl = criteria?.url?.trim().toLowerCase() ?? "";
  const targetTitle = criteria?.title?.trim().toLowerCase() ?? "";

  if (targetUrl || targetTitle) {
    const matches = pages.filter((p) => {
      if (isPrivilegedCdpUrl(p.url) || isPrivateCdpTitle(p.title)) return false;
      const pUrl = p.url.trim().toLowerCase();
      const pTitle = p.title.trim().toLowerCase();
      if (targetUrl && pUrl === targetUrl) return true;
      if (targetTitle && pTitle === targetTitle) return true;
      if (targetTitle && pTitle && (targetTitle.includes(pTitle) || pTitle.includes(targetTitle))) {
        return true;
      }
      return false;
    });
    if (matches.length === 1) {
      return { ok: true, page: matches[0]! };
    }
    return {
      ok: false,
      code: BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS,
      error:
        matches.length === 0
          ? "No CDP page uniquely matched the target window"
          : `Multiple CDP pages (${matches.length}) matched the target window; pass explicit pageId`
    };
  }

  if (criteria?.background) {
    return {
      ok: false,
      code: BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS,
      error: "Background CDP action requires explicit pageId or unique target window match"
    };
  }

  if (pages.length === 1) {
    return { ok: true, page: pages[0]! };
  }

  return {
    ok: false,
    code: BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS,
    error: `Multiple CDP pages (${pages.length}) are open; pass explicit pageId`
  };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function resolveCdpPort(options?: CdpBridgeOptions): number {
  if (typeof options?.port === "number" && Number.isInteger(options.port)) {
    if (options.port >= 1 && options.port <= 65535) {
      return options.port;
    }
  }
  const env = options?.env ?? process.env;
  const rawEnv = env.OPENDIVE_CDP_PORT?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_CDP_PORT;
}

function resolveCdpHost(options?: CdpBridgeOptions): string {
  const raw = options?.host?.trim().toLowerCase() ?? "127.0.0.1";
  if (LOOPBACK_HOSTS.has(raw)) {
    return raw;
  }
  throw new Error(`Disallowed CDP host "${raw}"; only loopback hosts are permitted`);
}

function isLoopbackWsUrl(rawWsUrl: string): boolean {
  try {
    const parsed = new URL(rawWsUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`CDP HTTP timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} from ${url}` };
    }
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes local Chrome/Arc/Edge remote debugging availability within 1.5s.
 * Returns `{ available: false, fallbackRecommended: true }` cleanly when unavailable.
 */
export async function probeCdpStatus(
  options: CdpBridgeOptions = {}
): Promise<CdpStatusResult> {
  const port = resolveCdpPort(options);
  let host: string;
  try {
    host = resolveCdpHost(options);
  } catch (err) {
    return {
      available: false,
      port,
      host: options.host ?? "127.0.0.1",
      fallbackRecommended: true,
      reason: err instanceof Error ? err.message : String(err)
    };
  }

  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_CDP_PROBE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = `http://${host}:${port}`;

  const versionRes = await fetchJsonWithTimeout<Record<string, unknown>>(
    `${baseUrl}/json/version`,
    timeoutMs,
    fetchImpl
  );

  if (versionRes.ok && versionRes.data && typeof versionRes.data === "object") {
    const v = versionRes.data;
    const listRes = await fetchJsonWithTimeout<unknown[]>(
      `${baseUrl}/json/list`,
      timeoutMs,
      fetchImpl
    );
    const pageCount =
      listRes.ok && Array.isArray(listRes.data)
        ? listRes.data.filter(
            (t) => t && typeof t === "object" && (t as { type?: unknown }).type === "page"
          ).length
        : undefined;

    return {
      available: true,
      port,
      host,
      ...(typeof v.Browser === "string" ? { browser: v.Browser } : {}),
      ...(typeof v["Protocol-Version"] === "string"
        ? { protocolVersion: v["Protocol-Version"] }
        : {}),
      ...(typeof v["User-Agent"] === "string" ? { userAgent: v["User-Agent"] } : {}),
      ...(typeof v.webSocketDebuggerUrl === "string"
        ? { webSocketDebuggerUrl: v.webSocketDebuggerUrl }
        : {}),
      ...(typeof pageCount === "number" ? { pageCount } : {}),
      fallbackRecommended: false
    };
  }

  // Fallback probe to /json/list in case /json/version is absent
  const listRes = await fetchJsonWithTimeout<unknown[]>(
    `${baseUrl}/json/list`,
    timeoutMs,
    fetchImpl
  );
  if (listRes.ok && Array.isArray(listRes.data)) {
    return {
      available: true,
      port,
      host,
      pageCount: listRes.data.filter(
        (t) => t && typeof t === "object" && (t as { type?: unknown }).type === "page"
      ).length,
      fallbackRecommended: false
    };
  }

  return {
    available: false,
    port,
    host,
    fallbackRecommended: true,
    reason: versionRes.ok ? "Invalid CDP response" : versionRes.error
  };
}

/**
 * Lists debuggable browser pages via `http://127.0.0.1:<port>/json/list`.
 */
export async function listCdpPages(
  options: CdpBridgeOptions & { includeAllTargets?: boolean } = {}
): Promise<CdpPagesResult> {
  const port = resolveCdpPort(options);
  let host: string;
  try {
    host = resolveCdpHost(options);
  } catch (err) {
    return {
      available: false,
      port,
      pages: [],
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_CDP_PROBE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchJsonWithTimeout<unknown[]>(
    `http://${host}:${port}/json/list`,
    timeoutMs,
    fetchImpl
  );

  if (!res.ok) {
    return {
      available: false,
      port,
      pages: [],
      fallbackRecommended: true,
      error: res.error
    };
  }

  if (!Array.isArray(res.data)) {
    return {
      available: false,
      port,
      pages: [],
      fallbackRecommended: true,
      error: "CDP /json/list did not return an array"
    };
  }

  const pages: CdpPageInfo[] = [];
  for (const item of res.data) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "page";
    if (!options.includeAllTargets && type !== "page") continue;
    const id = typeof rec.id === "string" ? rec.id : "";
    if (!id) continue;
    pages.push({
      id,
      title: typeof rec.title === "string" ? rec.title : "",
      url: typeof rec.url === "string" ? rec.url : "",
      type,
      ...(typeof rec.webSocketDebuggerUrl === "string"
        ? { webSocketDebuggerUrl: rec.webSocketDebuggerUrl }
        : {})
    });
  }

  return {
    available: true,
    port,
    pages,
    fallbackRecommended: false
  };
}

function detachListener(ws: CdpWebSocketLike, event: string, fn: (...args: unknown[]) => void) {
  if (typeof ws.off === "function") {
    ws.off(event, fn);
  } else if (typeof ws.removeListener === "function") {
    ws.removeListener(event, fn);
  }
}

async function withCdpSession<T>(
  wsUrl: string,
  options: CdpBridgeOptions,
  fn: (
    send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) => Promise<T>
): Promise<T> {
  if (!isLoopbackWsUrl(wsUrl)) {
    throw new Error(`Refusing non-loopback CDP WebSocket URL: ${wsUrl}`);
  }

  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;
  const wsFactory =
    options.webSocketFactory ?? ((url: string) => new WebSocket(url) as unknown as CdpWebSocketLike);
  const ws = wsFactory(wsUrl);

  let nextId = 1;
  let closed = false;
  let openResolved = false;
  const pending = new Map<
    number,
    {
      method: string;
      timer: ReturnType<typeof setTimeout>;
      resolve: (result: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }
  >();

  let resolveOpen!: () => void;
  let rejectOpen!: (err: Error) => void;
  const openPromise = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });

  const rejectAll = (err: Error) => {
    if (!openResolved) {
      openResolved = true;
      rejectOpen(err);
    }
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const onOpen = () => {
    if (!openResolved) {
      openResolved = true;
      resolveOpen();
    }
  };

  const onMessage = (raw: unknown) => {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw.map((b) => (Buffer.isBuffer(b) ? b : Buffer.from(String(b))))).toString("utf8");
    } else if (raw && typeof raw === "object" && "data" in raw) {
      text = String((raw as { data: unknown }).data);
    } else {
      text = String(raw);
    }

    try {
      const msg = JSON.parse(text) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { code?: number; message?: string };
      };
      if (typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? -32000}`));
      } else {
        entry.resolve(msg.result ?? {});
      }
    } catch {
      // Ignore non-JSON or unrelated frames
    }
  };

  const onError = (err: unknown) => {
    rejectAll(err instanceof Error ? err : new Error(String(err ?? "CDP WebSocket error")));
  };

  const onClose = () => {
    closed = true;
    rejectAll(new Error("CDP WebSocket closed before command completed"));
  };

  ws.on("message", onMessage);
  ws.on("error", onError);
  ws.on("close", onClose);

  if (ws.readyState === 1) {
    openResolved = true;
    resolveOpen();
  } else {
    ws.on("open", onOpen);
  }

  const openTimer = setTimeout(() => {
    if (!openResolved) {
      openResolved = true;
      rejectOpen(new Error(`CDP WebSocket open timed out after ${timeoutMs}ms`));
    }
  }, timeoutMs);
  openTimer.unref?.();

  const send = async (
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> => {
    await openPromise;
    clearTimeout(openTimer);
    if (closed) {
      throw new Error(`CDP WebSocket closed before "${method}" could be sent`);
    }
    const requestId = nextId++;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(requestId, { method, timer, resolve, reject });
      try {
        ws.send(JSON.stringify({ id: requestId, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  try {
    return await fn(send);
  } finally {
    clearTimeout(openTimer);
    closed = true;
    detachListener(ws, "open", onOpen);
    detachListener(ws, "message", onMessage);
    detachListener(ws, "error", onError);
    detachListener(ws, "close", onClose);
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(`CDP session closed before "${entry.method}" completed`));
    }
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close();
      }
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Executes multiple CDP commands sequentially on a single WebSocket connection
 * and cleanly closes the socket afterward (prevents disconnect stuck keys and 4K races).
 */
export async function sendCdpCommandsBatch(
  wsUrl: string,
  commands: CdpBatchCommand[],
  options: CdpBridgeOptions = {}
): Promise<Array<Record<string, unknown>>> {
  if (!Array.isArray(commands) || commands.length === 0) {
    return [];
  }
  return await withCdpSession(wsUrl, options, async (send) => {
    const results: Array<Record<string, unknown>> = [];
    for (const cmd of commands) {
      results.push(await send(cmd.method, cmd.params ?? {}));
    }
    return results;
  });
}

async function sendCdpCommand(
  wsUrl: string,
  method: string,
  params: Record<string, unknown>,
  options: CdpBridgeOptions
): Promise<Record<string, unknown>> {
  const [result] = await sendCdpCommandsBatch(wsUrl, [{ method, params }], options);
  return result ?? {};
}

async function detectIncognitoTargetContext(
  pageId: string,
  options: CdpBridgeOptions
): Promise<{ incognito: boolean; checked: boolean; reason?: string }> {
  const port = resolveCdpPort(options);
  let host: string;
  try {
    host = resolveCdpHost(options);
  } catch {
    return { incognito: false, checked: false };
  }
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_CDP_PROBE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  const versionRes = await fetchJsonWithTimeout<Record<string, unknown>>(
    `http://${host}:${port}/json/version`,
    timeoutMs,
    fetchImpl
  );
  const browserWsUrl =
    versionRes.ok && typeof versionRes.data?.webSocketDebuggerUrl === "string"
      ? versionRes.data.webSocketDebuggerUrl
      : "";
  if (!browserWsUrl || !isLoopbackWsUrl(browserWsUrl)) {
    return { incognito: false, checked: false };
  }

  try {
    return await withCdpSession(browserWsUrl, options, async (send) => {
      const targetsRes = await send("Target.getTargets", {});
      const targetInfos = Array.isArray(targetsRes.targetInfos)
        ? (targetsRes.targetInfos as Array<Record<string, unknown>>)
        : [];
      const targetInfo = targetInfos.find((t) => t && t.targetId === pageId);
      if (!targetInfo) {
        return { incognito: false, checked: true };
      }
      if (targetInfo.incognito === true) {
        return {
          incognito: true,
          checked: true,
          reason: "Private / Incognito browser context blocked by Privacy Shield"
        };
      }
      const ctxId =
        typeof targetInfo.browserContextId === "string" ? targetInfo.browserContextId.trim() : "";
      if (!ctxId) {
        return { incognito: false, checked: true };
      }
      try {
        const ctxRes = await send("Target.getBrowserContexts", {});
        const nonDefaultIds = Array.isArray(ctxRes.browserContextIds)
          ? new Set(
              ctxRes.browserContextIds
                .filter((x): x is string => typeof x === "string")
                .map((x) => x.trim())
            )
          : new Set<string>();
        if (nonDefaultIds.has(ctxId)) {
          return {
            incognito: true,
            checked: true,
            reason: `Incognito/non-default browserContextId (${ctxId}) blocked by Privacy Shield`
          };
        }
      } catch {
        // Fallback if Target.getBrowserContexts is unsupported by mock or browser:
        // detect only explicit incognito-labeled context ids or non-default divergence
        if (/incognito|private/i.test(ctxId)) {
          return {
            incognito: true,
            checked: true,
            reason: `Incognito browserContextId (${ctxId}) blocked by Privacy Shield`
          };
        }
      }
      return { incognito: false, checked: true };
    });
  } catch {
    return { incognito: false, checked: false };
  }
}

async function validateCdpPageAccess(
  target: { page: CdpPageInfo; wsUrl: string },
  options: CdpBridgeOptions
): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  if (isPrivilegedCdpUrl(target.page.url)) {
    return {
      ok: false,
      code: "PRIVACY_BLOCKED",
      error: `Privileged browser URL blocked by Privacy Shield: ${target.page.url}`
    };
  }
  if (isPrivateCdpTitle(target.page.title)) {
    return {
      ok: false,
      code: "PRIVACY_BLOCKED",
      error: `Private / Incognito browser page blocked by Privacy Shield: "${target.page.title}"`
    };
  }
  const incognitoCheck = await detectIncognitoTargetContext(target.page.id, options);
  if (incognitoCheck.incognito) {
    return {
      ok: false,
      code: "PRIVACY_BLOCKED",
      error: incognitoCheck.reason ?? "Private / Incognito browser context blocked by Privacy Shield"
    };
  }
  return { ok: true };
}

const CDP_INPAGE_SECURITY_HELPERS_JS = `
  const PRIVILEGED_SCHEMES = ["chrome:", "chrome-extension:", "devtools:", "edge:", "about:", "file:", "view-source:", "javascript:", "data:"];
  const PRIVATE_TITLE_RES = [
    /\\(incognito\\)/i,
    /\\(inkognito\\)/i,
    /\\(private\\)/i,
    /\\binprivate\\b/i,
    /private\\s+browsing/i,
    /无痕模式/,
    /隐私窗口/,
    /隐私浏览/,
    /私密浏览/,
    /访客模式/,
    /\\bguest\\b/i,
    /(?:^|\\s)[-(]\\s*private\\s*$/i
  ];
  const SENSITIVE_AUTOCOMPLETE_RE = /\\b(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\\b/i;

  function isPrivilegedLocation() {
    const href = String((typeof location !== "undefined" && location.href) || "").trim().toLowerCase();
    return PRIVILEGED_SCHEMES.some((s) => href.startsWith(s));
  }
  function isPrivateTitle() {
    const t = String((typeof document !== "undefined" && document.title) || "").trim();
    return PRIVATE_TITLE_RES.some((re) => re.test(t));
  }
  function isSensitiveInput(el) {
    if (!el) return false;
    const attrType = typeof el.getAttribute === "function" ? String(el.getAttribute("type") || "").trim().toLowerCase() : "";
    const propType = typeof el.type === "string" ? el.type.trim().toLowerCase() : "";
    if (attrType === "password" || propType === "password") return true;
    const ac = typeof el.getAttribute === "function" ? String(el.getAttribute("autocomplete") || "").trim().toLowerCase() : "";
    if (ac && SENSITIVE_AUTOCOMPLETE_RE.test(ac)) return true;
    try {
      const style = typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      const wts = style && typeof style.webkitTextSecurity === "string" ? style.webkitTextSecurity.trim().toLowerCase() : "";
      if (wts && wts !== "none") return true;
    } catch (_) {}
    return false;
  }
`;

async function resolvePageTarget(
  pageId: string,
  options: CdpBridgeOptions
): Promise<
  | { ok: true; page: CdpPageInfo; wsUrl: string }
  | { ok: false; available: boolean; error: string }
> {
  const cleanId = pageId.trim();
  if (!cleanId) {
    return { ok: false, available: true, error: "pageId is required" };
  }
  const pagesRes = await listCdpPages(options);
  if (!pagesRes.available) {
    return {
      ok: false,
      available: false,
      error: pagesRes.error ?? "CDP remote debugging port is not available"
    };
  }
  const page = pagesRes.pages.find((p) => p.id === cleanId);
  if (!page) {
    return {
      ok: false,
      available: true,
      error: `CDP page "${cleanId}" not found`
    };
  }
  if (!page.webSocketDebuggerUrl) {
    return {
      ok: false,
      available: true,
      error: `CDP page "${cleanId}" has no webSocketDebuggerUrl`
    };
  }
  return { ok: true, page, wsUrl: page.webSocketDebuggerUrl };
}

function parseRuntimeEvaluateResult<T>(evalRes: Record<string, unknown>): T {
  const exception = evalRes.exceptionDetails as
    | { text?: string; exception?: { description?: string } }
    | undefined;
  if (exception) {
    throw new Error(
      exception.exception?.description || exception.text || "CDP Runtime.evaluate exception"
    );
  }
  const remoteObj = evalRes.result as { value?: T } | undefined;
  return remoteObj?.value as T;
}

const READONLY_EXTRACT_ELEMENTS_JS = `(() => {
  const MAX_ITEMS = 120;
  const selectorQuery = [
    "a[href]",
    "button",
    "input",
    "textarea",
    "select",
    "[role='button']",
    "[role='link']",
    "[role='textbox']",
    "[contenteditable='true']",
    "[tabindex]"
  ].join(",");

  function buildSelector(el) {
    if (el.id && typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return "#" + CSS.escape(el.id);
    }
    const testId = el.getAttribute("data-testid");
    if (testId) {
      return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
    }
    const nameAttr = el.getAttribute("name");
    if (nameAttr) {
      return el.tagName.toLowerCase() + '[name="' + nameAttr.replace(/"/g, '\\\\"') + '"]';
    }
    const aria = el.getAttribute("aria-label");
    if (aria) {
      return el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(
          (s) => s.tagName === cur.tagName
        );
        if (siblings.length > 1) {
          part += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  }

  const nodes = Array.from(document.querySelectorAll(selectorQuery));
  const out = [];
  for (const el of nodes) {
    if (out.length >= MAX_ITEMS) break;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const tag = el.tagName.toLowerCase();
    const inputType = typeof el.type === "string" ? el.type.toLowerCase() : "";
    const attrType = typeof el.getAttribute === "function" ? String(el.getAttribute("type") || "").trim().toLowerCase() : "";
    const ac = typeof el.getAttribute === "function" ? String(el.getAttribute("autocomplete") || "").trim().toLowerCase() : "";
    const wts = style && typeof style.webkitTextSecurity === "string" ? style.webkitTextSecurity.trim().toLowerCase() : "";
    const isPassword =
      inputType === "password" ||
      attrType === "password" ||
      /\b(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/i.test(ac) ||
      (wts !== "" && wts !== "none");
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    const placeholder = (el.getAttribute("placeholder") || "").trim();
    const rawValue = !isPassword && typeof el.value === "string" ? el.value.slice(0, 120) : undefined;
    const href = tag === "a" ? (el.getAttribute("href") || "").slice(0, 200) : undefined;
    out.push({
      index: out.length + 1,
      tag,
      role: (el.getAttribute("role") || tag).toLowerCase(),
      ...(inputType ? { type: inputType } : {}),
      text,
      ...(ariaLabel ? { label: ariaLabel } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(rawValue !== undefined ? { value: rawValue } : {}),
      ...(href ? { href } : {}),
      selector: buildSelector(el),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      },
      disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true")
    });
  }
  return {
    url: location.href,
    title: document.title,
    elements: out
  };
})()`;

/**
 * Extracts visible interactive DOM elements (buttons, inputs, links, roles) and
 * deterministic CSS selectors using a read-only `Runtime.evaluate` call.
 */
export async function extractPageInteractiveElements(
  pageId: string,
  options: CdpBridgeOptions = {}
): Promise<CdpExtractElementsResult> {
  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      elements: [],
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      elements: [],
      fallbackRecommended: false,
      error: access.error
    };
  }

  try {
    const evalRes = await sendCdpCommand(
      target.wsUrl,
      "Runtime.evaluate",
      {
        expression: READONLY_EXTRACT_ELEMENTS_JS,
        returnByValue: true,
        awaitPromise: false
      },
      options
    );
    const payload = parseRuntimeEvaluateResult<{
      url?: string;
      title?: string;
      elements?: CdpInteractiveElement[];
    }>(evalRes);

    return {
      ok: true,
      available: true,
      pageId: target.page.id,
      url: payload?.url ?? target.page.url,
      title: payload?.title ?? target.page.title,
      elements: Array.isArray(payload?.elements) ? payload.elements : [],
      fallbackRecommended: false
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      elements: [],
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Clicks an element matching `selector` inside the specified CDP page without stealing OS focus.
 */
export async function cdpClickSelector(
  pageId: string,
  selector: string,
  options: CdpBridgeOptions = {}
): Promise<CdpActionResult> {
  const cleanSelector = selector.trim();
  if (!cleanSelector) {
    return {
      ok: false,
      available: true,
      pageId,
      fallbackRecommended: false,
      error: "CSS selector is required"
    };
  }

  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      selector: cleanSelector,
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      selector: cleanSelector,
      code: access.code,
      fallbackRecommended: false,
      error: access.error
    };
  }

  const expression = `((sel) => {
    ${CDP_INPAGE_SECURITY_HELPERS_JS}
    if (isPrivilegedLocation()) return { found: false, blocked: true, code: "PRIVACY_BLOCKED", error: "Privileged browser page blocked by Privacy Shield" };
    if (isPrivateTitle()) return { found: false, blocked: true, code: "PRIVACY_BLOCKED", error: "Private / Incognito browser page blocked by Privacy Shield" };
    const el = document.querySelector(sel);
    if (!el) return { found: false, error: "Element not found for selector" };
    if (isSensitiveInput(el)) return { found: false, blocked: true, code: "PRIVACY_BLOCKED", error: "Sensitive password/OTP/payment input field blocked by Privacy Shield" };
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", inline: "center" });
    }
    if (typeof el.focus === "function") el.focus();
    if (typeof el.click === "function") {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return {
      found: true,
      clicked: true,
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      text: (el.innerText || el.textContent || "").trim().slice(0, 80),
      rect: rect ? { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } : null
    };
  })(${JSON.stringify(cleanSelector)})`;

  try {
    const evalRes = await sendCdpCommand(
      target.wsUrl,
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: false },
      options
    );
    const result = parseRuntimeEvaluateResult<{
      found?: boolean;
      blocked?: boolean;
      code?: string;
      clicked?: boolean;
      error?: string;
      tag?: string;
      text?: string;
      rect?: Record<string, number> | null;
    }>(evalRes);

    if (result?.blocked) {
      return {
        ok: false,
        available: true,
        pageId: target.page.id,
        selector: cleanSelector,
        code: result.code ?? "PRIVACY_BLOCKED",
        fallbackRecommended: false,
        error: result.error ?? "Blocked by Privacy Shield"
      };
    }

    if (!result?.found) {
      return {
        ok: false,
        available: true,
        pageId: target.page.id,
        selector: cleanSelector,
        fallbackRecommended: true,
        error: result?.error ?? "Element not found"
      };
    }

    return {
      ok: true,
      available: true,
      pageId: target.page.id,
      selector: cleanSelector,
      detail: {
        tag: result.tag,
        text: result.text,
        rect: result.rect ?? undefined
      },
      fallbackRecommended: false
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      selector: cleanSelector,
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Types text into an input/textarea/contenteditable matching `selector` without stealing focus.
 */
export async function cdpTypeSelector(
  pageId: string,
  selector: string,
  text: string,
  options: CdpBridgeOptions & { clear?: boolean; pressEnter?: boolean } = {}
): Promise<CdpActionResult> {
  const cleanSelector = selector.trim();
  if (!cleanSelector) {
    return {
      ok: false,
      available: true,
      pageId,
      fallbackRecommended: false,
      error: "CSS selector is required"
    };
  }
  if (typeof text !== "string") {
    return {
      ok: false,
      available: true,
      pageId,
      selector: cleanSelector,
      fallbackRecommended: false,
      error: "text must be a string"
    };
  }

  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      selector: cleanSelector,
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      selector: cleanSelector,
      code: access.code,
      fallbackRecommended: false,
      error: access.error
    };
  }

  const shouldClear = options.clear !== false;
  const pressEnter = options.pressEnter === true;

  const expression = `((sel, val, clearFirst, submitEnter) => {
    ${CDP_INPAGE_SECURITY_HELPERS_JS}
    if (isPrivilegedLocation()) return { found: false, blocked: true, code: "PRIVACY_BLOCKED", error: "Privileged browser page blocked by Privacy Shield" };
    if (isPrivateTitle()) return { found: false, blocked: true, code: "PRIVACY_BLOCKED", error: "Private / Incognito browser page blocked by Privacy Shield" };
    const el = document.querySelector(sel);
    if (!el) return { found: false, error: "Element not found for selector" };
    if (isSensitiveInput(el)) return { found: false, blocked: true, code: "PRIVACY_BLOCKED", error: "Sensitive password/OTP/payment input field blocked by Privacy Shield" };
    if (typeof el.focus === "function") el.focus();
    const nextValue = clearFirst ? val : (typeof el.value === "string" ? el.value + val : val);
    if (el.isContentEditable) {
      el.textContent = nextValue;
    } else {
      const proto = el.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement && window.HTMLInputElement.prototype;
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
      if (descriptor && typeof descriptor.set === "function") {
        descriptor.set.call(el, nextValue);
      } else {
        el.value = nextValue;
      }
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    if (submitEnter) {
      for (const type of ["keydown", "keypress", "keyup"]) {
        el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      }
    }
    return {
      found: true,
      typedLength: val.length,
      tag: el.tagName ? el.tagName.toLowerCase() : ""
    };
  })(${JSON.stringify(cleanSelector)}, ${JSON.stringify(text)}, ${JSON.stringify(shouldClear)}, ${JSON.stringify(pressEnter)})`;

  try {
    const evalRes = await sendCdpCommand(
      target.wsUrl,
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: false },
      options
    );
    const result = parseRuntimeEvaluateResult<{
      found?: boolean;
      blocked?: boolean;
      code?: string;
      typedLength?: number;
      tag?: string;
      error?: string;
    }>(evalRes);

    if (result?.blocked) {
      return {
        ok: false,
        available: true,
        pageId: target.page.id,
        selector: cleanSelector,
        code: result.code ?? "PRIVACY_BLOCKED",
        fallbackRecommended: false,
        error: result.error ?? "Blocked by Privacy Shield"
      };
    }

    if (!result?.found) {
      return {
        ok: false,
        available: true,
        pageId: target.page.id,
        selector: cleanSelector,
        fallbackRecommended: true,
        error: result?.error ?? "Element not found"
      };
    }

    return {
      ok: true,
      available: true,
      pageId: target.page.id,
      selector: cleanSelector,
      detail: {
        typedLength: result.typedLength ?? text.length,
        tag: result.tag,
        pressEnter
      },
      fallbackRecommended: false
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      selector: cleanSelector,
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Navigates the specified CDP page to a strictly validated `http://` or `https://` URL.
 */
export async function cdpNavigate(
  pageId: string,
  rawUrl: string,
  options: CdpBridgeOptions = {}
): Promise<CdpActionResult> {
  const urlCheck = validateHttpUrl(rawUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      available: true,
      pageId,
      fallbackRecommended: false,
      error: urlCheck.error
    };
  }

  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      url: urlCheck.url,
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      url: urlCheck.url,
      code: access.code,
      fallbackRecommended: false,
      error: access.error
    };
  }

  try {
    const navRes = await sendCdpCommand(
      target.wsUrl,
      "Page.navigate",
      { url: urlCheck.url },
      options
    );
    return {
      ok: true,
      available: true,
      pageId: target.page.id,
      url: urlCheck.url,
      detail: navRes,
      fallbackRecommended: false
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      url: urlCheck.url,
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Captures a screenshot of the specified CDP page on a single WebSocket connection:
 * calls `Page.getLayoutMetrics` first to compute `clip.scale`, then calls
 * `Page.captureScreenshot({ fromSurface: true, format: "jpeg", ... })`, strictly
 * enforcing `maxBase64Chars`.
 */
export async function cdpCaptureScreenshot(
  pageId: string,
  options: CdpCaptureScreenshotOptions = {}
): Promise<CdpCaptureScreenshotResult> {
  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      code: access.code,
      fallbackRecommended: false,
      error: access.error
    };
  }

  const format = options.format ?? "jpeg";
  const maxBase64Chars =
    typeof options.maxBase64Chars === "number" && Number.isFinite(options.maxBase64Chars) && options.maxBase64Chars > 0
      ? Math.floor(options.maxBase64Chars)
      : DEFAULT_CDP_MAX_BASE64_CHARS;
  const maxImageEdge =
    typeof options.maxImageEdge === "number" && Number.isFinite(options.maxImageEdge) && options.maxImageEdge > 0
      ? Math.floor(options.maxImageEdge)
      : 1440;
  let quality =
    typeof options.quality === "number" && Number.isFinite(options.quality)
      ? options.quality <= 1
        ? Math.round(options.quality * 100)
        : Math.round(options.quality)
      : 68;
  quality = Math.max(10, Math.min(100, quality));

  try {
    return await withCdpSession(target.wsUrl, options, async (send) => {
      const metrics = await send("Page.getLayoutMetrics", {});
      const vp =
        (metrics.cssVisualViewport as Record<string, unknown> | undefined) ??
        (metrics.visualViewport as Record<string, unknown> | undefined) ??
        (metrics.cssLayoutViewport as Record<string, unknown> | undefined) ??
        (metrics.layoutViewport as Record<string, unknown> | undefined) ??
        {};
      const rawW = Number(vp.clientWidth);
      const rawH = Number(vp.clientHeight);
      const width = Number.isFinite(rawW) && rawW > 0 ? rawW : 1280;
      const height = Number.isFinite(rawH) && rawH > 0 ? rawH : 720;
      const pageX = Number.isFinite(Number(vp.pageX)) ? Number(vp.pageX) : 0;
      const pageY = Number.isFinite(Number(vp.pageY)) ? Number(vp.pageY) : 0;
      const maxDim = Math.max(width, height, 1);
      let scale = Math.min(1, maxImageEdge / maxDim);

      let data = "";
      let attempt = 0;
      while (attempt < 4) {
        attempt += 1;
        const captureRes = await send("Page.captureScreenshot", {
          format,
          ...(format === "jpeg" ? { quality } : {}),
          fromSurface: true,
          clip: {
            x: pageX,
            y: pageY,
            width,
            height,
            scale: Number(scale.toFixed(4))
          }
        });
        data = typeof captureRes.data === "string" ? captureRes.data : "";
        if (!data) {
          return {
            ok: false,
            available: true,
            pageId: target.page.id,
            fallbackRecommended: true,
            error: "CDP Page.captureScreenshot returned empty image data"
          };
        }
        if (data.length <= maxBase64Chars) {
          break;
        }
        if (format !== "jpeg") {
          return {
            ok: false,
            available: true,
            pageId: target.page.id,
            fallbackRecommended: false,
            error: `CDP screenshot exceeds maxBase64Chars (${data.length} > ${maxBase64Chars})`
          };
        }
        quality = Math.max(20, Math.round(quality * 0.72));
        scale = Math.max(0.25, scale * 0.8);
      }

      if (data.length > maxBase64Chars) {
        return {
          ok: false,
          available: true,
          pageId: target.page.id,
          fallbackRecommended: false,
          error: `CDP screenshot exceeds maxBase64Chars (${data.length} > ${maxBase64Chars})`
        };
      }

      const mime = format === "png" ? "image/png" : "image/jpeg";
      return {
        ok: true,
        available: true,
        pageId: target.page.id,
        format,
        base64: data,
        dataUrl: `data:${mime};base64,${data}`,
        width: Math.round(width * scale),
        height: Math.round(height * scale),
        scale: Number(scale.toFixed(4)),
        fallbackRecommended: false
      };
    });
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Dispatches a focus-free mouse wheel scroll inside the specified CDP page.
 * Strictly negates OpenDive's `deltaY` sign: OpenDive `deltaY < 0` (scroll down)
 * maps to CDP `mouseWheel` `deltaY > 0` (scroll down).
 */
export async function cdpScroll(
  pageId: string,
  params: CdpScrollParams,
  options: CdpBridgeOptions = {}
): Promise<CdpActionResult> {
  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      code: access.code,
      fallbackRecommended: false,
      error: access.error
    };
  }

  // Strict sign negation: OpenDive deltaY < 0 (down) -> CDP mouseWheel deltaY > 0 (down)
  const cdpDeltaY = params.deltaY === 0 ? 0 : -params.deltaY;
  const rawDx = params.deltaX ?? 0;
  const cdpDeltaX = rawDx === 0 ? 0 : -rawDx;

  try {
    return await withCdpSession(target.wsUrl, options, async (send) => {
      let x = params.x;
      let y = params.y;
      if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
        const metrics = await send("Page.getLayoutMetrics", {});
        const vp =
          (metrics.cssVisualViewport as Record<string, unknown> | undefined) ??
          (metrics.visualViewport as Record<string, unknown> | undefined) ??
          (metrics.cssLayoutViewport as Record<string, unknown> | undefined) ??
          (metrics.layoutViewport as Record<string, unknown> | undefined) ??
          {};
        const vw = Number(vp.clientWidth);
        const vh = Number(vp.clientHeight);
        x = typeof x === "number" && Number.isFinite(x) ? x : Math.round((Number.isFinite(vw) && vw > 0 ? vw : 1280) / 2);
        y = typeof y === "number" && Number.isFinite(y) ? y : Math.round((Number.isFinite(vh) && vh > 0 ? vh : 720) / 2);
      }

      await send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: Math.round(x),
        y: Math.round(y),
        deltaX: cdpDeltaX,
        deltaY: cdpDeltaY
      });

      return {
        ok: true,
        available: true,
        pageId: target.page.id,
        detail: {
          x: Math.round(x),
          y: Math.round(y),
          deltaX: cdpDeltaX,
          deltaY: cdpDeltaY
        },
        fallbackRecommended: false
      };
    });
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Maps modifier names or numeric mask to CDP bitmask:
 * 1 = Alt, 2 = Ctrl, 4 = Meta, 8 = Shift.
 */
export function resolveCdpModifierMask(modifiers?: string[] | number): number {
  if (typeof modifiers === "number" && Number.isFinite(modifiers)) {
    return modifiers & 0x0f;
  }
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    const clean = String(mod ?? "").trim().toLowerCase();
    if (clean === "alt" || clean === "option" || clean === "opt" || clean === "⌥") {
      mask |= 1;
    } else if (clean === "ctrl" || clean === "control" || clean === "⌃") {
      mask |= 2;
    } else if (
      clean === "meta" ||
      clean === "cmd" ||
      clean === "command" ||
      clean === "super" ||
      clean === "⌘"
    ) {
      mask |= 4;
    } else if (clean === "shift" || clean === "⇧") {
      mask |= 8;
    }
  }
  return mask;
}

const CDP_NAMED_KEYS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9, text: "\t" },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 }
};

/**
 * Presses a key (with optional modifiers) inside the specified CDP page by sending
 * `rawKeyDown` and `keyUp` over a single WebSocket connection to avoid stuck keys.
 */
export async function cdpPressKey(
  pageId: string,
  params: CdpPressKeyParams,
  options: CdpBridgeOptions = {}
): Promise<CdpActionResult> {
  const rawKey = String(params.key ?? "").trim();
  if (!rawKey) {
    return {
      ok: false,
      available: true,
      pageId,
      fallbackRecommended: false,
      error: "key is required"
    };
  }

  const target = await resolvePageTarget(pageId, options);
  if (!target.ok) {
    return {
      ok: false,
      available: target.available,
      pageId,
      fallbackRecommended: !target.available,
      error: target.error
    };
  }

  const access = await validateCdpPageAccess(target, options);
  if (!access.ok) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      code: access.code,
      fallbackRecommended: false,
      error: access.error
    };
  }

  const modifiers = resolveCdpModifierMask(params.modifiers);
  const lower = rawKey.toLowerCase();
  const named = CDP_NAMED_KEYS[lower];
  let key = named?.key ?? rawKey;
  let code = named?.code ?? rawKey;
  let vk = named?.vk ?? 0;
  let text = named?.text;

  if (!named && rawKey.length === 1) {
    const ch = rawKey;
    const upper = ch.toUpperCase();
    if (/^[a-z]$/i.test(ch)) {
      key = (modifiers & 8) !== 0 ? upper : ch.toLowerCase();
      code = `Key${upper}`;
      vk = upper.charCodeAt(0);
    } else if (/^[0-9]$/.test(ch)) {
      key = ch;
      code = `Digit${ch}`;
      vk = ch.charCodeAt(0);
    } else {
      key = ch;
      vk = ch.charCodeAt(0);
    }
    if ((modifiers & (1 | 2 | 4)) === 0) {
      text = key;
    }
  } else if ((modifiers & (1 | 2 | 4)) !== 0) {
    text = undefined;
  }

  const basePayload: Record<string, unknown> = {
    key,
    code,
    modifiers,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk
  };

  try {
    await sendCdpCommandsBatch(
      target.wsUrl,
      [
        {
          method: "Input.dispatchKeyEvent",
          params: {
            type: "rawKeyDown",
            ...basePayload,
            ...(text !== undefined ? { text, unmodifiedText: text } : {})
          }
        },
        {
          method: "Input.dispatchKeyEvent",
          params: {
            type: "keyUp",
            ...basePayload
          }
        }
      ],
      options
    );
    return {
      ok: true,
      available: true,
      pageId: target.page.id,
      detail: { key, code, modifiers, windowsVirtualKeyCode: vk },
      fallbackRecommended: false
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      pageId: target.page.id,
      fallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
