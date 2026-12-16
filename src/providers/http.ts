// Shared HTTP Utilities for Providers:
// - Query-string-safe URL path joining (e.g. Azure ?api-version=...)
// - Vision-unsupported detection & actionable bilingual error messages
// - Secret redaction for status/error strings
// - Zero-dependency proxy-aware fetch (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY)
//   with mandatory loopback bypass (127.0.0.1 / localhost / ::1) and graceful fallback.

import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import tls from "node:tls";

const NATIVE_FETCH: typeof fetch = globalThis.fetch;

export function sanitizeStatusText(raw: string): string {
  return raw
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, "<redacted>")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<redacted>");
}

export function joinUrlPath(baseUrl: string, suffix: string): string {
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  try {
    const parsed = new URL(baseUrl.trim());
    const basePath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = `${basePath}${cleanSuffix}`;
    return parsed.toString();
  } catch {
    const qIdx = baseUrl.indexOf("?");
    if (qIdx === -1) {
      return `${baseUrl.replace(/\/+$/, "")}${cleanSuffix}`;
    }
    const basePart = baseUrl.slice(0, qIdx).replace(/\/+$/, "");
    const queryPart = baseUrl.slice(qIdx);
    return `${basePart}${cleanSuffix}${queryPart}`;
  }
}

export function isVisionUnsupportedError(status: number, errText: string): boolean {
  if (status !== 400 && status !== 422 && status !== 0) return false;
  return /image_url|input_image|vision|multimodal|multi-modal|does\s*not\s*support\s*image|not\s*support(?:ed)?\s*(?:for\s*)?(?:image|vision|multimodal)|cannot\s*read\s*image|invalid\s*content\s*type.*image|unknown\s*variant.*image|image\s*input.*not\s*supported|unsupported\s*media|不支持(?:图片|图像|视觉|多模态)/i.test(
    errText
  );
}

export function formatProviderHttpError(
  providerLabel: string,
  model: string,
  status: number,
  errText: string
): Error {
  const detail = sanitizeStatusText(errText).slice(0, 240);
  if (isVisionUnsupportedError(status, errText)) {
    return new Error(
      `当前模型「${model}」不支持图片/多模态输入（Vision not supported），无法用于桌面视觉操控。请在设置或菜单栏切换支持视觉的模型（如 gpt-4o、claude-sonnet-4、gemini-2.5-flash 或 Magpie 多模态模型）。Switch to a vision-capable model in Settings. (${providerLabel} HTTP ${status}: ${detail})`
    );
  }
  return new Error(`${providerLabel} HTTP ${status}: ${detail}`);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized.startsWith("127.") ||
    normalized.endsWith(".localhost")
  );
}

export function matchesNoProxy(hostname: string, port: string, noProxyRaw?: string): boolean {
  if (!noProxyRaw || !noProxyRaw.trim()) return false;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let patternHost = entry;
    let patternPort: string | undefined;
    if (!entry.startsWith("[")) {
      const colonIdx = entry.lastIndexOf(":");
      if (colonIdx > 0 && /^\d+$/.test(entry.slice(colonIdx + 1))) {
        patternHost = entry.slice(0, colonIdx);
        patternPort = entry.slice(colonIdx + 1);
      }
    }

    if (patternPort && port && patternPort !== port) continue;
    const stripped = patternHost.startsWith(".") ? patternHost.slice(1) : patternHost;
    if (!stripped) continue;
    if (host === stripped || host.endsWith(`.${stripped}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrlForTarget(
  targetUrl: URL,
  env: NodeJS.ProcessEnv = process.env
): URL | null {
  if (isLoopbackHostname(targetUrl.hostname)) {
    return null;
  }
  const effectivePort = targetUrl.port || (targetUrl.protocol === "https:" ? "443" : "80");
  if (matchesNoProxy(targetUrl.hostname, effectivePort, env.NO_PROXY || env.no_proxy)) {
    return null;
  }

  const rawProxy =
    targetUrl.protocol === "https:"
      ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
      : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;

  const trimmed = rawProxy?.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function normalizeRequestHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k] = v;
    });
  } else if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      out[k] = v;
    }
  } else {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

function makeAbortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
}

async function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null
): Promise<net.Socket> {
  const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80));
  const proxyAuth = buildProxyAuthHeader(proxyUrl);

  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }

    let settled = false;
    const rawSocket: net.Socket =
      proxyUrl.protocol === "https:"
        ? tls.connect({
            host: proxyUrl.hostname,
            port: proxyPort,
            servername: proxyUrl.hostname
          })
        : net.connect({
            host: proxyUrl.hostname,
            port: proxyPort
          });

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      rawSocket.removeListener("data", onData);
      rawSocket.removeListener("error", onError);
      rawSocket.removeListener("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(err);
    };

    const onAbort = () => fail(makeAbortError());
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("Proxy socket closed before CONNECT completed"));

    let headerBuf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const markerIdx = headerBuf.indexOf("\r\n\r\n");
      if (markerIdx === -1) {
        if (headerBuf.length > 16384) {
          fail(new Error("Proxy CONNECT response header too large"));
        }
        return;
      }

      const headerStr = headerBuf.slice(0, markerIdx).toString("latin1");
      const statusLine = headerStr.split("\r\n")[0] ?? "";
      const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const statusCode = match ? Number(match[1]) : 0;
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`Proxy CONNECT failed: ${statusLine || "unknown status"}`));
        return;
      }

      settled = true;
      cleanup();
      const extra = headerBuf.slice(markerIdx + 4);
      if (extra.length > 0) {
        rawSocket.unshift(extra);
      }
      resolve(rawSocket);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    rawSocket.on("error", onError);
    rawSocket.on("close", onClose);
    rawSocket.on("data", onData);

    const connectEvent = proxyUrl.protocol === "https:" ? "secureConnect" : "connect";
    rawSocket.once(connectEvent, () => {
      const authority = `${targetHost}:${targetPort}`;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (proxyAuth) {
        lines.push(`Proxy-Authorization: ${proxyAuth}`);
      }
      lines.push("", "");
      rawSocket.write(lines.join("\r\n"));
    });
  });
}

async function sendNodeHttpRequest(
  reqFactory: () => http.ClientRequest,
  body: string | ArrayBufferView | ArrayBuffer | null | undefined,
  signal?: AbortSignal | null
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }

    const req = reqFactory();
    let settled = false;

    const onAbort = () => {
      req.destroy(makeAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.on("response", (res) => {
      settled = true;
      const status = res.statusCode ?? 200;
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }

      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      res.once("end", cleanupAbort);
      res.once("close", cleanupAbort);

      if (status === 204 || status === 205 || status === 304) {
        res.resume();
        resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers }));
        return;
      }

      const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
      resolve(new Response(webStream, { status, statusText: res.statusMessage ?? "", headers }));
    });

    if (body !== undefined && body !== null) {
      if (typeof body === "string") {
        req.write(body, "utf8");
      } else if (body instanceof ArrayBuffer) {
        req.write(Buffer.from(body));
      } else if (ArrayBuffer.isView(body)) {
        req.write(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
      }
    }
    req.end();
  });
}

async function fetchViaProxy(
  targetUrl: URL,
  proxyUrl: URL,
  init: RequestInit = {}
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = normalizeRequestHeaders(init.headers);
  const body =
    typeof init.body === "string" || init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)
      ? init.body
      : undefined;

  if (targetUrl.protocol === "https:") {
    const targetPort = Number(targetUrl.port || 443);
    const tunnelSocket = await openHttpConnectTunnel(
      proxyUrl,
      targetUrl.hostname,
      targetPort,
      init.signal
    );
    return sendNodeHttpRequest(
      () =>
        https.request({
          hostname: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers,
          agent: false,
          createConnection: () =>
            tls.connect({
              socket: tunnelSocket,
              servername: targetUrl.hostname
            })
        }),
      body,
      init.signal
    );
  }

  const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80));
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  const reqHeaders: Record<string, string> = {
    ...headers,
    Host: targetUrl.host
  };
  if (proxyAuth) {
    reqHeaders["Proxy-Authorization"] = proxyAuth;
  }

  const requester = proxyUrl.protocol === "https:" ? https.request : http.request;
  return sendNodeHttpRequest(
    () =>
      requester({
        hostname: proxyUrl.hostname,
        port: proxyPort,
        path: targetUrl.toString(),
        method,
        headers: reqHeaders,
        agent: false
      }),
    body,
    init.signal
  );
}

export interface ProxyFetchOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  forceProxyTransport?: boolean;
}

export async function proxyFetch(
  input: string | URL | Request,
  init?: RequestInit,
  options?: ProxyFetchOptions
): Promise<Response> {
  const env = options?.env ?? process.env;
  const fallbackFetch = options?.fetchImpl ?? globalThis.fetch;

  // Respect mocked fetch in unit tests unless caller explicitly opted into proxy transport testing
  if (options?.fetchImpl) {
    return options.fetchImpl(input, init);
  }
  if (!options?.forceProxyTransport && globalThis.fetch !== NATIVE_FETCH) {
    return globalThis.fetch(input, init);
  }

  let parsedTarget: URL;
  try {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    parsedTarget = new URL(rawUrl);
  } catch {
    return fallbackFetch(input, init);
  }

  const proxyUrl = resolveProxyUrlForTarget(parsedTarget, env);
  if (!proxyUrl) {
    return fallbackFetch(input, init);
  }

  return fetchViaProxy(parsedTarget, proxyUrl, init);
}
