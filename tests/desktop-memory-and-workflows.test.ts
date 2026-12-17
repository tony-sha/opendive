import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesktopMemoryError,
  DesktopMemoryStore,
  detectSensitiveMemoryContent,
  resolveDesktopMemoryDbPath
} from "../src/core/desktop-memory.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import {
  MAX_WORKFLOW_RUNS,
  resolveWorkflowsPath,
  WorkflowEngine,
  WorkflowValidationError,
  type WorkflowStepExecutors
} from "../src/core/workflow-engine.js";
import { handleMemoryWorkflowRoutesRequest } from "../src/server/memory-workflow-routes.js";

const tempDirs: string[] = [];
const serversToClose: http.Server[] = [];

function createTempDir(): string {
  const dir = makeSafeTempDirSync("opendive-mem-wf-");
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>
): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled && !res.writableEnded) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });
  serversToClose.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server");
  }
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (serversToClose.length > 0) {
    const s = serversToClose.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Local Personal Desktop Memory (SQLite, Privacy, Recall)", () => {
  it("resolves memory.sqlite3 path with OPENDIVE_DATA_DIR isolation", () => {
    expect(
      resolveDesktopMemoryDbPath({
        env: { OPENDIVE_DATA_DIR: "/tmp/od-isolated" }
      })
    ).toBe(path.resolve("/tmp/od-isolated/memory.sqlite3"));

    expect(
      resolveDesktopMemoryDbPath({
        persistPath: "/tmp/od-persist/.opendive-state.json",
        env: {}
      })
    ).toBe(path.resolve("/tmp/od-persist/memory.sqlite3"));
  });

  it("persists real SQLite memory.sqlite3 with 0600 permissions and supports full CRUD", () => {
    const dataDir = createTempDir();
    const store = new DesktopMemoryStore({ env: { OPENDIVE_DATA_DIR: dataDir } });

    try {
      expect(store.backend).toBe("sqlite");
      expect(store.dbPath).toBe(path.join(dataDir, "memory.sqlite3"));
      expect(fs.existsSync(store.dbPath)).toBe(true);
      expect(fs.readFileSync(store.dbPath).subarray(0, 15).toString("utf8")).toBe(
        "SQLite format 3"
      );
      expect(fs.statSync(store.dbPath).mode & 0o777).toBe(0o600);

      const m1 = store.addMemory({
        category: "contact_alias",
        label: "设计搭子",
        value: "@design-partner",
        app: "Slack",
        tags: ["设计", "UI"],
        notes: "同步设计稿用"
      });
      const m2 = store.addMemory({
        category: "workspace_path",
        label: "Project Alpha",
        value: "/Users/dev/projects/alpha",
        app: "Cursor",
        tags: ["repo", "alpha"]
      });
      const m3 = store.addMemory({
        category: "app_preference",
        label: "Preferred Browser",
        value: "Arc",
        app: "Arc",
        tags: ["browser", "web"]
      });
      const m4 = store.addMemory({
        category: "habit_note",
        label: "Morning Standup",
        value: "Check sprint board before posting daily update",
        tags: ["standup", "morning"]
      });

      expect(store.listMemories().length).toBe(4);
      expect(store.listMemories({ category: "workspace_path" }).map((m) => m.id)).toEqual([
        m2.id
      ]);
      expect(store.listMemories({ q: "arc" }).map((m) => m.id)).toEqual([m3.id]);

      const updated = store.updateMemory(m1.id, {
        value: "@design-lead",
        notes: "Updated handle"
      });
      expect(updated.value).toBe("@design-lead");
      expect(updated.notes).toBe("Updated handle");
      expect(store.getMemory(m1.id)?.value).toBe("@design-lead");

      // Reload from disk to verify persistence
      store.close();
      const reloaded = new DesktopMemoryStore({ env: { OPENDIVE_DATA_DIR: dataDir } });
      try {
        expect(reloaded.listMemories().length).toBe(4);
        expect(reloaded.getMemory(m4.id)?.value).toContain("sprint board");

        expect(reloaded.deleteMemory(m4.id)).toBe(true);
        expect(reloaded.deleteMemory("nonexistent")).toBe(false);
        expect(reloaded.listMemories().length).toBe(3);

        const clearedCat = reloaded.clearMemories("app_preference");
        expect(clearedCat).toBe(1);
        expect(reloaded.listMemories().length).toBe(2);

        const clearedAll = reloaded.clearMemories();
        expect(clearedAll).toBe(2);
        expect(reloaded.listMemories()).toEqual([]);
      } finally {
        reloaded.close();
      }
    } finally {
      store.close();
    }
  });

  it("supports JSONL fallback backend with 0600 permissions", () => {
    const dataDir = createTempDir();
    const store = new DesktopMemoryStore({
      env: { OPENDIVE_DATA_DIR: dataDir },
      forceJsonl: true
    });
    expect(store.backend).toBe("jsonl");

    const added = store.addMemory({
      category: "workspace_path",
      label: "Fallback Repo",
      value: "/Users/dev/fallback"
    });
    const jsonlPath = `${store.dbPath}.jsonl`;
    expect(fs.existsSync(jsonlPath)).toBe(true);
    expect(fs.statSync(jsonlPath).mode & 0o777).toBe(0o600);

    const reloaded = new DesktopMemoryStore({
      env: { OPENDIVE_DATA_DIR: dataDir },
      forceJsonl: true
    });
    expect(reloaded.getMemory(added.id)?.value).toBe("/Users/dev/fallback");
    expect(reloaded.deleteMemory(added.id)).toBe(true);
    expect(reloaded.listMemories()).toEqual([]);
  });

  it("intercepts and rejects secrets, API keys, private keys, JWTs, and passwords on write", () => {
    const store = new DesktopMemoryStore({ dbPath: ":memory:" });
    try {
      const secretSamples = [
        "sk-test-1234567890abcdef1234",
        "ghp_fakeToken1234567890abcdef",
        "AIzaSyFakeKey1234567890abcdef12345",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
        "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signaturePart1234",
        "api_key=superSecretValue123",
        "密码：MySecretPass99!",
        "P@ssw0rd!2025#xyz"
      ];

      for (const secret of secretSamples) {
        expect(detectSensitiveMemoryContent(secret).sensitive).toBe(true);
        expect(() =>
          store.addMemory({
            category: "habit_note",
            label: "Note",
            value: secret
          })
        ).toThrowError(DesktopMemoryError);
      }

      // Secret in notes/tags/label must also be rejected
      expect(() =>
        store.addMemory({
          category: "contact_alias",
          label: "Dev Contact",
          value: "@dev-user",
          notes: "token=secretTokenValue999"
        })
      ).toThrowError(/SECRET_DETECTED|credential|token/i);

      // Normal project paths and handles must succeed without false positives
      const safe = store.addMemory({
        category: "workspace_path",
        label: "Workspace2025",
        value: "/Users/dev/Documents/my-project-v2",
        app: "Cursor",
        notes: "Run npm test before commit"
      });
      expect(safe.id).toBeTruthy();

      // Secret injection via updateMemory must also be blocked
      expect(() =>
        store.updateMemory(safe.id, { notes: "ghp_fakeToken1234567890abcdef" })
      ).toThrowError(DesktopMemoryError);
      expect(store.getMemory(safe.id)?.notes).toBe("Run npm test before commit");
    } finally {
      store.close();
    }
  });

  it("strictly forbids both reads and writes when incognito mode is enabled", () => {
    const store = new DesktopMemoryStore({ dbPath: ":memory:" });
    try {
      const existing = store.addMemory({
        category: "app_preference",
        label: "Browser",
        value: "Arc",
        app: "Arc"
      });

      store.setIncognito(true);
      expect(store.isIncognito()).toBe(true);

      // Reads return empty / null / blocked
      expect(store.listMemories()).toEqual([]);
      expect(store.getMemory(existing.id)).toBeNull();
      const resolved = store.resolveMemoryContextForPrompt("Open browser", "Arc");
      expect(resolved.blockedByIncognito).toBe(true);
      expect(resolved.memories).toEqual([]);
      expect(resolved.promptText).toBe("");

      // All write mutations throw INCOGNITO_BLOCKED
      expect(() =>
        store.addMemory({
          category: "habit_note",
          label: "Temp",
          value: "Should not persist"
        })
      ).toThrowError(/Incognito/i);
      expect(() => store.updateMemory(existing.id, { value: "Safari" })).toThrowError(
        /Incognito/i
      );
      expect(() => store.deleteMemory(existing.id)).toThrowError(/Incognito/i);
      expect(() => store.clearMemories()).toThrowError(/Incognito/i);

      // Disabling incognito restores access to original data intact
      store.setIncognito(false);
      expect(store.listMemories().length).toBe(1);
      expect(store.getMemory(existing.id)?.value).toBe("Arc");
    } finally {
      store.close();
    }
  });

  it("recalls Top-5 relevant memories with bilingual compact prompt formatting", () => {
    const store = new DesktopMemoryStore({ dbPath: ":memory:" });
    try {
      store.addMemory({
        category: "contact_alias",
        label: "后端负责人",
        value: "@backend-lead",
        app: "Slack",
        tags: ["接口", "服务端"]
      });
      store.addMemory({
        category: "contact_alias",
        label: "设计搭子",
        value: "@design-buddy",
        app: "Slack",
        tags: ["设计", "figma"]
      });
      store.addMemory({
        category: "workspace_path",
        label: "Seafan Repo",
        value: "/Users/dev/workspaces/seafan",
        app: "Cursor",
        tags: ["seafan", "opendive"]
      });
      store.addMemory({
        category: "app_preference",
        label: "常用浏览器",
        value: "Arc",
        app: "Arc",
        tags: ["browser", "浏览器"]
      });
      store.addMemory({
        category: "habit_note",
        label: "Slack 沟通习惯",
        value: "发消息前用 Cmd+K 搜索频道",
        app: "Slack",
        tags: ["slack", "沟通"]
      });
      // Add 4 extra filler memories that match "Slack" / "project" to test Top-5 cap
      for (let i = 1; i <= 4; i++) {
        store.addMemory({
          category: "habit_note",
          label: `Slack Rule ${i}`,
          value: `Rule detail ${i}`,
          app: "Slack",
          tags: ["slack"]
        });
      }

      const zhRes = store.resolveMemoryContextForPrompt(
        "在 Slack 给设计搭子发消息确认 Figma 图稿",
        "Slack"
      );
      expect(zhRes.blockedByIncognito).toBe(false);
      expect(zhRes.memories.length).toBe(5);
      expect(zhRes.memories[0].label).toBe("设计搭子");
      expect(zhRes.promptText).toContain("[本地桌面记忆");
      expect(zhRes.promptText).toContain("设计搭子 -> Slack: @design-buddy");

      const enRes = store.resolveMemoryContextForPrompt(
        "Open the Seafan repo in Cursor",
        "Cursor"
      );
      expect(enRes.memories.length).toBeGreaterThanOrEqual(1);
      expect(enRes.memories[0].label).toBe("Seafan Repo");
      expect(enRes.promptText).toContain("[Local Desktop Memory");
      expect(enRes.promptText).toContain("/Users/dev/workspaces/seafan");
    } finally {
      store.close();
    }
  });
});

describe("Multi-Step Composable Workflow Engine", () => {
  it("persists workflows.json with 0600 permissions and OPENDIVE_DATA_DIR isolation", () => {
    const dataDir = createTempDir();
    expect(resolveWorkflowsPath({ env: { OPENDIVE_DATA_DIR: dataDir } })).toBe(
      path.join(dataDir, "workflows.json")
    );

    const engine = new WorkflowEngine({ env: { OPENDIVE_DATA_DIR: dataDir } });
    const saved = engine.saveWorkflow({
      id: "wf-demo",
      name: "Daily Triage",
      defaultVars: { channel: "#ops" },
      steps: [
        { id: "read_tab", kind: "browser_cdp", action: "read", url: "https://example.com" },
        { id: "summarize", kind: "ask_screen", question: "Summarize {{prev.output}}" }
      ]
    });

    expect(saved.id).toBe("wf-demo");
    expect(fs.existsSync(engine.filePath!)).toBe(true);
    expect(fs.statSync(engine.filePath!).mode & 0o777).toBe(0o600);

    const reloaded = new WorkflowEngine({ env: { OPENDIVE_DATA_DIR: dataDir } });
    expect(reloaded.getWorkflow("wf-demo")?.steps.length).toBe(2);
    expect(reloaded.deleteWorkflow("wf-demo")).toBe(true);
    expect(reloaded.listWorkflows()).toEqual([]);
  });

  it("chains all 7 step types with variable interpolation and conditional skipping", async () => {
    const dataDir = createTempDir();
    const calls: string[] = [];

    const executors: WorkflowStepExecutors = {
      browserCdp: async (step) => {
        calls.push(`browser_cdp:${step.url}`);
        return "Issue #42: URGENT memory leak";
      },
      askScreen: async (step) => {
        calls.push(`ask_screen:${step.question}`);
        return `Summary -> ${step.question}`;
      },
      mcpTool: async (step) => {
        calls.push(`mcp_tool:${step.serverId}.${step.toolName}:${JSON.stringify(step.arguments)}`);
        return `Ticket created for ${String(step.arguments?.title ?? "")}`;
      },
      macro: async (step) => {
        calls.push(`macro:${step.macroId}:${JSON.stringify(step.params)}`);
        return "Macro done";
      },
      desktopPrompt: async (step) => {
        calls.push(`desktop_prompt:${step.prompt}`);
        return "Should have been skipped";
      },
      confirmGate: async (step) => {
        calls.push(`confirm_gate:${step.message}`);
        return { approved: true, reason: "Operator approved" };
      },
      notify: async (step) => {
        calls.push(`notify:${step.title}:${step.message}`);
        return "Notified";
      }
    };

    const engine = new WorkflowEngine({
      env: { OPENDIVE_DATA_DIR: dataDir },
      executors
    });

    const wf = engine.saveWorkflow({
      name: "Full Heterogeneous Chain",
      defaultVars: { repo: "seafan", targetApp: "Slack" },
      steps: [
        {
          id: "s1",
          kind: "browser_cdp",
          action: "read",
          url: "https://tracker.local/{{vars.repo}}"
        },
        {
          id: "s2",
          kind: "ask_screen",
          question: "Analyze: {{prev.output}}"
        },
        {
          id: "s3_urgent_mcp",
          kind: "mcp_tool",
          serverId: "tracker",
          toolName: "create_issue",
          condition: { ifContains: "URGENT", ifRegex: "/Issue #\\d+/i" },
          arguments: { title: "{{steps.s1.output}}", notes: "{{prev.output}}" }
        },
        {
          id: "s4_skip_if_not_contains",
          kind: "desktop_prompt",
          prompt: "Open {{vars.targetApp}}",
          condition: { ifNotContains: "Ticket created" }
        },
        {
          id: "s5_macro",
          kind: "macro",
          macroId: "macro-post",
          params: { text: "{{steps.s3_urgent_mcp.output}}" }
        },
        {
          id: "s6_gate",
          kind: "confirm_gate",
          message: "Send notification for {{steps.s1.output}}?"
        },
        {
          id: "s7_notify",
          kind: "notify",
          title: "Workflow Complete",
          message: "{{steps.s5_macro.output}} | {{vars.repo}}"
        }
      ]
    });

    const run = await engine.runWorkflow(wf.id, { vars: { repo: "opendive" } });
    expect(run.ok).toBe(true);
    expect(run.status).toBe("completed");
    expect(run.steps.map((s) => s.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "skipped",
      "completed",
      "completed",
      "completed"
    ]);
    // Step 4 was skipped, so desktop_prompt was never called
    expect(calls.some((c) => c.startsWith("desktop_prompt:"))).toBe(false);
    // Step 3 received interpolated steps.s1.output and prev.output
    expect(calls[2]).toContain("Issue #42: URGENT memory leak");
    expect(calls[2]).toContain("Summary -> Analyze: Issue #42: URGENT memory leak");
    // Step 5 still saw Step 3's output despite Step 4 being skipped
    expect(calls[3]).toContain("Ticket created for Issue #42: URGENT memory leak");
    // Step 7 received overridden runtime var
    expect(calls[5]).toBe("notify:Workflow Complete:Macro done | opendive");
  });

  it("immediately aborts workflow when confirm_gate rejects (or has no handler)", async () => {
    const dataDir = createTempDir();
    const afterGateSpy = vi.fn(async () => "ran");

    const engine = new WorkflowEngine({
      env: { OPENDIVE_DATA_DIR: dataDir },
      executors: {
        browserCdp: async () => "Page content",
        confirmGate: async () => ({ approved: false, reason: "User clicked Reject" }),
        desktopPrompt: afterGateSpy
      }
    });

    const wf = engine.saveWorkflow({
      name: "Gate Abort Test",
      steps: [
        { id: "read", kind: "browser_cdp", action: "read" },
        { id: "gate", kind: "confirm_gate", message: "Proceed with risky action?" },
        { id: "act", kind: "desktop_prompt", prompt: "Click delete" }
      ]
    });

    const run = await engine.runWorkflow(wf.id);
    expect(run.ok).toBe(false);
    expect(run.status).toBe("aborted");
    expect(run.abortedAtStepId).toBe("gate");
    expect(run.error).toContain("User clicked Reject");
    expect(run.steps.map((s) => s.status)).toEqual(["completed", "rejected"]);
    expect(afterGateSpy).not.toHaveBeenCalled();

    // Missing confirmGate handler must fail closed as well
    const runNoHandler = await engine.runWorkflow(wf, {
      executors: {
        browserCdp: async () => "Page content",
        confirmGate: undefined,
        desktopPrompt: afterGateSpy
      }
    });
    expect(runNoHandler.ok).toBe(false);
    expect(runNoHandler.status).toBe("aborted");
    expect(afterGateSpy).not.toHaveBeenCalled();
  });

  it("cancels running workflow via AbortSignal and retains at most 30 runs", async () => {
    const dataDir = createTempDir();
    const engine = new WorkflowEngine({ env: { OPENDIVE_DATA_DIR: dataDir } });

    const controller = new AbortController();
    const slowStepSpy = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve("too late"), 5000);
        })
    );
    const afterSpy = vi.fn(async () => "never");

    const wf = engine.saveWorkflow({
      name: "Abortable Workflow",
      steps: [
        { id: "slow", kind: "ask_screen", question: "Analyze" },
        { id: "after", kind: "notify", message: "done" }
      ]
    });

    setTimeout(() => controller.abort(), 25);
    const abortedRun = await engine.runWorkflow(wf.id, {
      signal: controller.signal,
      executors: { askScreen: slowStepSpy, notify: afterSpy }
    });
    expect(abortedRun.ok).toBe(false);
    expect(abortedRun.status).toBe("cancelled");
    expect(abortedRun.abortedAtStepId).toBe("slow");
    expect(afterSpy).not.toHaveBeenCalled();

    // Verify 30-run retention cap
    const fastWf = engine.saveWorkflow({
      name: "Fast Workflow",
      steps: [{ id: "step1", kind: "notify", message: "ok" }]
    });
    for (let i = 0; i < MAX_WORKFLOW_RUNS + 5; i++) {
      await engine.runWorkflow(fastWf.id, {
        executors: { notify: async () => `ok-${i}` }
      });
    }
    expect(engine.listRuns().length).toBe(MAX_WORKFLOW_RUNS);
    const reloaded = new WorkflowEngine({ env: { OPENDIVE_DATA_DIR: dataDir } });
    expect(reloaded.listRuns().length).toBe(MAX_WORKFLOW_RUNS);
  });

  it("validates invalid workflow definitions cleanly", () => {
    const engine = new WorkflowEngine({ workflowsPath: null });
    expect(() => engine.saveWorkflow({ name: "", steps: [] })).toThrowError(
      WorkflowValidationError
    );
    expect(() =>
      engine.saveWorkflow({
        name: "Bad Regex",
        steps: [
          {
            id: "s1",
            kind: "notify",
            message: "hi",
            condition: { ifRegex: "/[unclosed/" }
          }
        ]
      })
    ).toThrowError(WorkflowValidationError);
  });
});

describe("Memory & Workflow REST Routes", () => {
  it("serves /api/memory CRUD, clear, secret rejection, and incognito guards", async () => {
    const dataDir = createTempDir();
    const memoryStore = new DesktopMemoryStore({ env: { OPENDIVE_DATA_DIR: dataDir } });
    const workflowEngine = new WorkflowEngine({ env: { OPENDIVE_DATA_DIR: dataDir } });

    try {
      const baseUrl = await startTestServer((req, res) =>
        handleMemoryWorkflowRoutesRequest(req, res, {
          memoryStore,
          workflowEngine
        })
      );

      // POST /api/memory
      const createRes = await fetch(`${baseUrl}/api/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "contact_alias",
          label: "QA Partner",
          value: "@qa-partner",
          app: "Lark",
          tags: ["qa", "testing"]
        })
      });
      expect(createRes.status).toBe(200);
      const createData = (await createRes.json()) as {
        ok: boolean;
        memory: { id: string; value: string };
        memories: unknown[];
      };
      expect(createData.ok).toBe(true);
      expect(createData.memory.value).toBe("@qa-partner");
      const createdId = createData.memory.id;

      // Secret rejection -> 400
      const secretRes = await fetch(`${baseUrl}/api/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "habit_note",
          label: "Key",
          value: "sk-test-secret1234567890"
        })
      });
      expect(secretRes.status).toBe(400);

      // GET /api/memory & recall query
      const listRes = await fetch(`${baseUrl}/api/memory`);
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as { count: number; memories: unknown[] };
      expect(listData.count).toBe(1);

      const resolveRes = await fetch(
        `${baseUrl}/api/memory?instruction=${encodeURIComponent("Send message to QA Partner")}&app=Lark`
      );
      const resolveData = (await resolveRes.json()) as { promptText: string; count: number };
      expect(resolveData.count).toBe(1);
      expect(resolveData.promptText).toContain("@qa-partner");

      // Incognito blocks writes & hides reads
      memoryStore.setIncognito(true);
      const incogList = await fetch(`${baseUrl}/api/memory`);
      const incogListData = (await incogList.json()) as { incognito: boolean; memories: unknown[] };
      expect(incogListData.incognito).toBe(true);
      expect(incogListData.memories).toEqual([]);

      const incogPost = await fetch(`${baseUrl}/api/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "habit_note",
          label: "Blocked",
          value: "Should fail"
        })
      });
      expect(incogPost.status).toBe(403);
      memoryStore.setIncognito(false);

      // DELETE /api/memory/:id
      const delRes = await fetch(`${baseUrl}/api/memory/${encodeURIComponent(createdId)}`, {
        method: "DELETE"
      });
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { memories: unknown[] }).memories).toEqual([]);

      // Add another and test POST /api/memory/clear
      await fetch(`${baseUrl}/api/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "workspace_path",
          label: "Repo",
          value: "/Users/dev/repo"
        })
      });
      const clearRes = await fetch(`${baseUrl}/api/memory/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(clearRes.status).toBe(200);
      expect(((await clearRes.json()) as { deletedCount: number }).deletedCount).toBe(1);
    } finally {
      memoryStore.close();
    }
  });

  it("serves /api/workflows CRUD, /api/workflows/:id/run, and /api/workflows/runs", async () => {
    const dataDir = createTempDir();
    const memoryStore = new DesktopMemoryStore({ env: { OPENDIVE_DATA_DIR: dataDir } });
    const workflowEngine = new WorkflowEngine({ env: { OPENDIVE_DATA_DIR: dataDir } });

    try {
      const baseUrl = await startTestServer((req, res) =>
        handleMemoryWorkflowRoutesRequest(req, res, {
          memoryStore,
          workflowEngine,
          workflowExecutors: {
            browserCdp: async (step) => `Read ${step.url}`,
            notify: async (step) => `Notified: ${step.message}`
          }
        })
      );

      // POST /api/workflows
      const createRes = await fetch(`${baseUrl}/api/workflows`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "wf-route-1",
          name: "Check Docs",
          steps: [
            { id: "open", kind: "browser_cdp", action: "read", url: "https://example.org/{{vars.page}}" },
            { id: "done", kind: "notify", message: "{{prev.output}}" }
          ]
        })
      });
      expect(createRes.status).toBe(200);

      // GET /api/workflows
      const listRes = await fetch(`${baseUrl}/api/workflows`);
      expect(listRes.status).toBe(200);
      expect(((await listRes.json()) as { count: number }).count).toBe(1);

      // POST /api/workflows/:id/run
      const runRes = await fetch(`${baseUrl}/api/workflows/wf-route-1/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vars: { page: "guide" } })
      });
      expect(runRes.status).toBe(200);
      const runData = (await runRes.json()) as {
        ok: boolean;
        run: { status: string; finalOutput: string };
      };
      expect(runData.ok).toBe(true);
      expect(runData.run.finalOutput).toBe("Notified: Read https://example.org/guide");

      // GET /api/workflows/runs
      const runsRes = await fetch(`${baseUrl}/api/workflows/runs`);
      expect(runsRes.status).toBe(200);
      const runsData = (await runsRes.json()) as { count: number; runs: Array<{ workflowId: string }> };
      expect(runsData.count).toBe(1);
      expect(runsData.runs[0].workflowId).toBe("wf-route-1");

      // DELETE /api/workflows/:id
      const delRes = await fetch(`${baseUrl}/api/workflows/wf-route-1`, {
        method: "DELETE"
      });
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { workflows: unknown[] }).workflows).toEqual([]);

      // Unmatched route returns 404 from fallback
      const missRes = await fetch(`${baseUrl}/api/unrelated-endpoint`);
      expect(missRes.status).toBe(404);
    } finally {
      memoryStore.close();
    }
  });
});
