import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenDiveEnvelope } from "../src/core/types.js";

// Lightweight synchronous React hook harness to exercise the real LiveCompanionCard
// component lifecycle (mic + 24kHz playback + transcript + WS subscription) without DOM deps.
interface HookState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps?: readonly unknown[] }>;
  memos: Array<{ value: unknown; deps?: readonly unknown[] }>;
  effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void; pending: boolean }>;
  stateCursor: number;
  refCursor: number;
  callbackCursor: number;
  memoCursor: number;
  effectCursor: number;
  rerenderScheduled: boolean;
}

const hookState: HookState = {
  states: [],
  refs: [],
  callbacks: [],
  memos: [],
  effects: [],
  stateCursor: 0,
  refCursor: 0,
  callbackCursor: 0,
  memoCursor: 0,
  effectCursor: 0,
  rerenderScheduled: false
};

function depsEqual(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((item, idx) => Object.is(item, next[idx]));
}

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  const patched = {
    ...actual,
    useState<T>(init: T | (() => T)) {
      const idx = hookState.stateCursor++;
      if (!(idx in hookState.states)) {
        hookState.states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookState.states[idx] as T;
        const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          hookState.states[idx] = resolved;
          hookState.rerenderScheduled = true;
        }
      };
      return [hookState.states[idx] as T, setState] as const;
    },
    useRef<T>(init: T) {
      const idx = hookState.refCursor++;
      if (!(idx in hookState.refs)) {
        hookState.refs[idx] = { current: init };
      }
      return hookState.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const idx = hookState.callbackCursor++;
      const prev = hookState.callbacks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        hookState.callbacks[idx] = { fn, deps };
      }
      return hookState.callbacks[idx].fn as T;
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const idx = hookState.memoCursor++;
      const prev = hookState.memos[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        hookState.memos[idx] = { value: factory(), deps };
      }
      return hookState.memos[idx].value as T;
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = hookState.effectCursor++;
      const prev = hookState.effects[idx];
      if (!prev || !deps || !depsEqual(prev.deps, deps)) {
        hookState.effects[idx] = {
          deps,
          cleanup: prev?.cleanup,
          pending: true
        };
        pendingEffectFns[idx] = effect;
      }
    }
  };
  return {
    ...patched,
    default: patched
  };
});

let pendingEffectFns: Array<(() => void | (() => void)) | undefined> = [];

function resetHooks(): void {
  for (const eff of hookState.effects) {
    eff?.cleanup?.();
  }
  hookState.states = [];
  hookState.refs = [];
  hookState.callbacks = [];
  hookState.memos = [];
  hookState.effects = [];
  pendingEffectFns = [];
  hookState.stateCursor = 0;
  hookState.refCursor = 0;
  hookState.callbackCursor = 0;
  hookState.memoCursor = 0;
  hookState.effectCursor = 0;
  hookState.rerenderScheduled = false;
}

interface TreeNode {
  type?: unknown;
  props?: Record<string, unknown> & { children?: unknown; className?: string; onClick?: () => unknown };
}

function findElements(node: unknown, predicate: (el: TreeNode) => boolean, out: TreeNode[] = []): TreeNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  const el = node as TreeNode;
  if (predicate(el)) out.push(el);
  if (el.props?.children) findElements(el.props.children, predicate, out);
  return out;
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (node && typeof node === "object") {
    return collectText((node as TreeNode).props?.children);
  }
  return "";
}

import { LiveCompanionCard } from "../src/ui/components/LiveCompanionCard.js";

function renderCard(props: Parameters<typeof LiveCompanionCard>[0]): unknown {
  let tree: unknown = null;
  for (let pass = 0; pass < 8; pass += 1) {
    hookState.stateCursor = 0;
    hookState.refCursor = 0;
    hookState.callbackCursor = 0;
    hookState.memoCursor = 0;
    hookState.effectCursor = 0;
    hookState.rerenderScheduled = false;
    tree = LiveCompanionCard(props);

    for (let i = 0; i < hookState.effects.length; i += 1) {
      const slot = hookState.effects[i];
      const fn = pendingEffectFns[i];
      if (slot?.pending && fn) {
        slot.cleanup?.();
        slot.pending = false;
        pendingEffectFns[i] = undefined;
        const nextCleanup = fn();
        slot.cleanup = typeof nextCleanup === "function" ? nextCleanup : undefined;
      }
    }
    if (!hookState.rerenderScheduled) break;
  }
  return tree;
}

const origWindow = (globalThis as { window?: unknown }).window;
const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const origFetch = globalThis.fetch;

beforeEach(() => {
  resetHooks();
});

afterEach(() => {
  resetHooks();
  (globalThis as { window?: unknown }).window = origWindow;
  if (origNavigatorDesc) {
    Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
  }
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe("LiveCompanionCard component-level cross-generation resource release", () => {
  it("retires gen-1 mic, aborted /api/live/mic fetch, 24kHz playback, and transcript when a connected gen-2 live.state arrives", async () => {
    const micTracks = [{ stopCalls: 0, stop() { this.stopCalls += 1; } }];
    const micStream = { getTracks: () => micTracks };
    const createdContexts: Array<{
      role: "playback" | "capture";
      sampleRate: number;
      closeCalls: number;
      sourceStopCalls: number;
    }> = [];
    let micCtxRef: { closeCalls: number } | null = null;
    let playbackCtxRef: { closeCalls: number; sourceStopCalls: number } | null = null;

    class MockAudioContext {
      sampleRate: number;
      currentTime = 0;
      state = "running";
      destination = { kind: "destination" };
      record: (typeof createdContexts)[number];

      constructor(opts?: { sampleRate?: number }) {
        this.sampleRate = opts?.sampleRate ?? 48000;
        this.record = {
          role: "playback",
          sampleRate: this.sampleRate,
          closeCalls: 0,
          sourceStopCalls: 0
        };
        createdContexts.push(this.record);
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        this.record.closeCalls += 1;
        return Promise.resolve();
      }
      createMediaStreamSource() {
        this.record.role = "capture";
        micCtxRef = this.record;
        return { connect() {}, disconnect() {} };
      }
      createScriptProcessor() {
        return { onaudioprocess: null, connect() {}, disconnect() {} };
      }
      createBuffer(_ch: number, length: number, rate: number) {
        this.record.role = "playback";
        this.record.sampleRate = rate;
        playbackCtxRef = this.record;
        const buf = new Float32Array(length);
        return { duration: length / rate, getChannelData: () => buf };
      }
      createBufferSource() {
        const rec = this.record;
        return {
          buffer: null,
          onended: null,
          connect() {},
          disconnect() {},
          start() {},
          stop() {
            rec.sourceStopCalls += 1;
          }
        };
      }
    }

    (globalThis as { window?: unknown }).window = { AudioContext: MockAudioContext };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => micStream)
        }
      }
    });

    const micSignals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: string, init?: RequestInit) => {
      if (init?.signal) micSignals.push(init.signal);
      // Keep the /api/live/mic request pending so cross-generation invalidation must abort it.
      return new Promise(() => {});
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    let emitEvent: ((env: OpenDiveEnvelope) => void) | null = null;
    const props: Parameters<typeof LiveCompanionCard>[0] = {
      lang: "en-US",
      platform: "macos",
      nativeAudioPlayback: false,
      wsConnected: true,
      initialProviders: [{ id: "qwen-omni-realtime", label: "Qwen Omni", ready: true }],
      initialStatus: {
        serverInstanceId: "server-a",
        serverStartedAt: 1_700_000_000_000,
        sessionGeneration: 1,
        statusRevision: 1,
        active: true,
        phase: "active",
        state: "connected",
        provider: "qwen-omni-realtime",
        ready: true
      },
      onSubscribeLiveEvents: (listener) => {
        emitEvent = listener;
        return () => {
          emitEvent = null;
        };
      },
      onSendWs: vi.fn()
    };

    let tree = renderCard(props);
    expect(emitEvent).toBeTypeOf("function");

    // 1. Trigger browser mic toggle button -> starts getUserMedia + pending /api/live/mic POST
    const micButtons = findElements(
      tree,
      (el) =>
        el.type === "button" &&
        typeof el.props?.className === "string" &&
        el.props.className.includes("live-tactile-icon-btn")
    );
    expect(micButtons.length).toBeGreaterThanOrEqual(1);
    void micButtons[0].props!.onClick!();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(micSignals).toHaveLength(1);
    expect(micSignals[0].aborted).toBe(false);

    // 2. Receive gen-1 assistant transcript + 24kHz audio chunk
    const pcm24k = Buffer.alloc(4800 * 2).toString("base64");
    emitEvent!({
      id: "evt_1",
      session: "sess_1",
      type: "live.assistant_text",
      data: {
        serverInstanceId: "server-a",
        serverStartedAt: 1_700_000_000_000,
        sessionGeneration: 1,
        statusRevision: 2,
        active: true,
        state: "connected",
        provider: "qwen-omni-realtime",
        text: "GEN1_TRANSCRIPT_MARKER",
        final: true
      },
      ts: Date.now()
    });
    emitEvent!({
      id: "evt_2",
      session: "sess_1",
      type: "output.audio.delta",
      data: {
        audio: pcm24k,
        sampleRateHz: 24000,
        live: true,
        serverInstanceId: "server-a",
        sessionGeneration: 1
      },
      ts: Date.now()
    });
    tree = renderCard(props);
    expect(collectText(tree)).toContain("GEN1_TRANSCRIPT_MARKER");
    expect(playbackCtxRef).not.toBeNull();
    expect(micCtxRef).not.toBeNull();

    // 3. Emit connected gen-2 live.state -> must release all gen-1 resources and clear transcript
    emitEvent!({
      id: "evt_3",
      session: "sess_1",
      type: "live.state",
      data: {
        serverInstanceId: "server-a",
        serverStartedAt: 1_700_000_000_000,
        sessionGeneration: 2,
        statusRevision: 1,
        active: true,
        state: "connected",
        provider: "qwen-omni-realtime"
      },
      ts: Date.now()
    });
    tree = renderCard(props);

    expect(micSignals[0].aborted).toBe(true);
    expect(micTracks[0].stopCalls).toBe(1);
    expect(micCtxRef!.closeCalls).toBe(1);
    expect(playbackCtxRef!.sourceStopCalls).toBeGreaterThanOrEqual(1);
    expect(playbackCtxRef!.closeCalls).toBe(1);
    expect(collectText(tree)).not.toContain("GEN1_TRANSCRIPT_MARKER");
  });
});
