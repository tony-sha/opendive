// MacrosPanel — Compact Local Macros & Replayable Workflows Manager
// Supports one-click macro replay, creating/deleting macros, and saving completed tasks as macros.

import { BookmarkPlus, ChevronDown, ChevronRight, Play, Plus, Trash2, Zap } from "lucide-react";
import React, { useMemo, useState } from "react";
import type { OpenDiveMacro, OpenDiveTask } from "../../core/types";

export interface MacrosPanelProps {
  macros: OpenDiveMacro[];
  tasks: OpenDiveTask[];
  onRunMacro?: (macroId: string) => Promise<void> | void;
  onCreateMacro?: (input: {
    name: string;
    triggers: string[];
    commands: string[];
    description?: string;
  }) => Promise<void> | void;
  onDeleteMacro?: (macroId: string) => Promise<void> | void;
  onSaveTaskAsMacro?: (taskId: number, name?: string) => Promise<void> | void;
  onRefresh?: () => Promise<void> | void;
}

export const MacrosPanel: React.FC<MacrosPanelProps> = ({
  macros,
  tasks,
  onRunMacro,
  onCreateMacro,
  onDeleteMacro,
  onSaveTaskAsMacro,
  onRefresh
}) => {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [triggersText, setTriggersText] = useState("");
  const [commandsText, setCommandsText] = useState("");
  const [description, setDescription] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const completedTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.state === "completed" && ((t.lastCommands?.length ?? 0) > 0 || t.commandCount > 0))
        .slice(0, 5),
    [tasks]
  );

  const handleRun = async (macroId: string) => {
    setErrorMsg(null);
    setBusyId(`run:${macroId}`);
    try {
      if (onRunMacro) {
        await onRunMacro(macroId);
      } else {
        const res = await fetch(`/api/macros/${encodeURIComponent(macroId)}/run`, { method: "POST" });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to run macro");
        }
      }
      await onRefresh?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (macroId: string) => {
    setErrorMsg(null);
    setBusyId(`del:${macroId}`);
    try {
      if (onDeleteMacro) {
        await onDeleteMacro(macroId);
      } else {
        const res = await fetch(`/api/macros/${encodeURIComponent(macroId)}`, { method: "DELETE" });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to delete macro");
        }
      }
      await onRefresh?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const trimmedName = name.trim();
    const commands = commandsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const triggers = triggersText
      .split(/[,，\n]/)
      .map((t) => t.trim())
      .filter(Boolean);

    if (!trimmedName || commands.length === 0) {
      setErrorMsg("请填写宏名称与至少一条 DSL 命令 / Enter name and at least one DSL line");
      return;
    }

    setBusyId("create");
    try {
      const payload = {
        name: trimmedName,
        triggers: triggers.length > 0 ? triggers : [trimmedName],
        commands,
        description: description.trim() || undefined
      };
      if (onCreateMacro) {
        await onCreateMacro(payload);
      } else {
        const res = await fetch("/api/macros", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to save macro");
        }
      }
      setName("");
      setTriggersText("");
      setCommandsText("");
      setDescription("");
      setCreating(false);
      await onRefresh?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveTask = async (task: OpenDiveTask) => {
    setErrorMsg(null);
    setBusyId(`task:${task.id}`);
    try {
      if (onSaveTaskAsMacro) {
        await onSaveTaskAsMacro(task.id, task.title);
      } else {
        const res = await fetch(`/api/tasks/${task.id}/save-macro`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: task.title })
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to save task as macro");
        }
      }
      await onRefresh?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, color: "#94a3b8" }}>
          <Zap size={12} color="#38bdf8" />
          <span>快捷宏 / WORKFLOWS ({macros.length})</span>
        </div>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          style={{
            padding: "4px 8px",
            borderRadius: 7,
            border: "1px solid rgba(56,189,248,0.4)",
            background: creating ? "rgba(56,189,248,0.22)" : "rgba(56,189,248,0.12)",
            color: "#7dd3fc",
            fontSize: 11,
            fontWeight: 600,
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 4
          }}
        >
          <Plus size={11} /> {creating ? "取消 / Cancel" : "新建宏 / New"}
        </button>
      </div>

      {errorMsg && (
        <div
          style={{
            padding: "6px 8px",
            borderRadius: 7,
            background: "rgba(244,63,94,0.16)",
            border: "1px solid rgba(244,63,94,0.4)",
            color: "#fda4af",
            fontSize: 11
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* Create Macro Form */}
      {creating && (
        <form
          onSubmit={handleCreate}
          style={{
            padding: 9,
            borderRadius: 9,
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(56,189,248,0.3)",
            display: "flex",
            flexDirection: "column",
            gap: 6
          }}
        >
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="宏名称 / Macro name (e.g. 去重账单)"
            style={inputStyle}
          />
          <input
            type="text"
            value={triggersText}
            onChange={(e) => setTriggersText(e.target.value)}
            placeholder="触发口令，逗号分隔 / Triggers (e.g. 清理重复账单, clean duplicates)"
            style={inputStyle}
          />
          <textarea
            value={commandsText}
            onChange={(e) => setCommandsText(e.target.value)}
            rows={3}
            placeholder={"DSL 命令（每行一条）/ DSL commands per line\nmove 538,120\nclick left 538,120"}
            style={{ ...inputStyle, fontFamily: "var(--font-mono)", resize: "vertical" }}
          />
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="说明（可选）/ Description (optional)"
            style={inputStyle}
          />
          <button
            type="submit"
            disabled={busyId === "create"}
            style={{
              padding: "6px 10px",
              borderRadius: 7,
              border: "none",
              background: "linear-gradient(135deg, #38bdf8, #6366f1)",
              color: "#fff",
              fontSize: 11.5,
              fontWeight: 600,
              cursor: "pointer"
            }}
          >
            {busyId === "create" ? "保存中..." : "保存本地宏 / Save Macro"}
          </button>
        </form>
      )}

      {/* Saved Macros List */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {macros.length === 0 ? (
          <div
            style={{
              padding: 10,
              borderRadius: 8,
              background: "rgba(255,255,255,0.03)",
              border: "1px dashed rgba(255,255,255,0.1)",
              fontSize: 11,
              color: "#64748b"
            }}
          >
            暂无已保存宏。点击上方「新建宏」，或将下方最近成功任务一键「存为宏」实现 0ms 回放。
          </div>
        ) : (
          macros.map((macro) => {
            const expanded = expandedId === macro.id;
            const running = busyId === `run:${macro.id}`;
            return (
              <div
                key={macro.id}
                style={{
                  padding: "8px 9px",
                  borderRadius: 9,
                  background: "rgba(255,255,255,0.04)",
                  border: "1px solid rgba(255,255,255,0.09)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : macro.id)}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "#f8fafc",
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      textAlign: "left",
                      minWidth: 0,
                      flex: 1
                    }}
                  >
                    {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {macro.name}
                    </span>
                  </button>

                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <span
                      style={{
                        fontSize: 10,
                        padding: "2px 6px",
                        borderRadius: 999,
                        background: "rgba(56,189,248,0.14)",
                        color: "#7dd3fc",
                        fontFamily: "var(--font-mono)"
                      }}
                    >
                      {macro.commands.length}步 · {macro.runCount}×
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleRun(macro.id)}
                      disabled={running}
                      title="立即回放 / Run Macro"
                      style={{
                        padding: "4px 7px",
                        borderRadius: 6,
                        border: "none",
                        background: "rgba(16,185,129,0.22)",
                        color: "#6ee7b7",
                        fontSize: 10.5,
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 3
                      }}
                    >
                      <Play size={10} /> {running ? "..." : "回放"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(macro.id)}
                      disabled={busyId === `del:${macro.id}`}
                      title="删除宏 / Delete Macro"
                      style={{
                        padding: "4px 6px",
                        borderRadius: 6,
                        border: "1px solid rgba(255,255,255,0.1)",
                        background: "rgba(244,63,94,0.12)",
                        color: "#fda4af",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center"
                      }}
                    >
                      <Trash2 size={10} />
                    </button>
                  </div>
                </div>

                {/* Trigger tags */}
                {macro.triggers.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {macro.triggers.map((t) => (
                      <span
                        key={t}
                        style={{
                          fontSize: 10,
                          padding: "1px 6px",
                          borderRadius: 5,
                          background: "rgba(255,255,255,0.06)",
                          color: "#94a3b8"
                        }}
                      >
                        「{t}」
                      </span>
                    ))}
                  </div>
                )}

                {expanded && (
                  <div
                    style={{
                      padding: 6,
                      borderRadius: 6,
                      background: "rgba(2,6,23,0.7)",
                      fontFamily: "var(--font-mono)",
                      fontSize: 10.5,
                      color: "#cbd5e1",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word"
                    }}
                  >
                    {macro.description && (
                      <div style={{ color: "#94a3b8", marginBottom: 4, fontFamily: "var(--font-sans)" }}>
                        {macro.description}
                      </div>
                    )}
                    {macro.commands.join("\n")}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Recent Completed Tasks -> Save as Macro */}
      {completedTasks.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 4 }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: "#94a3b8" }}>
            最近成功任务 · SAVE AS MACRO
          </div>
          {completedTasks.map((task) => {
            const cmdLen = task.lastCommands?.length ?? task.commandCount;
            return (
              <div
                key={task.id}
                style={{
                  padding: "6px 8px",
                  borderRadius: 7,
                  background: "rgba(255,255,255,0.03)",
                  border: "1px solid rgba(255,255,255,0.06)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    color: "#cbd5e1",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flex: 1
                  }}
                >
                  #{task.id} {task.title} ({cmdLen})
                </span>
                <button
                  type="button"
                  onClick={() => void handleSaveTask(task)}
                  disabled={busyId === `task:${task.id}`}
                  style={{
                    padding: "3px 7px",
                    borderRadius: 6,
                    border: "1px solid rgba(56,189,248,0.35)",
                    background: "rgba(56,189,248,0.14)",
                    color: "#7dd3fc",
                    fontSize: 10.5,
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    flexShrink: 0
                  }}
                >
                  <BookmarkPlus size={10} /> {busyId === `task:${task.id}` ? "..." : "存为宏"}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "6px 8px",
  borderRadius: 7,
  background: "rgba(2,6,23,0.75)",
  border: "1px solid rgba(255,255,255,0.14)",
  color: "#f8fafc",
  fontSize: 11.5
};
