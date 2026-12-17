// MemoryAndWorkflowsPanel — Personal Desktop Memory & Multi-Step Workflows Builder
// Connects to GET/POST/DELETE /api/memory, POST /api/memory/clear,
// GET/POST/DELETE /api/workflows, and POST /api/workflows/:id/run with graceful 404 degradation.

import {
  AlertCircle,
  ArrowRight,
  Brain,
  CheckCircle2,
  EyeOff,
  FolderOpen,
  GitBranch,
  HardDrive,
  Play,
  Plus,
  Sparkles,
  Trash2,
  User,
  Wrench,
  X
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { UI_TEXT, type UILanguage } from "../i18n";

export type MemoryCategory = "contact" | "path" | "app" | "habit";

export interface MemoryItem {
  id: string;
  category: MemoryCategory;
  key: string;
  value: string;
  updatedAt?: number;
}

export type WorkflowStepKind =
  | "browser"
  | "ask"
  | "mcp"
  | "macro"
  | "dsl"
  | "confirm"
  | "notify"
  | "desktop";

export interface WorkflowStepDef {
  id: string;
  kind: WorkflowStepKind;
  label: string;
  prompt?: string;
}

export interface WorkflowDef {
  id: string;
  name: string;
  description?: string;
  steps: WorkflowStepDef[];
  updatedAt?: number;
}

export type WorkflowStepStatus = "completed" | "failed" | "waiting_confirm" | "skipped";

export interface WorkflowStepRunResult {
  stepId: string;
  label: string;
  kind: WorkflowStepKind;
  status: WorkflowStepStatus;
  durationMs?: number;
  detail?: string;
}

export interface WorkflowRunSummary {
  workflowId: string;
  ok: boolean;
  steps: WorkflowStepRunResult[];
  finishedAt: number;
}

export interface MemoryAndWorkflowsPanelProps {
  lang: UILanguage;
  incognito?: boolean;
  section?: "all" | "memory" | "workflows";
  initialMemories?: MemoryItem[];
  initialWorkflows?: WorkflowDef[];
  initialConfirmClearAll?: boolean;
  initialRunResults?: Record<string, WorkflowRunSummary>;
  initialPreviewMode?: boolean;
}

const MEMORY_PREVIEW_KEY = "opendive.memory.preview";
const WORKFLOWS_PREVIEW_KEY = "opendive.workflows.preview";

function normalizeCategory(raw: unknown): MemoryCategory {
  const s = String(raw ?? "").toLowerCase();
  if (s.includes("contact") || s.includes("alias") || s.includes("person")) return "contact";
  if (s.includes("path") || s.includes("dir") || s.includes("folder")) return "path";
  if (s.includes("app") || s.includes("pref")) return "app";
  return "habit";
}

function normalizeStepKind(raw: unknown): WorkflowStepKind {
  const s = String(raw ?? "").toLowerCase();
  if (s.includes("browser") || s.includes("web") || s.includes("cdp")) return "browser";
  if (s.includes("ask") || s.includes("summar")) return "ask";
  if (s.includes("mcp")) return "mcp";
  if (s.includes("macro")) return "macro";
  if (s.includes("dsl")) return "dsl";
  if (s.includes("confirm") || s.includes("review") || s.includes("human")) return "confirm";
  if (s.includes("notif") || s.includes("alert")) return "notify";
  return "desktop";
}

function defaultStepLabel(kind: WorkflowStepKind, lang: UILanguage): string {
  const t = UI_TEXT[lang];
  switch (kind) {
    case "browser":
      return t.workflowStepKindBrowser;
    case "ask":
      return t.workflowStepKindAsk;
    case "mcp":
      return t.workflowStepKindMcp;
    case "macro":
      return t.workflowStepKindMacro;
    case "dsl":
      return t.workflowStepKindDsl;
    case "confirm":
      return t.workflowStepKindConfirm;
    case "notify":
      return t.workflowStepKindNotify;
    case "desktop":
    default:
      return t.workflowStepKindDesktop;
  }
}

export function getDefaultPreviewWorkflows(lang: UILanguage): WorkflowDef[] {
  const isEn = lang === "en-US";
  return [
    {
      id: "wf-digest-preview",
      name: isEn ? "Web Digest & Notify" : "网页巡检与摘要汇报",
      description: isEn
        ? "Open target page, summarize screen highlights, pause for approval, and notify"
        : "打开目标网页、问屏提取重点、人工确认后发送通知",
      steps: [
        { id: "s1", kind: "browser", label: isEn ? "Browser" : "浏览器", prompt: isEn ? "Open target page" : "打开目标网页" },
        { id: "s2", kind: "ask", label: isEn ? "Ask & Summarize" : "问屏总结", prompt: isEn ? "Summarize highlights" : "提取页面重点" },
        { id: "s3", kind: "confirm", label: isEn ? "Human Confirm" : "人工确认", prompt: isEn ? "Approve before sending" : "确认摘要内容" },
        { id: "s4", kind: "notify", label: isEn ? "Notify" : "通知", prompt: isEn ? "Send completion alert" : "发送完成通知" }
      ]
    }
  ];
}

export function normalizeMemoriesPayload(raw: unknown): MemoryItem[] {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.memories)
      ? obj.memories
      : Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.entries)
          ? obj.entries
          : [];

  const out: MemoryItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const key = String(rec.key ?? rec.label ?? rec.title ?? rec.name ?? "").trim();
    const value = String(rec.value ?? rec.content ?? rec.detail ?? rec.note ?? "").trim();
    if (!key && !value) continue;
    out.push({
      id: String(rec.id ?? `mem-${i}`).trim() || `mem-${i}`,
      category: normalizeCategory(rec.category ?? rec.type),
      key: key || value,
      value: value || key,
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : undefined
    });
  }
  return out;
}

export function normalizeWorkflowsPayload(raw: unknown, lang: UILanguage): WorkflowDef[] {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.workflows)
      ? obj.workflows
      : Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.flows)
          ? obj.flows
          : [];

  const out: WorkflowDef[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? rec.title ?? "").trim();
    if (!name) continue;
    const rawSteps = Array.isArray(rec.steps) ? rec.steps : [];
    const steps: WorkflowStepDef[] = rawSteps
      .map((s, idx): WorkflowStepDef | null => {
        if (typeof s === "string") {
          const kind = normalizeStepKind(s);
          return { id: `step-${idx}`, kind, label: s.trim() || defaultStepLabel(kind, lang) };
        }
        if (!s || typeof s !== "object") return null;
        const sr = s as Record<string, unknown>;
        const kind = normalizeStepKind(sr.kind ?? sr.type ?? sr.channel);
        const label = String(sr.label ?? sr.name ?? sr.title ?? "").trim() || defaultStepLabel(kind, lang);
        const prompt =
          typeof sr.question === "string"
            ? sr.question
            : typeof sr.message === "string"
              ? sr.message
              : Array.isArray(sr.commands)
                ? sr.commands.map(String).join(" · ")
                : typeof sr.toolName === "string"
                  ? `${typeof sr.serverId === "string" ? `${sr.serverId}:` : ""}${sr.toolName}`
                  : typeof sr.macroId === "string"
                    ? sr.macroId
                    : typeof sr.prompt === "string"
                      ? sr.prompt
                      : typeof sr.instruction === "string"
                        ? sr.instruction
                        : undefined;
        return {
          id: String(sr.id ?? `step-${idx}`),
          kind,
          label,
          prompt
        };
      })
      .filter((x): x is WorkflowStepDef => x !== null);

    if (steps.length === 0) continue;
    out.push({
      id: String(rec.id ?? `wf-${i}`),
      name,
      description: typeof rec.description === "string" ? rec.description : undefined,
      steps,
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : undefined
    });
  }
  return out;
}

export function normalizeWorkflowRunResult(raw: unknown, workflow: WorkflowDef, lang: UILanguage): WorkflowRunSummary {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const inner =
    obj.run && typeof obj.run === "object" && !Array.isArray(obj.run)
      ? (obj.run as Record<string, unknown>)
      : obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)
        ? (obj.result as Record<string, unknown>)
        : obj;

  const rawSteps = Array.isArray(inner.steps)
    ? inner.steps
    : Array.isArray(inner.stepResults)
      ? inner.stepResults
      : [];

  const steps: WorkflowStepRunResult[] =
    rawSteps.length > 0
      ? rawSteps
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((sr, idx) => {
            const rawStatus = String(sr.status ?? "").toLowerCase();
            const status: WorkflowStepStatus =
              rawStatus.includes("fail") ||
              rawStatus.includes("reject") ||
              rawStatus.includes("cancel") ||
              rawStatus.includes("abort") ||
              sr.ok === false
                ? "failed"
                : rawStatus.includes("wait") || rawStatus.includes("confirm")
                  ? "waiting_confirm"
                  : rawStatus.includes("skip")
                    ? "skipped"
                    : "completed";
            const kind = normalizeStepKind(sr.kind ?? sr.type ?? workflow.steps[idx]?.kind);
            return {
              stepId: String(sr.stepId ?? sr.id ?? workflow.steps[idx]?.id ?? `step-${idx}`),
              label:
                String(sr.label ?? sr.name ?? workflow.steps[idx]?.label ?? "").trim() ||
                defaultStepLabel(kind, lang),
              kind,
              status,
              durationMs: typeof sr.durationMs === "number" ? sr.durationMs : undefined,
              detail: typeof sr.detail === "string" ? sr.detail : typeof sr.output === "string" ? sr.output : undefined
            };
          })
      : workflow.steps.map((s) => ({
          stepId: s.id,
          label: s.label,
          kind: s.kind,
          status: s.kind === "confirm" ? "waiting_confirm" : "completed",
          durationMs: s.kind === "confirm" ? 12 : 140
        }));

  return {
    workflowId: workflow.id,
    ok: inner.ok !== false && steps.every((s) => s.status !== "failed"),
    steps,
    finishedAt: typeof inner.finishedAt === "number" ? inner.finishedAt : Date.now()
  };
}

function readPreviewStorage<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writePreviewStorage(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors
  }
}

export const MemoryAndWorkflowsPanel: React.FC<MemoryAndWorkflowsPanelProps> = ({
  lang,
  incognito = false,
  section = "all",
  initialMemories,
  initialWorkflows,
  initialConfirmClearAll = false,
  initialRunResults,
  initialPreviewMode = false
}) => {
  const showMemory = section !== "workflows";
  const showWorkflows = section !== "memory";
  const t = UI_TEXT[lang];
  const [memories, setMemories] = useState<MemoryItem[]>(() => initialMemories ?? []);
  const [workflows, setWorkflows] = useState<WorkflowDef[]>(() => initialWorkflows ?? []);
  const [activeCategory, setActiveCategory] = useState<MemoryCategory | "all">("all");
  const [newCategory, setNewCategory] = useState<MemoryCategory>("contact");
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [confirmClearAll, setConfirmClearAll] = useState(initialConfirmClearAll);

  const [showWorkflowForm, setShowWorkflowForm] = useState(false);
  const [wfName, setWfName] = useState("");
  const [wfDesc, setWfDesc] = useState("");
  const isEn = lang === "en-US";
  const [draftSteps, setDraftSteps] = useState<WorkflowStepDef[]>(() => [
    {
      id: "d1",
      kind: "browser",
      label: t.workflowStepKindBrowser,
      prompt: isEn ? "Read active browser tab" : "读取当前浏览器标签页内容"
    },
    {
      id: "d2",
      kind: "ask",
      label: t.workflowStepKindAsk,
      prompt: isEn ? "Summarize retrieved content" : "总结上一步获取的核心要点"
    },
    {
      id: "d3",
      kind: "confirm",
      label: t.workflowStepKindConfirm,
      prompt: isEn ? "Approve before sending notification" : "发送系统通知前请二次确认"
    },
    {
      id: "d4",
      kind: "notify",
      label: t.workflowStepKindNotify,
      prompt: isEn ? "Deliver workflow summary notification" : "推送工作流执行摘要通知"
    }
  ]);
  const [stepKindInput, setStepKindInput] = useState<WorkflowStepKind>("browser");
  const [stepPromptInput, setStepPromptInput] = useState("");

  const [runResults, setRunResults] = useState<Record<string, WorkflowRunSummary>>(
    () => initialRunResults ?? {}
  );
  const [runningWorkflowId, setRunningWorkflowId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [localPreview, setLocalPreview] = useState(initialPreviewMode);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const showNotice = useCallback((kind: "ok" | "err", text: string) => {
    setFeedback({ kind, text });
    setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 3000);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [memRes, wfRes, runsRes] = await Promise.all([
        fetch("/api/memory").catch(() => null),
        fetch("/api/workflows").catch(() => null),
        fetch("/api/workflows/runs").catch(() => null)
      ]);
      const mem404 = !memRes || memRes.status === 404;
      const wf404 = !wfRes || wfRes.status === 404;

      if (mem404 && wf404) {
        setLocalPreview(true);
        const cachedMem = readPreviewStorage<MemoryItem[]>(MEMORY_PREVIEW_KEY);
        if (cachedMem) setMemories(normalizeMemoriesPayload(cachedMem));
        const cachedWf = readPreviewStorage<WorkflowDef[]>(WORKFLOWS_PREVIEW_KEY);
        setWorkflows(
          cachedWf && cachedWf.length > 0
            ? normalizeWorkflowsPayload(cachedWf, lang)
            : getDefaultPreviewWorkflows(lang)
        );
        return;
      }

      setLocalPreview(false);
      if (memRes && memRes.ok) {
        const mj = (await memRes.json().catch(() => null)) as unknown;
        setMemories(normalizeMemoriesPayload(mj));
      } else if (mem404) {
        const cachedMem = readPreviewStorage<MemoryItem[]>(MEMORY_PREVIEW_KEY);
        if (cachedMem) setMemories(normalizeMemoriesPayload(cachedMem));
      }

      let normalizedWfs: WorkflowDef[] = [];
      if (wfRes && wfRes.ok) {
        const wj = (await wfRes.json().catch(() => null)) as unknown;
        normalizedWfs = normalizeWorkflowsPayload(wj, lang);
        setWorkflows(normalizedWfs);
      } else if (wf404) {
        const cachedWf = readPreviewStorage<WorkflowDef[]>(WORKFLOWS_PREVIEW_KEY);
        normalizedWfs =
          cachedWf && cachedWf.length > 0
            ? normalizeWorkflowsPayload(cachedWf, lang)
            : getDefaultPreviewWorkflows(lang);
        setWorkflows(normalizedWfs);
      }

      if (runsRes && runsRes.ok) {
        const rj = (await runsRes.json().catch(() => null)) as { runs?: unknown[] } | null;
        const rawRuns = Array.isArray(rj?.runs) ? rj.runs : [];
        const latestByWf: Record<string, WorkflowRunSummary> = {};
        for (const item of rawRuns) {
          if (!item || typeof item !== "object") continue;
          const runObj = item as Record<string, unknown>;
          const wfId = typeof runObj.workflowId === "string" ? runObj.workflowId.trim() : "";
          if (!wfId) continue;
          const finishedAt = typeof runObj.finishedAt === "number" ? runObj.finishedAt : 0;
          const prev = latestByWf[wfId];
          if (prev && prev.finishedAt >= finishedAt) continue;
          const matchedWf =
            normalizedWfs.find((w) => w.id === wfId) ??
            ({
              id: wfId,
              name: String(runObj.workflowName ?? wfId),
              steps: []
            } satisfies WorkflowDef);
          latestByWf[wfId] = normalizeWorkflowRunResult(runObj, matchedWf, lang);
        }
        if (Object.keys(latestByWf).length > 0) {
          setRunResults((prev) => ({ ...latestByWf, ...prev }));
        }
      }
    } catch {
      setLocalPreview(true);
    }
  }, [lang]);

  useEffect(() => {
    if (!initialMemories && !initialWorkflows) {
      void loadAll();
    }
  }, [initialMemories, initialWorkflows, loadAll]);

  const categoryMeta = useMemo<
    Record<MemoryCategory, { label: string; icon: React.ReactNode }>
  >(
    () => ({
      contact: { label: t.memoryCatContact, icon: <User size={11} /> },
      path: { label: t.memoryCatPath, icon: <FolderOpen size={11} /> },
      app: { label: t.memoryCatApp, icon: <Wrench size={11} /> },
      habit: { label: t.memoryCatHabit, icon: <Sparkles size={11} /> }
    }),
    [t]
  );

  const filteredMemories = useMemo(() => {
    if (activeCategory === "all") return memories;
    return memories.filter((m) => m.category === activeCategory);
  }, [memories, activeCategory]);

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = newKey.trim();
    const value = newValue.trim();
    if (!key || !value) {
      showNotice("err", t.memoryValidationErr);
      return;
    }
    setSaving(true);
    const localEntry: MemoryItem = {
      id: `mem-${Date.now()}`,
      category: newCategory,
      key,
      value,
      updatedAt: Date.now()
    };
    try {
      const res = await fetch("/api/memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category: newCategory, key, label: key, value })
      });
      if (res.status === 404) {
        setLocalPreview(true);
        setMemories((prev) => {
          const next = [localEntry, ...prev];
          writePreviewStorage(MEMORY_PREVIEW_KEY, next);
          return next;
        });
        setNewKey("");
        setNewValue("");
        showNotice("ok", t.memorySavedNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        const parsed = normalizeMemoriesPayload(json);
        if (parsed.length > 0 && Array.isArray((json as Record<string, unknown> | null)?.memories)) {
          setMemories(parsed);
        } else {
          const created = parsed[0] ?? localEntry;
          setMemories((prev) => [created, ...prev]);
        }
        setNewKey("");
        setNewValue("");
        showNotice("ok", t.memorySavedNotice);
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      setLocalPreview(true);
      setMemories((prev) => {
        const next = [localEntry, ...prev];
        writePreviewStorage(MEMORY_PREVIEW_KEY, next);
        return next;
      });
      setNewKey("");
      setNewValue("");
      showNotice("ok", t.memorySavedNotice);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    if (localPreview) {
      setMemories((prev) => {
        const next = prev.filter((m) => m.id !== id);
        writePreviewStorage(MEMORY_PREVIEW_KEY, next);
        return next;
      });
      return;
    }
    try {
      let res = await fetch(`/api/memory/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (res.status === 404 || res.status === 405) {
        const alt = await fetch(`/api/memory?id=${encodeURIComponent(id)}`, { method: "DELETE" });
        if (alt.status !== 405) res = alt;
      }
      if (res.status === 404) {
        setLocalPreview(true);
        setMemories((prev) => {
          const next = prev.filter((m) => m.id !== id);
          writePreviewStorage(MEMORY_PREVIEW_KEY, next);
          return next;
        });
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
        return;
      }
      setMemories((prev) => {
        const next = prev.filter((m) => m.id !== id);
        writePreviewStorage(MEMORY_PREVIEW_KEY, next);
        return next;
      });
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    }
  };

  const handleClearAllMemories = async () => {
    if (localPreview) {
      setMemories([]);
      writePreviewStorage(MEMORY_PREVIEW_KEY, []);
      setConfirmClearAll(false);
      showNotice("ok", t.memoryClearedNotice);
      return;
    }
    try {
      const res = await fetch("/api/memory/clear", { method: "POST" });
      if (res.status === 404) {
        setLocalPreview(true);
      } else if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
        return;
      }
      setMemories([]);
      writePreviewStorage(MEMORY_PREVIEW_KEY, []);
      setConfirmClearAll(false);
      showNotice("ok", t.memoryClearedNotice);
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    }
  };

  const handleAddDraftStep = () => {
    const label = defaultStepLabel(stepKindInput, lang);
    setDraftSteps((prev) => [
      ...prev,
      {
        id: `d-${Date.now()}-${prev.length}`,
        kind: stepKindInput,
        label,
        prompt: stepPromptInput.trim() || undefined
      }
    ]);
    setStepPromptInput("");
  };

  const handleSaveWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = wfName.trim();
    if (!name || draftSteps.length === 0) {
      showNotice("err", t.workflowValidationErr);
      return;
    }
    setSaving(true);
    const localWf: WorkflowDef = {
      id: `wf-${Date.now()}`,
      name,
      description: wfDesc.trim() || undefined,
      steps: draftSteps,
      updatedAt: Date.now()
    };
    try {
      const res = await fetch("/api/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          description: wfDesc.trim() || undefined,
          steps: draftSteps
        })
      });
      if (res.status === 404) {
        setLocalPreview(true);
        setWorkflows((prev) => {
          const next = [localWf, ...prev];
          writePreviewStorage(WORKFLOWS_PREVIEW_KEY, next);
          return next;
        });
        setShowWorkflowForm(false);
        setWfName("");
        setWfDesc("");
        showNotice("ok", t.workflowSavedNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        const parsed = normalizeWorkflowsPayload(json, lang);
        if (parsed.length > 0 && Array.isArray((json as Record<string, unknown> | null)?.workflows)) {
          setWorkflows(parsed);
        } else {
          setWorkflows((prev) => [parsed[0] ?? localWf, ...prev]);
        }
        setShowWorkflowForm(false);
        setWfName("");
        setWfDesc("");
        showNotice("ok", t.workflowSavedNotice);
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteWorkflow = async (id: string) => {
    if (localPreview) {
      setWorkflows((prev) => {
        const next = prev.filter((w) => w.id !== id);
        writePreviewStorage(WORKFLOWS_PREVIEW_KEY, next);
        return next;
      });
      return;
    }
    try {
      const res = await fetch(`/api/workflows/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (res.status === 404) {
        setLocalPreview(true);
      } else if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
        return;
      }
      setWorkflows((prev) => {
        const next = prev.filter((w) => w.id !== id);
        writePreviewStorage(WORKFLOWS_PREVIEW_KEY, next);
        return next;
      });
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    }
  };

  const handleRunWorkflow = async (wf: WorkflowDef) => {
    setRunningWorkflowId(wf.id);
    try {
      const res = await fetch(`/api/workflows/${encodeURIComponent(wf.id)}/run`, {
        method: "POST"
      });
      if (res.status === 404) {
        setLocalPreview(true);
        const simulated = normalizeWorkflowRunResult({}, wf, lang);
        setRunResults((prev) => ({ ...prev, [wf.id]: simulated }));
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as unknown;
        const summary = normalizeWorkflowRunResult(json, wf, lang);
        setRunResults((prev) => ({ ...prev, [wf.id]: summary }));
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      setLocalPreview(true);
      const simulated = normalizeWorkflowRunResult({}, wf, lang);
      setRunResults((prev) => ({ ...prev, [wf.id]: simulated }));
    } finally {
      setRunningWorkflowId(null);
    }
  };

  const stepStatusLabel = (status: WorkflowStepStatus) => {
    switch (status) {
      case "failed":
        return { text: t.workflowStepFailed, cls: "low" };
      case "waiting_confirm":
        return { text: t.workflowStepWaiting, cls: "mid" };
      case "skipped":
        return { text: t.workflowStepSkipped, cls: "muted" };
      case "completed":
      default:
        return { text: t.workflowStepDone, cls: "good" };
    }
  };

  const headerTitle =
    section === "memory"
      ? t.memorySectionTitle
      : section === "workflows"
        ? t.workflowSectionTitle
        : t.memoryTabTitle;
  const headerSubtitle =
    section === "memory"
      ? t.memorySectionDesc
      : section === "workflows"
        ? t.workflowSectionDesc
        : t.memoryTabSubtitle;

  return (
    <section className="console-card">
      <div className="console-card-header">
        <div>
          <div className="console-card-title-row">
            {section === "workflows" ? (
              <GitBranch size={16} color="#a855f7" />
            ) : (
              <Brain size={16} color="#38bdf8" />
            )}
            <h2 className="console-card-title">{headerTitle}</h2>
            <span className={`console-pill ${localPreview ? "warn" : "info"}`}>
              {localPreview ? t.memoryPreviewBadge : t.memorySyncedBadge}
            </span>
          </div>
          <p className="console-card-subtitle">{headerSubtitle}</p>
        </div>

        {showMemory && (
          <div className="memory-local-badge">
            <HardDrive size={12} color="#10b981" />
            <span>{t.memoryLocalOnlyNotice}</span>
          </div>
        )}
      </div>

      {incognito && showMemory && (
        <div className="history-incognito-banner" role="status">
          <EyeOff size={14} />
          <span>{t.memoryIncognitoPausedBanner}</span>
        </div>
      )}

      {feedback && (
        <div
          className={`guardrail-feedback ${feedback.kind}`}
          role={feedback.kind === "err" ? "alert" : "status"}
        >
          {feedback.kind === "err" ? <AlertCircle size={13} /> : <CheckCircle2 size={13} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className={section === "all" ? "tools-two-col" : "tools-single-col"}>
        {/* Left: Personal Desktop Memory */}
        {showMemory && (
        <div className="tools-subcard">
          <div className="tools-subcard-header">
            <div>
              <div className="tools-subcard-title">
                <Brain size={14} color="#38bdf8" />
                <span>{t.memorySectionTitle}</span>
                <span className="console-pill muted">{memories.length}</span>
              </div>
              <p className="tools-subcard-desc">{t.memorySectionDesc}</p>
            </div>

            {memories.length > 0 && !confirmClearAll && (
              <button
                type="button"
                className="console-btn ghost"
                onClick={() => setConfirmClearAll(true)}
              >
                <Trash2 size={12} />
                {t.memoryClearAllBtn}
              </button>
            )}
          </div>

          {confirmClearAll && (
            <div className="history-confirm-query-bar" role="alertdialog">
              <span className="history-confirm-query-text">{t.memoryClearAllConfirm}</span>
              <div style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="console-btn live-stop-btn"
                  onClick={() => void handleClearAllMemories()}
                >
                  {t.memoryClearAllConfirmBtn}
                </button>
                <button
                  type="button"
                  className="console-btn ghost"
                  onClick={() => setConfirmClearAll(false)}
                >
                  {t.memoryCancelBtn}
                </button>
              </div>
            </div>
          )}

          {/* Category Filter Pills */}
          <div className="memory-cat-pills">
            <button
              type="button"
              className={`benchmark-sort-btn ${activeCategory === "all" ? "active" : ""}`}
              onClick={() => setActiveCategory("all")}
            >
              {t.memoryCatAll} ({memories.length})
            </button>
            {(["contact", "path", "app", "habit"] as MemoryCategory[]).map((cat) => (
              <button
                key={cat}
                type="button"
                className={`benchmark-sort-btn ${activeCategory === cat ? "active" : ""}`}
                onClick={() => setActiveCategory(cat)}
              >
                {categoryMeta[cat].label}
              </button>
            ))}
          </div>

          {/* Add Memory Form */}
          <form className="memory-add-form" onSubmit={(e) => void handleAddMemory(e)}>
            <div className="memory-add-row">
              <select
                className="memory-select"
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
                aria-label={t.memorySectionTitle}
              >
                {(["contact", "path", "app", "habit"] as MemoryCategory[]).map((cat) => (
                  <option key={cat} value={cat}>
                    {categoryMeta[cat].label}
                  </option>
                ))}
              </select>
              <input
                type="text"
                className="guardrail-input"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder={t.memoryKeyPlaceholder}
              />
            </div>
            <div className="memory-add-row">
              <input
                type="text"
                className="guardrail-input"
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
                placeholder={t.memoryValuePlaceholder}
              />
              <button type="submit" className="console-btn primary" disabled={saving || incognito}>
                <Plus size={12} />
                {t.memoryAddBtn}
              </button>
            </div>
          </form>

          {/* Memory Items */}
          {filteredMemories.length === 0 ? (
            <div className="guardrail-empty-hint">{t.memoryEmptyHint}</div>
          ) : (
            <div className="tools-items-list">
              {filteredMemories.map((item) => (
                <div key={item.id} className="tools-item-row">
                  <div className="tools-item-main">
                    <div className="tools-item-title-row">
                      <span className="memory-cat-badge">
                        {categoryMeta[item.category].icon}
                        <span>{categoryMeta[item.category].label}</span>
                      </span>
                      <span className="tools-item-name">{item.key}</span>
                    </div>
                    <div className="memory-item-value">{item.value}</div>
                  </div>
                  <button
                    type="button"
                    className="history-action-btn"
                    onClick={() => void handleDeleteMemory(item.id)}
                    title={t.memoryDeleteTitle}
                    aria-label={`${t.memoryDeleteTitle} ${item.key}`}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        )}

        {/* Right: Multi-Step Workflows Builder & Runner */}
        {showWorkflows && (
        <div className="tools-subcard">
          <div className="tools-subcard-header">
            <div>
              <div className="tools-subcard-title">
                <GitBranch size={14} color="#a855f7" />
                <span>{t.workflowSectionTitle}</span>
                <span className="console-pill muted">{workflows.length}</span>
              </div>
              <p className="tools-subcard-desc">{t.workflowSectionDesc}</p>
            </div>

            <button
              type="button"
              className="console-btn ghost"
              onClick={() => setShowWorkflowForm((v) => !v)}
            >
              {showWorkflowForm ? <X size={12} /> : <Plus size={12} />}
              {showWorkflowForm ? t.workflowCancelBtn : t.workflowNewBtn}
            </button>
          </div>

          {showWorkflowForm && (
            <form className="tools-inline-form" onSubmit={(e) => void handleSaveWorkflow(e)}>
              <input
                type="text"
                className="guardrail-input"
                value={wfName}
                onChange={(e) => setWfName(e.target.value)}
                placeholder={t.workflowNamePlaceholder}
              />
              <input
                type="text"
                className="guardrail-input"
                value={wfDesc}
                onChange={(e) => setWfDesc(e.target.value)}
                placeholder={t.workflowDescPlaceholder}
              />

              {/* Draft Step Chain */}
              <div className="workflow-chain-row">
                {draftSteps.map((st, idx) => (
                  <React.Fragment key={st.id}>
                    {idx > 0 && <ArrowRight size={11} color="#64748b" />}
                    <span className={`workflow-step-badge kind-${st.kind}`}>
                      <span>{st.label}</span>
                      <button
                        type="button"
                        className="workflow-step-del"
                        onClick={() =>
                          setDraftSteps((prev) => prev.filter((item) => item.id !== st.id))
                        }
                        aria-label={st.label}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  </React.Fragment>
                ))}
              </div>

              <div className="memory-add-row">
                <select
                  className="memory-select"
                  value={stepKindInput}
                  onChange={(e) => setStepKindInput(e.target.value as WorkflowStepKind)}
                >
                  {(["browser", "ask", "confirm", "notify", "desktop"] as WorkflowStepKind[]).map(
                    (k) => (
                      <option key={k} value={k}>
                        {defaultStepLabel(k, lang)}
                      </option>
                    )
                  )}
                </select>
                <input
                  type="text"
                  className="guardrail-input"
                  value={stepPromptInput}
                  onChange={(e) => setStepPromptInput(e.target.value)}
                  placeholder={t.workflowStepPromptPlaceholder}
                />
                <button type="button" className="console-btn" onClick={handleAddDraftStep}>
                  <Plus size={12} />
                  {t.workflowAddStepBtn}
                </button>
              </div>

              <div className="tools-form-actions">
                <button type="submit" className="console-btn primary" disabled={saving}>
                  {saving ? t.workflowSavingBtn : t.workflowSaveBtn}
                </button>
              </div>
            </form>
          )}

          {workflows.length === 0 ? (
            <div className="guardrail-empty-hint">{t.workflowEmptyHint}</div>
          ) : (
            <div className="tools-items-list">
              {workflows.map((wf) => {
                const runSummary = runResults[wf.id];
                const isRunning = runningWorkflowId === wf.id;
                return (
                  <div key={wf.id} className="workflow-item-card">
                    <div className="workflow-item-header">
                      <div className="tools-item-main">
                        <span className="tools-item-name">{wf.name}</span>
                        {wf.description && (
                          <span className="tools-subcard-desc">{wf.description}</span>
                        )}
                      </div>
                      <div className="workflow-item-actions">
                        <button
                          type="button"
                          className="history-action-btn replay"
                          onClick={() => void handleRunWorkflow(wf)}
                          disabled={isRunning}
                        >
                          <Play size={11} />
                          {isRunning ? t.workflowRunningBtn : t.workflowRunBtn}
                        </button>
                        <button
                          type="button"
                          className="history-action-btn"
                          onClick={() => void handleDeleteWorkflow(wf.id)}
                          title={t.workflowDeleteTitle}
                          aria-label={`${t.workflowDeleteTitle} ${wf.name}`}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>

                    {/* Step Chain Badges */}
                    <div className="workflow-chain-row" aria-label={wf.name}>
                      {wf.steps.map((step, idx) => (
                        <React.Fragment key={step.id}>
                          {idx > 0 && <ArrowRight size={11} color="#64748b" />}
                          <span
                            className={`workflow-step-badge kind-${step.kind}`}
                            title={step.prompt}
                          >
                            {step.label}
                          </span>
                        </React.Fragment>
                      ))}
                    </div>

                    {/* Per-Step Execution Results */}
                    {runSummary && (
                      <div className="workflow-run-results">
                        <div className="workflow-run-title">{t.workflowRunResultTitle}</div>
                        <div className="workflow-run-steps">
                          {runSummary.steps.map((st, idx) => {
                            const meta = stepStatusLabel(st.status);
                            return (
                              <div key={`${st.stepId}-${idx}`} className="workflow-run-step-row">
                                <span className="workflow-run-step-name">
                                  {idx + 1}. {st.label}
                                </span>
                                <div className="workflow-run-step-meta">
                                  {typeof st.durationMs === "number" && (
                                    <span className="history-step-latency">{st.durationMs}ms</span>
                                  )}
                                  <span className={`benchmark-rate-pill ${meta.cls}`}>
                                    {meta.text}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        )}
      </div>
    </section>
  );
};
