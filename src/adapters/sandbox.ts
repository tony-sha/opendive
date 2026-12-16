// Interactive Virtual Desktop Sandbox Adapter
// Provides a rich, real-time 1280x760 multi-window desktop environment with:
// - Spreadsheet ("Q4 Expenses.xlsx" — includes duplicate charges row to clean up!)
// - Notes ("Meeting Notes.md" — editable live text area + Save/Send buttons)
// - Browser ("SkyShop — Pink Retro Camera" — live search, reviews tab, Buy button triggering Auto-Review)
// - Terminal ("zsh — ~/workspace" — live command output)
// - Bitwarden Vault ("com.bitwarden.desktop" — live Privacy Shield demonstration!)

import type { AxElement, DesktopSnapshot, MouseButton, Point, WindowInfo } from "../core/types.js";
import type { DesktopAdapter } from "./types.js";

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

  private getWindows(): WindowInfo[] {
    const active = this.state.activeWindowId;
    return [
      {
        id: "win_sheet",
        app: "Numbers",
        bundleId: "com.apple.iWork.Numbers",
        title: "Q4 Expenses.xlsx — Budget Sheet",
        x: 44,
        y: 56,
        width: 610,
        height: 360,
        focused: active === "win_sheet"
      },
      {
        id: "win_browser",
        app: "Safari",
        bundleId: "com.apple.Safari",
        title: "SkyShop — Pink Retro Camera",
        x: 676,
        y: 56,
        width: 560,
        height: 360,
        focused: active === "win_browser"
      },
      {
        id: "win_notes",
        app: "Notes",
        bundleId: "com.apple.Notes",
        title: "Meeting Notes.md",
        x: 44,
        y: 436,
        width: 540,
        height: 276,
        focused: active === "win_notes"
      },
      {
        id: "win_term",
        app: "Terminal",
        bundleId: "com.apple.Terminal",
        title: "zsh — ~/opendive",
        x: 606,
        y: 436,
        width: 410,
        height: 276,
        focused: active === "win_term"
      },
      {
        id: "win_vault",
        app: "Bitwarden",
        bundleId: "com.bitwarden.desktop",
        title: "Bitwarden Vault — Locked Secrets",
        x: 1034,
        y: 436,
        width: 206,
        height: 276,
        focused: active === "win_vault",
        hasSecureInput: active === "win_vault"
      }
    ];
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

  async captureSnapshot(drawCursorInVideo: boolean): Promise<DesktopSnapshot> {
    this.frameSeq += 1;
    const windows = this.getWindows();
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

  async click(x: number, y: number, button: MouseButton, count: number): Promise<void> {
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
      case "browser_search":
        this.state.browserSearchFocused = true;
        break;
      case "browser_buy_btn":
        this.state.browserOrderPlaced = true;
        this.state.browserTab = "cart";
        break;
      case "notes_editor":
        this.state.notesFocused = true;
        break;
      case "notes_send_btn":
        this.state.notesSent = true;
        break;
      case "term_input":
        this.state.terminalFocused = true;
        break;
      default:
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

  async scroll(dy: number, dx: number): Promise<void> {
    const id = this.state.activeWindowId;
    this.state.scrollOffset[id] = Math.max(0, (this.state.scrollOffset[id] ?? 0) + dy);
    this.state.actionLog.push(`scroll dy=${dy} dx=${dx} (${id})`);
  }

  async typeText(text: string, _delayMs: number): Promise<void> {
    if (this.state.notesFocused || this.state.activeWindowId === "win_notes") {
      this.state.notesBody += (this.state.notesBody.endsWith("\n") ? "" : "\n") + text;
    } else if (this.state.browserSearchFocused) {
      this.state.browserSearch = text;
    } else if (this.state.terminalFocused || this.state.activeWindowId === "win_term") {
      this.state.terminalInput += text;
    }
    this.state.actionLog.push(`text "${text.slice(0, 40)}"`);
  }

  async pressKey(chord: string): Promise<void> {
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
