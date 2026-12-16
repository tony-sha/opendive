// Chrome / Arc / Edge DevTools Protocol (CDP) Focus-Free DOM Light Channel
// Connects via loopback HTTP (/json/version, /json/list) + `ws` WebSocket to a browser
// launched with `--remote-debugging-port` (default 9222, configurable via OPENDIVE_CDP_PORT).
// Fast 1.5s probe timeout with graceful `{ available: false, fallbackRecommended: true }` fallback.

import { WebSocket } from "ws";
import { validateHttpUrl } from "./browser-bridge.js";

export const DEFAULT_CDP_PORT = 9222;
export const DEFAULT_CDP_PROBE_TIMEOUT_MS = 1500;
export const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 5000;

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

export interface CdpActionResult {
  ok: boolean;
  available: boolean;
  pageId: string;
  selector?: string;
  url?: string;
  detail?: Record<string, unknown>;
  fallbackRecommended: boolean;
  error?: string;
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

async function sendCdpCommand(
  wsUrl: string,
  method: string,
  params: Record<string, unknown>,
  options: CdpBridgeOptions
): Promise<Record<string, unknown>> {
  if (!isLoopbackWsUrl(wsUrl)) {
    throw new Error(`Refusing non-loopback CDP WebSocket URL: ${wsUrl}`);
  }

  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;
  const wsFactory =
    options.webSocketFactory ?? ((url: string) => new WebSocket(url) as unknown as CdpWebSocketLike);
  const ws = wsFactory(wsUrl);

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false;
    const requestId = 1;

    const cleanup = () => {
      clearTimeout(timer);
      detachListener(ws, "open", onOpen);
      detachListener(ws, "message", onMessage);
      detachListener(ws, "error", onError);
      detachListener(ws, "close", onClose);
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close();
        }
      } catch {
        // Ignore close errors
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (result: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      fail(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const dispatch = () => {
      try {
        ws.send(JSON.stringify({ id: requestId, method, params }));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onOpen = () => {
      dispatch();
    };

    const onMessage = (raw: unknown) => {
      if (settled) return;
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
        if (msg.id !== requestId) return;
        if (msg.error) {
          fail(new Error(msg.error.message || `CDP error ${msg.error.code ?? -32000}`));
        } else {
          succeed(msg.result ?? {});
        }
      } catch {
        // Ignore non-JSON or unrelated frames
      }
    };

    const onError = (err: unknown) => {
      fail(err instanceof Error ? err : new Error(String(err ?? "CDP WebSocket error")));
    };

    const onClose = () => {
      fail(new Error(`CDP WebSocket closed before "${method}" completed`));
    };

    ws.on("message", onMessage);
    ws.on("error", onError);
    ws.on("close", onClose);

    if (ws.readyState === 1) {
      dispatch();
    } else {
      ws.on("open", onOpen);
    }
  });
}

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
    const isPassword = tag === "input" && inputType === "password";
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

  const expression = `((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false, error: "Element not found for selector" };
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
      clicked?: boolean;
      error?: string;
      tag?: string;
      text?: string;
      rect?: Record<string, number> | null;
    }>(evalRes);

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

  const shouldClear = options.clear !== false;
  const pressEnter = options.pressEnter === true;

  const expression = `((sel, val, clearFirst, submitEnter) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false, error: "Element not found for selector" };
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
      typedLength?: number;
      tag?: string;
      error?: string;
    }>(evalRes);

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
