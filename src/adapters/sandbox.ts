// Interactive Virtual Desktop Sandbox Adapter
// Provides a rich, real-time 1280x760 multi-window desktop environment with:
// - Spreadsheet ("Q4 Expenses.xlsx" — includes duplicate charges row to clean up!)
// - Notes ("Meeting Notes.md" — editable live text area + Save/Send buttons)
// - Browser ("SkyShop — Pink Retro Camera" — live search, reviews tab, Buy button triggering Auto-Review)
// - Terminal ("zsh — ~/workspace" — live command output)
// - Bitwarden Vault ("com.bitwarden.desktop" — live Privacy Shield demonstration!)

import type { AxElement, DesktopSnapshot, MouseButton, Point, WindowInfo } from "../core/types.js";
import type {
  AxActionResult,
  AxPressTarget,
  AxSetValueOptions,
  CaptureSnapshotOptions,
  ClickDispatchOptions,
  DesktopAdapter,
  ListWindowsOptions,
  PostKeyToPidOptions,
  PostTextToPidOptions,
  PostToPidResult,
  PressKeyDispatchOptions,
  ScrollDispatchOptions,
  TypeDispatchOptions
} from "./types.js";

function createBackgroundError(
  code: string,
  message: string,
  requiresForeground = false
): Error & { code: string; requiresForeground: boolean } {
  const err = new Error(message) as Error & { code: string; requiresForeground: boolean };
  err.code = code;
  err.requiresForeground = requiresForeground;
  return err;
}

function isBackgroundCall(options?: {
  background?: boolean;
  windowId?: string;
  pid?: number;
}): boolean {
  if (!options) return false;
  if (options.background === true) return true;
  if ((options.windowId !== undefined || options.pid !== undefined) && options.background !== false) {
    return true;
  }
  return false;
}

export interface SpreadsheetRow {
  id: number;
  date: string;
  vendor: string;
  category: string;
  amount: number;
  duplicate?: boolean;
  deleted?: boolean;
}

export interface SandboxState {
  activeWindowId: string;
  cursor: Point;
  lastClick?: { x: number; y: number; button: MouseButton; count: number; at: number };
  scrollOffset: Record<string, number>;
  notesTitle: string;
  notesBody: string;
  notesFocused: boolean;
  notesSent: boolean;
  browserTab: "product" | "reviews" | "cart";
  browserSearch: string;
  browserSearchFocused: boolean;
  browserOrderPlaced: boolean;
  spreadsheetRows: SpreadsheetRow[];
  selectedRowId: number | null;
  terminalLines: string[];
  terminalInput: string;
  terminalFocused: boolean;
  clipboard: string;
  actionLog: string[];
}

export class SandboxDesktopAdapter implements DesktopAdapter {
  readonly platform = "sandbox" as const;
  private frameSeq = 0;
  private readonly dimensions = { width: 1280, height: 760, scaleFactor: 2 };
  private state: SandboxState;

  constructor() {
    this.state = this.createInitialState();
  }

  private createInitialState(): SandboxState {
    return {
      activeWindowId: "win_sheet",
      cursor: { x: 640, y: 380 },
      scrollOffset: { win_sheet: 0, win_notes: 0, win_browser: 0, win_term: 0 },
      notesTitle: "OpenDive Reverse Engineering Notes",
      notesBody:
        "1. LiveKitWebRTC /realtime/od transport\n2. Line-oriented streaming DSL\n3. Inkwash GPU annotations + PlatterGlassView\n",
      notesFocused: false,
      notesSent: false,
      browserTab: "product",
      browserSearch: "Pink Retro Camera",
      browserSearchFocused: false,
      browserOrderPlaced: false,
      spreadsheetRows: [
        { id: 1, date: "2026-12-01", vendor: "Cloud GPU Cluster", category: "Infra", amount: 420.0 },
        { id: 2, date: "2026-12-04", vendor: "Coffee Roasters", category: "Team", amount: 64.5 },
        { id: 3, date: "2026-12-04", vendor: "Coffee Roasters", category: "Team", amount: 64.5, duplicate: true },
        { id: 4, date: "2026-12-09", vendor: "Domain Registry", category: "Ops", amount: 18.0 },
        { id: 5, date: "2026-12-11", vendor: "Figma Pro Seat", category: "Design", amount: 45.0 },
        { id: 6, date: "2026-12-11", vendor: "Figma Pro Seat", category: "Design", amount: 45.0, duplicate: true }
      ],
      selectedRowId: null,
      terminalLines: [
        "$ opendive doctor",
        "✓ LiveKitWebRTC /realtime/od transport ready",
        "✓ Inkwash overlay compositor @ 30 FPS",
        "✓ Privacy Shield active (9 password vaults protected)"
      ],
      terminalInput: "",
      terminalFocused: false,
      clipboard: "",
      actionLog: []
    };
  }

  reset(): void {
    this.state = this.createInitialState();
  }

  getCustomState(): Record<string, unknown> {
    return {
      ...this.state,
      windows: this.getWindows()
    };
  }

  async getFrontmostWindow(): Promise<WindowInfo | null> {
    return this.getWindows().find((w) => w.focused) ?? null;
  }

  async listWindows(options?: ListWindowsOptions): Promise<WindowInfo[]> {
    const appFilter = options?.app?.trim().toLowerCase();
    const includeMinimized = options?.includeMinimized !== false;
    const includePrivacyBlocked = options?.includePrivacyBlocked !== false;
    const results: WindowInfo[] = [];
    for (const win of this.getWindows()) {
      const isVault = win.bundleId === "com.bitwarden.desktop";
      if (isVault && !includePrivacyBlocked) continue;
      if (win.minimized && !includeMinimized) continue;
      if (appFilter) {
        const hay = `${win.app} ${win.bundleId ?? ""} ${isVault ? "" : win.title}`.toLowerCase();
        if (!hay.includes(appFilter)) continue;
      }
      if (isVault) {
        results.push({
          ...win,
          title: "",
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          privacyBlocked: true
        });
      } else {
        results.push({ ...win });
      }
    }
    return results;
  }

  private getWindows(): WindowInfo[] {
    const active = this.state.activeWindowId;
    return [
      {
        id: "win_sheet",
        cgWindowId: 101,
        pid: 1001,
        app: "Numbers",
        bundleId: "com.apple.iWork.Numbers",
        title: "Q4 Expenses.xlsx — Budget Sheet",
        x: 44,
        y: 56,
        width: 610,
        height: 360,
        focused: active === "win_sheet",
        isOnScreen: true,
        minimized: false
      },
      {
        id: "win_browser",
        cgWindowId: 102,
        pid: 1002,
        app: "Safari",
        bundleId: "com.apple.Safari",
        title: "SkyShop — Pink Retro Camera",
        x: 676,
        y: 56,
        width: 560,
        height: 360,
        focused: active === "win_browser",
        isOnScreen: true,
        minimized: false
      },
      {
        id: "win_notes",
        cgWindowId: 103,
        pid: 1003,
        app: "Notes",
        bundleId: "com.apple.Notes",
        title: "Meeting Notes.md",
        x: 44,
        y: 436,
        width: 540,
        height: 276,
        focused: active === "win_notes",
        isOnScreen: true,
        minimized: false
      },
      {
        id: "win_term",
        cgWindowId: 104,
        pid: 1004,
        app: "Terminal",
        bundleId: "com.apple.Terminal",
        title: "zsh — ~/opendive",
        x: 606,
        y: 436,
        width: 410,
        height: 276,
        focused: active === "win_term",
        isOnScreen: true,
        minimized: false
      },
      {
        id: "win_vault",
        cgWindowId: 105,
        pid: 1005,
        app: "Bitwarden",
        bundleId: "com.bitwarden.desktop",
        title: "Bitwarden Vault — Locked Secrets",
        x: 1034,
        y: 436,
        width: 206,
        height: 276,
        focused: active === "win_vault",
        isOnScreen: true,
        minimized: false,
        hasSecureInput: active === "win_vault"
      }
    ];
  }

  private resolveTargetWindow(windowId?: string, pid?: number): WindowInfo | null {
    const windows = this.getWindows();
    if (windowId !== undefined) {
      return windows.find((w) => w.id === windowId || (w.cgWindowId !== undefined && String(w.cgWindowId) === windowId)) ?? null;
    }
    if (pid !== undefined) {
      const byPid = windows.filter((w) => w.pid === pid);
      return byPid.length === 1 ? byPid[0] : null;
    }
    return windows.find((w) => w.focused) ?? null;
  }

  private getElements(): AxElement[] {
    const elements: AxElement[] = [
      // Spreadsheet elements
      {
        id: "sheet_dedupe_btn",
        role: "button",
        label: "Remove Duplicate Charges",
        x: 442,
        y: 104,
        width: 192,
        height: 32,
        windowId: "win_sheet"
      },
      {
        id: "sheet_row_3",
        role: "row",
        label: "Row 3: Coffee Roasters $64.50 (Duplicate)",
        x: 62,
        y: 224,
        width: 572,
        height: 34,
        windowId: "win_sheet"
      },
      {
        id: "sheet_row_6",
        role: "row",
        label: "Row 6: Figma Pro Seat $45.00 (Duplicate)",
        x: 62,
        y: 326,
        width: 572,
        height: 34,
        windowId: "win_sheet"
      },
      // Browser elements
      {
        id: "browser_search",
        role: "textfield",
        label: "Search SkyShop",
        x: 700,
        y: 104,
        width: 310,
        height: 32,
        value: this.state.browserSearch,
        windowId: "win_browser"
      },
      {
        id: "browser_reviews_tab",
        role: "tab",
        label: "Customer Reviews (1)",
        x: 846,
        y: 152,
        width: 168,
        height: 30,
        windowId: "win_browser"
      },
      {
        id: "browser_product_tab",
        role: "tab",
        label: "Overview",
        x: 700,
        y: 152,
        width: 132,
        height: 30,
        windowId: "win_browser"
      },
      {
        id: "browser_buy_btn",
        role: "button",
        label: "Buy Now $189",
        x: 1030,
        y: 356,
        width: 176,
        height: 36,
        windowId: "win_browser"
      },
      // Notes elements
      {
        id: "notes_editor",
        role: "textarea",
        label: "Meeting Notes Editor",
        x: 62,
        y: 492,
        width: 504,
        height: 154,
        value: this.state.notesBody,
        windowId: "win_notes"
      },
      {
        id: "notes_send_btn",
        role: "button",
        label: "Send Summary Email",
        x: 392,
        y: 660,
        width: 172,
        height: 34,
        windowId: "win_notes"
      },
      // Terminal elements
      {
        id: "term_input",
        role: "textfield",
        label: "Terminal Command Prompt",
        x: 622,
        y: 658,
        width: 376,
        height: 34,
        value: this.state.terminalInput,
        windowId: "win_term"
      },
      // Vault element (secure!)
      {
        id: "vault_master_pw",
        role: "secure_textfield",
        label: "Master Password",
        x: 1050,
        y: 540,
        width: 172,
        height: 34,
        secure: true,
        windowId: "win_vault"
      }
    ];
    return elements;
  }

  async captureSnapshot(
    drawCursorInVideo: boolean,
    options?: CaptureSnapshotOptions
  ): Promise<DesktopSnapshot> {
    this.frameSeq += 1;
    const windows = this.getWindows();
    if (isBackgroundCall(options)) {
      const target = this.resolveTargetWindow(options?.windowId, options?.pid);
      if (!target) {
        throw createBackgroundError(
          "WINDOW_NOT_FOUND",
          `Background target window not found (windowId=${options?.windowId ?? ""}, pid=${options?.pid ?? ""})`
        );
      }
      if (target.bundleId === "com.bitwarden.desktop") {
        return {
          timestamp: Date.now(),
          dimensions: { width: target.width, height: target.height, scaleFactor: 2 },
          cursor: { ...this.state.cursor },
          frontmostWindow: null,
          targetWindow: { ...target, title: "", x: 0, y: 0, width: 0, height: 0, privacyBlocked: true },
          captureScope: "window",
          windows: [],
          elements: [],
          frameSeq: this.frameSeq,
          cursorComposited: false,
          privacyBlocked: {
            reason: "Protected password manager (com.bitwarden.desktop) excluded by Privacy Shield",
            app: target.app,
            bundleId: target.bundleId
          }
        };
      }
      const scopedElements = this.getElements().filter((el) => el.windowId === target.id);
      return {
        timestamp: Date.now(),
        dimensions: { width: target.width, height: target.height, scaleFactor: 2 },
        cursor: { ...this.state.cursor },
        frontmostWindow: null,
        targetWindow: { ...target },
        captureScope: "window",
        windows: [target],
        elements: scopedElements,
        frameSeq: this.frameSeq,
        cursorComposited: false
      };
    }

    const frontmostWindow = windows.find((w) => w.focused) ?? windows[0] ?? null;
    return {
      timestamp: Date.now(),
      dimensions: this.dimensions,
      cursor: { ...this.state.cursor },
      frontmostWindow,
      windows,
      elements: this.getElements(),
      frameSeq: this.frameSeq,
      cursorComposited: drawCursorInVideo
    };
  }

  private applySandboxElementAction(elId: string): void {
    switch (elId) {
      case "sheet_dedupe_btn":
        this.state.spreadsheetRows = this.state.spreadsheetRows.map((row) =>
          row.duplicate ? { ...row, deleted: true } : row
        );
        break;
      case "sheet_row_3":
        this.state.selectedRowId = 3;
        break;
      case "sheet_row_6":
        this.state.selectedRowId = 6;
        break;
      case "browser_reviews_tab":
        this.state.browserTab = "reviews";
        break;
      case "browser_product_tab":
        this.state.browserTab = "product";
        break;
      case "browser_buy_btn":
        this.state.browserOrderPlaced = true;
        this.state.browserTab = "cart";
        break;
      case "notes_send_btn":
        this.state.notesSent = true;
        break;
      default:
        break;
    }
  }

  async axPress(target: AxPressTarget): Promise<AxActionResult> {
    const bg = isBackgroundCall(target);
    const win = this.resolveTargetWindow(target.windowId, target.pid);
    if (bg && !win) {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "WINDOW_NOT_FOUND",
        reason: `Target window not found (windowId=${target.windowId ?? ""})`
      };
    }
    if (win?.bundleId === "com.bitwarden.desktop") {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "PRIVACY_BLOCKED",
        privacyBlocked: true,
        reason: "Blocked by Privacy Shield"
      };
    }
    if (bg && win?.id === "win_browser") {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true,
        reason: "Browser window without CDP requires foreground interaction"
      };
    }
    const candidates = this.getElements().filter((el) => (!win || el.windowId === win.id));
    let hit = candidates.find((el) => {
      if (target.title && !el.label.toLowerCase().includes(target.title.toLowerCase())) return false;
      if (target.role && el.role.toLowerCase() !== target.role.toLowerCase()) return false;
      if (typeof target.x === "number" && typeof target.y === "number") {
        return target.x >= el.x && target.x <= el.x + el.width && target.y >= el.y && target.y <= el.y + el.height;
      }
      return Boolean(target.title || target.role);
    });
    if (!hit && typeof target.x === "number" && typeof target.y === "number") {
      hit = candidates.find(
        (el) => target.x! >= el.x && target.x! <= el.x + el.width && target.y! >= el.y && target.y! <= el.y + el.height
      );
    }
    if (!hit) {
      return bg
        ? {
            ok: false,
            fallbackNeeded: false,
            code: "REQUIRES_FOREGROUND",
            requiresForeground: true,
            reason: "No background AX element matched target"
          }
        : { ok: false, fallbackNeeded: true, reason: "No AX element matched target" };
    }
    if (hit.secure) {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "PRIVACY_BLOCKED",
        privacyBlocked: true,
        reason: "Blocked secure element"
      };
    }
    if (bg && hit.id === "browser_buy_btn") {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true,
        reason: "Control requires foreground interaction"
      };
    }
    this.applySandboxElementAction(hit.id);
    this.state.actionLog.push(`ax_press(${hit.id}${bg ? ", bg" : ""})`);
    return { ok: true, fallbackNeeded: false, method: "ax-press", role: hit.role, title: hit.label };
  }

  async axSetValue(text: string, options?: AxSetValueOptions): Promise<AxActionResult> {
    const bg = isBackgroundCall(options);
    const win = this.resolveTargetWindow(options?.windowId, options?.pid);
    if (bg && !win) {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "WINDOW_NOT_FOUND",
        reason: `Target window not found (windowId=${options?.windowId ?? ""})`
      };
    }
    if (win?.bundleId === "com.bitwarden.desktop") {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "PRIVACY_BLOCKED",
        privacyBlocked: true,
        reason: "Blocked by Privacy Shield"
      };
    }
    if (bg && win?.id === "win_browser") {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true,
        reason: "Browser window without CDP requires foreground interaction"
      };
    }
    if (win?.id === "win_notes") {
      this.state.notesBody = text;
      if (options?.submit) {
        this.state.notesSent = true;
      }
      if (!bg && options?.focus !== false) {
        this.state.notesFocused = true;
      }
      this.state.actionLog.push(`ax_set_value(notes_editor${bg ? ", bg" : ""})`);
      return { ok: true, fallbackNeeded: false, method: "ax-set-value", role: "textarea", title: "Meeting Notes Editor" };
    }
    if (win?.id === "win_term") {
      this.state.terminalInput = text;
      if (options?.submit) {
        const cmd = text.trim();
        if (cmd) {
          this.state.terminalLines.push(`$ ${cmd}`);
          this.state.terminalLines.push(`✓ Executed "${cmd}" in sandbox (0ms)`);
          this.state.terminalInput = "";
        }
      }
      this.state.actionLog.push(`ax_set_value(term_input${bg ? ", bg" : ""})`);
      return { ok: true, fallbackNeeded: false, method: "ax-set-value", role: "textfield", title: "Terminal Command Prompt" };
    }
    return bg
      ? {
          ok: false,
          fallbackNeeded: false,
          code: "REQUIRES_FOREGROUND",
          requiresForeground: true,
          reason: "Target control does not support background AX value write"
        }
      : { ok: false, fallbackNeeded: true, reason: "No AX input element matched target" };
  }

  async postKeyToPid(options: PostKeyToPidOptions): Promise<PostToPidResult> {
    if (!Number.isInteger(options.pid) || options.pid <= 1) {
      return { ok: false, code: "INVALID_TARGET_PID", error: `Invalid target pid: ${options.pid}` };
    }
    const win = this.resolveTargetWindow(options.windowId, options.pid);
    if (!win) {
      return {
        ok: false,
        code: options.windowId ? "WINDOW_NOT_FOUND" : "WINDOW_AMBIGUOUS",
        error: `Target window not found for pid=${options.pid}`
      };
    }
    if (win.bundleId === "com.bitwarden.desktop") {
      return { ok: false, code: "PRIVACY_BLOCKED", privacyBlocked: true, error: "Blocked by Privacy Shield" };
    }
    const lower = options.key.toLowerCase();
    this.state.actionLog.push(`post_key_to_pid(${win.id}, ${lower})`);
    if ((lower === "enter" || lower === "return") && win.id === "win_term") {
      const cmd = this.state.terminalInput.trim();
      if (cmd) {
        this.state.terminalLines.push(`$ ${cmd}`);
        this.state.terminalLines.push(`✓ Executed "${cmd}" in sandbox (0ms)`);
        this.state.terminalInput = "";
      }
    } else if ((lower === "enter" || lower === "return") && win.id === "win_notes") {
      this.state.notesSent = true;
    } else if (lower === "tab" && win.id === "win_browser") {
      this.state.browserTab = this.state.browserTab === "product" ? "reviews" : "product";
    }
    return { ok: true, method: "post_to_pid" };
  }

  async postTextToPid(options: PostTextToPidOptions): Promise<PostToPidResult> {
    if (!Number.isInteger(options.pid) || options.pid <= 1) {
      return { ok: false, code: "INVALID_TARGET_PID", error: `Invalid target pid: ${options.pid}` };
    }
    const win = this.resolveTargetWindow(options.windowId, options.pid);
    if (!win) {
      return {
        ok: false,
        code: options.windowId ? "WINDOW_NOT_FOUND" : "WINDOW_AMBIGUOUS",
        error: `Target window not found for pid=${options.pid}`
      };
    }
    if (win.bundleId === "com.bitwarden.desktop") {
      return { ok: false, code: "PRIVACY_BLOCKED", privacyBlocked: true, error: "Blocked by Privacy Shield" };
    }
    this.state.actionLog.push(`post_text_to_pid(${win.id}, "${options.text.slice(0, 40)}")`);
    if (win.id === "win_notes") {
      this.state.notesBody += (this.state.notesBody.endsWith("\n") ? "" : "\n") + options.text;
    } else if (win.id === "win_browser") {
      this.state.browserSearch = options.text;
    } else if (win.id === "win_term") {
      this.state.terminalInput += options.text;
    }
    return { ok: true, method: "post_to_pid" };
  }

  async focusWindow(windowId: string): Promise<void> {
    const exists = this.getWindows().some((w) => w.id === windowId);
    if (exists) {
      this.state.activeWindowId = windowId;
      this.state.notesFocused = windowId === "win_notes";
      this.state.terminalFocused = windowId === "win_term";
      this.state.browserSearchFocused = false;
    }
  }

  async move(x: number, y: number): Promise<void> {
    this.state.cursor = {
      x: Math.max(0, Math.min(this.dimensions.width, Math.round(x))),
      y: Math.max(0, Math.min(this.dimensions.height, Math.round(y)))
    };
  }

  async click(
    x: number,
    y: number,
    button: MouseButton,
    count: number,
    options?: ClickDispatchOptions
  ): Promise<void> {
    if (isBackgroundCall(options)) {
      if (button !== "left" || count !== 1) {
        throw createBackgroundError(
          "REQUIRES_FOREGROUND",
          "Background click only supports single left AX press",
          true
        );
      }
      const res = await this.axPress({
        x,
        y,
        role: options?.element?.role,
        title: options?.element?.label,
        index: options?.somId ?? options?.element?.somId,
        windowId: options?.windowId,
        pid: options?.pid,
        background: true,
        allowGlobalFallback: false
      });
      if (!res.ok) {
        throw createBackgroundError(
          String(res.code ?? "REQUIRES_FOREGROUND"),
          res.reason ?? "Background click requires foreground",
          Boolean(res.requiresForeground)
        );
      }
      return;
    }

    await this.move(x, y);
    this.state.lastClick = { x: this.state.cursor.x, y: this.state.cursor.y, button, count, at: Date.now() };
    this.state.actionLog.push(`click(${button}×${count}) @ ${this.state.cursor.x},${this.state.cursor.y}`);

    // Focus whichever window contains (x,y)
    const windows = this.getWindows();
    const hitWin = windows.find(
      (w) => x >= w.x && x <= w.x + w.width && y >= w.y && y <= w.y + w.height
    );
    if (hitWin) {
      this.state.activeWindowId = hitWin.id;
    }

    this.state.notesFocused = false;
    this.state.browserSearchFocused = false;
    this.state.terminalFocused = false;

    const hitEl = this.getElements().find(
      (el) => x >= el.x && x <= el.x + el.width && y >= el.y && y <= el.y + el.height
    );
    if (!hitEl) return;

    switch (hitEl.id) {
      case "browser_search":
        this.state.browserSearchFocused = true;
        break;
      case "notes_editor":
        this.state.notesFocused = true;
        break;
      case "term_input":
        this.state.terminalFocused = true;
        break;
      default:
        this.applySandboxElementAction(hitEl.id);
        break;
    }
  }

  async mouseDown(x: number, y: number, _button: MouseButton): Promise<void> {
    await this.move(x, y);
  }

  async mouseUp(x: number, y: number, _button: MouseButton): Promise<void> {
    await this.move(x, y);
  }

  async drag(from: Point, to: Point): Promise<void> {
    await this.move(from.x, from.y);
    await this.move(to.x, to.y);
    this.state.actionLog.push(`drag ${from.x},${from.y} -> ${to.x},${to.y}`);
  }

  async scroll(dy: number, dx: number, options?: ScrollDispatchOptions): Promise<void> {
    if (isBackgroundCall(options)) {
      throw createBackgroundError(
        "REQUIRES_FOREGROUND",
        "Background scroll requires CDP or foreground focus",
        true
      );
    }
    const id = this.state.activeWindowId;
    this.state.scrollOffset[id] = Math.max(0, (this.state.scrollOffset[id] ?? 0) + dy);
    this.state.actionLog.push(`scroll dy=${dy} dx=${dx} (${id})`);
  }

  async typeText(text: string, _delayMs: number, options?: TypeDispatchOptions): Promise<void> {
    if (isBackgroundCall(options)) {
      const res = await this.axSetValue(text, {
        x: options?.x,
        y: options?.y,
        role: options?.element?.role,
        title: options?.element?.label,
        index: options?.somId ?? options?.element?.somId,
        focus: false,
        submit: options?.submit ?? false,
        windowId: options?.windowId,
        pid: options?.pid,
        background: true,
        allowGlobalFallback: false
      });
      if (!res.ok) {
        throw createBackgroundError(
          String(res.code ?? "REQUIRES_FOREGROUND"),
          res.reason ?? "Background type requires foreground",
          Boolean(res.requiresForeground)
        );
      }
      return;
    }
    if (this.state.notesFocused || this.state.activeWindowId === "win_notes") {
      this.state.notesBody += (this.state.notesBody.endsWith("\n") ? "" : "\n") + text;
    } else if (this.state.browserSearchFocused) {
      this.state.browserSearch = text;
    } else if (this.state.terminalFocused || this.state.activeWindowId === "win_term") {
      this.state.terminalInput += text;
    }
    this.state.actionLog.push(`text "${text.slice(0, 40)}"`);
  }

  async pressKey(chord: string, options?: PressKeyDispatchOptions): Promise<void> {
    if (isBackgroundCall(options)) {
      throw createBackgroundError(
        "REQUIRES_FOREGROUND",
        "Background key press must use postKeyToPid or CDP",
        true
      );
    }
    const lower = chord.toLowerCase();
    this.state.actionLog.push(`press ${lower}`);
    if (lower === "enter" || lower === "return") {
      if (this.state.terminalFocused || this.state.activeWindowId === "win_term") {
        const cmd = this.state.terminalInput.trim();
        if (cmd) {
          this.state.terminalLines.push(`$ ${cmd}`);
          this.state.terminalLines.push(`✓ Executed "${cmd}" in sandbox (0ms)`);
          this.state.terminalInput = "";
        }
      }
    } else if (lower === "backspace" || lower === "delete") {
      if (this.state.activeWindowId === "win_sheet" && this.state.selectedRowId !== null) {
        this.state.spreadsheetRows = this.state.spreadsheetRows.map((r) =>
          r.id === this.state.selectedRowId ? { ...r, deleted: true } : r
        );
      }
    } else if (lower === "ctrl+tab") {
      this.state.browserTab = this.state.browserTab === "product" ? "reviews" : "product";
    } else if (lower === "cmd+c" || lower === "ctrl+c") {
      this.state.clipboard = this.state.notesBody;
    } else if (lower === "cmd+v" || lower === "ctrl+v") {
      if (this.state.clipboard && this.state.notesFocused) {
        this.state.notesBody += "\n" + this.state.clipboard;
      }
    }
  }

  async keyDown(_key: string): Promise<void> {}
  async keyUp(_key: string): Promise<void> {}
  async releaseAll(): Promise<void> {}

  async openApp(appName: string): Promise<void> {
    const lower = appName.toLowerCase();
    if (/note|备忘录|笔记/.test(lower)) this.state.activeWindowId = "win_notes";
    else if (/safari|chrome|browser|shop|浏览器/.test(lower)) this.state.activeWindowId = "win_browser";
    else if (/number|excel|sheet|表格|预算/.test(lower)) this.state.activeWindowId = "win_sheet";
    else if (/term|zsh|bash|终端/.test(lower)) this.state.activeWindowId = "win_term";
    else if (/bitwarden|vault|password|密码/.test(lower)) this.state.activeWindowId = "win_vault";
    this.state.actionLog.push(`open ${appName} -> ${this.state.activeWindowId}`);
  }

  async openUrl(url: string): Promise<void> {
    this.state.activeWindowId = "win_browser";
    this.state.browserSearch = url;
    this.state.actionLog.push(`open_url ${url}`);
  }
}
