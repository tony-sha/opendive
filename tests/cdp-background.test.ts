import { describe, expect, it } from "vitest";
import vm from "node:vm";
import {
  cdpCaptureScreenshot,
  cdpClickSelector,
  cdpPressKey,
  cdpScroll,
  cdpTypeSelector,
  resolveCdpModifierMask,
  resolveCdpPageIdStrict,
  sendCdpCommandsBatch,
  type CdpPageInfo,
  type CdpWebSocketLike
} from "../src/adapters/cdp-bridge.js";
import { BACKGROUND_CONTROL_ERROR_CODES } from "../src/core/background-errors.js";
import { HybridExecutor } from "../src/core/hybrid-executor.js";

function createMockWsFactory(
  handler: (
    req: { id: number; method: string; params?: Record<string, unknown> },
    wsUrl: string
  ) => { result?: Record<string, unknown>; error?: { code?: number; message?: string } }
) {
  const connections: Array<{
    wsUrl: string;
    requests: Array<{ id: number; method: string; params?: Record<string, unknown> }>;
    closed: boolean;
  }> = [];

  const factory = (wsUrl: string): CdpWebSocketLike => {
    const conn = {
      wsUrl,
      requests: [] as Array<{ id: number; method: string; params?: Record<string, unknown> }>,
      closed: false
    };
    connections.push(conn);
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    };

    const ws: CdpWebSocketLike = {
      readyState: 1,
      send(data: string) {
        const parsed = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> };
        conn.requests.push(parsed);
        const reply = handler(parsed, wsUrl);
        queueMicrotask(() => {
          emit(
            "message",
            JSON.stringify({
              id: parsed.id,
              ...(reply.error ? { error: reply.error } : { result: reply.result ?? {} })
            })
          );
        });
      },
      close() {
        conn.closed = true;
        ws.readyState = 3;
      },
      on(event, listener) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
      off(event, listener) {
        listeners.get(event)?.delete(listener);
      }
    };
    return ws;
  };

  return { factory, connections };
}

function makeMockFetch(
  pages: CdpPageInfo[],
  browserWsUrl = "ws://127.0.0.1:9222/devtools/browser/root"
): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/json/version")) {
      return new Response(
        JSON.stringify({
          Browser: "Chrome/132.0.0.0",
          webSocketDebuggerUrl: browserWsUrl
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/json/list")) {
      return new Response(JSON.stringify(pages), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };
}

describe("v1.2 CDP Background Control", () => {
  const normalPage: CdpPageInfo = {
    id: "p-docs",
    type: "page",
    title: "OpenDive Docs",
    url: "https://example.com/docs",
    webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/p-docs"
  };

  it("executes sendCdpCommandsBatch sequentially over a single WebSocket and closes cleanly", async () => {
    const mock = createMockWsFactory((req) => ({ result: { echoed: req.method } }));
    const results = await sendCdpCommandsBatch(
      "ws://127.0.0.1:9222/devtools/page/p-docs",
      [
        { method: "Page.enable" },
        { method: "Page.getLayoutMetrics" }
      ],
      { webSocketFactory: mock.factory }
    );

    expect(mock.connections).toHaveLength(1);
    expect(mock.connections[0]?.requests.map((r) => r.method)).toEqual([
      "Page.enable",
      "Page.getLayoutMetrics"
    ]);
    expect(mock.connections[0]?.closed).toBe(true);
    expect(results).toEqual([{ echoed: "Page.enable" }, { echoed: "Page.getLayoutMetrics" }]);
  });

  it("captures screenshot on a single WS with layout metrics clip.scale and enforces maxBase64Chars", async () => {
    let captureCount = 0;
    const mock = createMockWsFactory((req) => {
      if (req.method === "Target.getTargets") {
        return { result: { targetInfos: [{ targetId: "p-docs", browserContextId: "default-ctx" }] } };
      }
      if (req.method === "Target.getBrowserContexts") {
        return { result: { browserContextIds: [] } };
      }
      if (req.method === "Page.getLayoutMetrics") {
        return {
          result: {
            cssVisualViewport: { clientWidth: 2880, clientHeight: 1620, pageX: 0, pageY: 0 }
          }
        };
      }
      if (req.method === "Page.captureScreenshot") {
        captureCount += 1;
        // First call returns oversized payload, second returns compact payload
        const data = captureCount === 1 ? "A".repeat(200) : "B".repeat(50);
        return { result: { data } };
      }
      return { result: {} };
    });

    const res = await cdpCaptureScreenshot("p-docs", {
      fetchImpl: makeMockFetch([normalPage]),
      webSocketFactory: mock.factory,
      maxImageEdge: 1440,
      maxBase64Chars: 100
    });

    expect(res.ok).toBe(true);
    expect(res.format).toBe("jpeg");
    expect(res.base64?.length).toBe(50);
    expect(res.dataUrl).toBe(`data:image/jpeg;base64,${"B".repeat(50)}`);
    expect(captureCount).toBe(2);

    const pageConn = mock.connections.find((c) => c.wsUrl.includes("/page/p-docs"));
    expect(pageConn).toBeDefined();
    expect(pageConn?.requests[0]?.method).toBe("Page.getLayoutMetrics");
    expect(pageConn?.requests[1]?.method).toBe("Page.captureScreenshot");
    expect(pageConn?.requests[1]?.params).toMatchObject({
      format: "jpeg",
      fromSurface: true,
      clip: { x: 0, y: 0, width: 2880, height: 1620, scale: 0.5 }
    });
    expect(pageConn?.closed).toBe(true);
  });

  it("negates scroll deltaY strictly (OpenDive < 0 down -> CDP > 0 down) and defaults to viewport center", async () => {
    const mock = createMockWsFactory((req) => {
      if (req.method === "Target.getTargets") return { result: { targetInfos: [] } };
      if (req.method === "Page.getLayoutMetrics") {
        return { result: { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } } };
      }
      return { result: {} };
    });

    const res = await cdpScroll(
      "p-docs",
      { deltaY: -240 },
      { fetchImpl: makeMockFetch([normalPage]), webSocketFactory: mock.factory }
    );

    expect(res.ok).toBe(true);
    expect(res.detail).toEqual({ x: 500, y: 400, deltaX: 0, deltaY: 240 });

    const pageConn = mock.connections.find((c) => c.wsUrl.includes("/page/p-docs"));
    const wheelReq = pageConn?.requests.find((r) => r.method === "Input.dispatchMouseEvent");
    expect(wheelReq?.params).toEqual({
      type: "mouseWheel",
      x: 500,
      y: 400,
      deltaX: 0,
      deltaY: 240
    });
  });

  it("maps modifier bitmasks (1=Alt, 2=Ctrl, 4=Meta, 8=Shift) and sends rawKeyDown + keyUp on single WS", async () => {
    expect(resolveCdpModifierMask(["alt"])).toBe(1);
    expect(resolveCdpModifierMask(["ctrl"])).toBe(2);
    expect(resolveCdpModifierMask(["meta"])).toBe(4);
    expect(resolveCdpModifierMask(["shift"])).toBe(8);
    expect(resolveCdpModifierMask(["alt", "ctrl", "cmd", "shift"])).toBe(15);

    const mock = createMockWsFactory((req) => {
      if (req.method === "Target.getTargets") return { result: { targetInfos: [] } };
      return { result: {} };
    });

    const res = await cdpPressKey(
      "p-docs",
      { key: "k", modifiers: ["cmd", "shift"] },
      { fetchImpl: makeMockFetch([normalPage]), webSocketFactory: mock.factory }
    );

    expect(res.ok).toBe(true);
    const pageConn = mock.connections.find((c) => c.wsUrl.includes("/page/p-docs"));
    expect(pageConn?.requests.map((r) => r.method)).toEqual([
      "Input.dispatchKeyEvent",
      "Input.dispatchKeyEvent"
    ]);
    expect(pageConn?.requests[0]?.params).toMatchObject({
      type: "rawKeyDown",
      key: "K",
      code: "KeyK",
      modifiers: 12,
      windowsVirtualKeyCode: 75
    });
    expect(pageConn?.requests[1]?.params).toMatchObject({
      type: "keyUp",
      key: "K",
      code: "KeyK",
      modifiers: 12
    });
    expect(pageConn?.closed).toBe(true);
  });

  it("blocks privileged URLs, incognito browserContextId, and sensitive password/OTP/card inputs", async () => {
    const privilegedPages: CdpPageInfo[] = [
      { ...normalPage, id: "p-chrome", url: "chrome://settings" },
      { ...normalPage, id: "p-edge", url: "edge://settings" },
      { ...normalPage, id: "p-about", url: "about:blank" },
      { ...normalPage, id: "p-file", url: "file:///etc/passwd" }
    ];

    const emptyMock = createMockWsFactory(() => ({ result: {} }));
    for (const p of privilegedPages) {
      const res = await cdpClickSelector(p.id, "#btn", {
        fetchImpl: makeMockFetch([p]),
        webSocketFactory: emptyMock.factory
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("PRIVACY_BLOCKED");
      expect(res.fallbackRecommended).toBe(false);
    }
    expect(emptyMock.connections).toHaveLength(0);

    // Incognito detection via Target.getTargets + Target.getBrowserContexts
    const incMock = createMockWsFactory((req) => {
      if (req.method === "Target.getTargets") {
        return {
          result: {
            targetInfos: [{ targetId: "p-docs", browserContextId: "incognito-ctx-9" }]
          }
        };
      }
      if (req.method === "Target.getBrowserContexts") {
        return {
          result: { browserContextIds: ["incognito-ctx-9"] }
        };
      }
      return { result: {} };
    });

    const incBlocked = await cdpTypeSelector("p-docs", "#q", "secret", {
      fetchImpl: makeMockFetch([normalPage]),
      webSocketFactory: incMock.factory
    });
    expect(incBlocked.ok).toBe(false);
    expect(incBlocked.code).toBe("PRIVACY_BLOCKED");
    expect(incBlocked.fallbackRecommended).toBe(false);
    expect(incMock.connections.some((c) => c.wsUrl.includes("/page/p-docs"))).toBe(false);

    // Actually execute the generated Runtime.evaluate JS against a fake DOM to verify sensitive inputs are blocked
    const sensitiveDomMock = createMockWsFactory((req) => {
      if (req.method === "Target.getTargets") return { result: { targetInfos: [] } };
      if (req.method === "Runtime.evaluate") {
        const expr = String(req.params?.expression ?? "");
        const makeEl = (attrs: Record<string, string>, wts = "none") => ({
          tagName: "INPUT",
          getAttribute: (k: string) => attrs[k] ?? null,
          type: attrs.type ?? "text",
          value: "",
          focus() {},
          click() {},
          dispatchEvent() {},
          scrollIntoView() {},
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
          _wts: wts
        });
        const elements: Record<string, ReturnType<typeof makeEl>> = {
          "#pw": makeEl({ type: "password" }),
          "#otp": makeEl({ type: "text", autocomplete: "one-time-code" }),
          "#cc": makeEl({ type: "text", autocomplete: "cc-number" }),
          "#masked": makeEl({ type: "text" }, "disc")
        };
        const sandbox = {
          location: { href: "https://example.com/login" },
          document: {
            title: "Login",
            querySelector: (sel: string) => elements[sel] ?? null
          },
          window: {
            getComputedStyle: (el: { _wts: string }) => ({ webkitTextSecurity: el._wts }),
            HTMLInputElement: { prototype: {} },
            HTMLTextAreaElement: { prototype: {} }
          },
          Event: class {},
          KeyboardEvent: class {},
          MouseEvent: class {}
        };
        const value = vm.runInNewContext(expr, sandbox);
        return { result: { result: { value } } };
      }
      return { result: {} };
    });

    for (const sel of ["#pw", "#otp", "#cc", "#masked"]) {
      const clickBlocked = await cdpClickSelector("p-docs", sel, {
        fetchImpl: makeMockFetch([normalPage]),
        webSocketFactory: sensitiveDomMock.factory
      });
      expect(clickBlocked.ok).toBe(false);
      expect(clickBlocked.code).toBe("PRIVACY_BLOCKED");
      expect(clickBlocked.fallbackRecommended).toBe(false);

      const typeBlocked = await cdpTypeSelector("p-docs", sel, "123456", {
        fetchImpl: makeMockFetch([normalPage]),
        webSocketFactory: sensitiveDomMock.factory
      });
      expect(typeBlocked.ok).toBe(false);
      expect(typeBlocked.code).toBe("PRIVACY_BLOCKED");
      expect(typeBlocked.fallbackRecommended).toBe(false);
    }
  });

  it("fails closed with CDP_TARGET_AMBIGUOUS instead of silently picking pages[0] in background mode", async () => {
    const twoPages: CdpPageInfo[] = [
      { ...normalPage, id: "p-1", title: "Tab One", url: "https://a.example.com" },
      { ...normalPage, id: "p-2", title: "Tab Two", url: "https://b.example.com" }
    ];

    const ambig = resolveCdpPageIdStrict(twoPages, { background: true });
    expect(ambig.ok).toBe(false);
    if (!ambig.ok) {
      expect(ambig.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS);
    }

    const exact = resolveCdpPageIdStrict(twoPages, {
      title: "Tab Two",
      background: true
    });
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      expect(exact.page.id).toBe("p-2");
    }

    const executor = new HybridExecutor();
    const mock = createMockWsFactory(() => ({ result: {} }));
    const res = await executor.executeBrowserAction(
      { action: "click_dom", selector: "#btn" },
      {
        background: true,
        cdpOptions: {
          fetchImpl: makeMockFetch(twoPages),
          webSocketFactory: mock.factory
        }
      }
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.CDP_TARGET_AMBIGUOUS);
    expect(mock.connections).toHaveLength(0);
  });
});
