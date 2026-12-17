// OpenDive Host <-> Companion Unix Domain Settings Socket
// Faithfully replicates /tmp/opendive-*/settings.sock:
// - 32-byte random hex authentication token on first line (5,000 ms auth timeout)
// - Newline-delimited JSON (NDJSON) control sections and launcher state synchronization

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import type { DesktopSession } from "../core/session.js";
import { makeSafeTempDirSync } from "../core/tmpdir.js";
import type { SettingsSection, OpenDiveSettings } from "../core/types.js";

export function buildSettingsSections(settings: OpenDiveSettings): SettingsSection[] {
  const configuredVendors = Object.entries(settings.configuredProviderKeys ?? {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([vendor]) => vendor);

  return [
    {
      title: "Shortcuts",
      controls: [
        {
          id: "launcherShortcut",
          label: "Open OpenDive",
          kind: "shortcut",
          value: settings.launcherShortcut,
          enabled: true,
          hint: "Global shortcut to summon or minimize the Liquid Glass composer."
        },
        {
          id: "stopShortcut",
          label: "Stop OpenDive",
          kind: "shortcut",
          value: settings.stopShortcut,
          enabled: true,
          hint: "Press Escape once to clear annotations, twice within 1s to emergency stop."
        }
      ]
    },
    {
      title: "Speed & Model",
      controls: [
        {
          id: "modelSpeed",
          label: "Model Speed",
          kind: "choice",
          value: settings.modelSpeed,
          enabled: true,
          hint: "Applies next time you stop OpenDive.",
          choices: [
            { value: "Default", label: "Default", caption: "Balanced accuracy & pacing" },
            { value: "Fast", label: "Fast", caption: "Lower latency streaming" },
            { value: "Fastest", label: "Fastest", caption: "Up to 26× faster thought-speed execution" }
          ]
        },
        {
          id: "cursorSpeed",
          label: "Cursor Speed",
          kind: "choice",
          value: settings.cursorSpeed,
          enabled: true,
          choices: [
            { value: "Slow", label: "Slow" },
            { value: "Default", label: "Default" },
            { value: "Fast", label: "Fast" },
            { value: "Instant", label: "Instant" }
          ]
        },
        {
          id: "theme",
          label: "Appearance / 外观主题",
          kind: "choice",
          value: settings.theme ?? "light",
          enabled: true,
          hint: "Apple Porcelain Light (default), Obsidian Dark, or follow macOS system appearance.",
          choices: [
            { value: "light", label: "浅色 (Light)" },
            { value: "dark", label: "深色 (Dark)" },
            { value: "system", label: "跟随系统 (System)" }
          ]
        },
        {
          id: "language",
          label: "Language / 语言",
          kind: "choice",
          value: settings.language ?? "zh-CN",
          enabled: true,
          hint: "UI, voice recognition, and model status/reply language.",
          choices: [
            { value: "zh-CN", label: "简体中文 (zh-CN)" },
            { value: "en-US", label: "English (en-US)" }
          ]
        },
        {
          id: "maxFps",
          label: "Maximum Video Frame Rate",
          kind: "slider",
          value: String(settings.maxFps),
          enabled: true,
          minimum: 5,
          maximum: 30,
          step: 5
        },
        {
          id: "includeSecondaryDisplays",
          label: "Multi-Display Collage Capture",
          kind: "toggle",
          value: String(Boolean(settings.includeSecondaryDisplays)),
          enabled: true,
          hint: "Append a compact secondary-display strip below the primary screen capture."
        },
        {
          id: "configuredProviderKeys",
          label: "Configured Provider Keys",
          kind: "info",
          value: configuredVendors.length > 0 ? configuredVendors.join(", ") : "none",
          enabled: true,
          hint: "Configured API keys are persisted with 0600 permissions and never exposed over IPC/HTTP."
        }
      ]
    },
    {
      title: "Safety & Privacy",
      controls: [
        {
          id: "privacyShield",
          label: "Password Manager & Incognito Shield",
          kind: "toggle",
          value: String(settings.privacyShield),
          enabled: true,
          hint: "Automatically blocks screen capture and input on Bitwarden, 1Password, Keychain, Proton Pass, and Incognito windows."
        },
        {
          id: "approvalPolicy",
          label: "Approval Policy",
          kind: "choice",
          value: settings.approvalPolicy ?? (settings.autoReview === false ? "full_access" : "smart_risk"),
          enabled: true,
          hint: "Controls when OpenDive prompts for confirmation before acting.",
          choices: [
            { value: "always_ask", label: "Ask for approval", caption: "Always ask before editing files, clicking submit, or using the web" },
            { value: "smart_risk", label: "Auto-approve safe actions", caption: "Only ask for approval on detected risky actions" },
            { value: "full_access", label: "Full access", caption: "Run desktop actions without confirmation prompts" }
          ]
        },
        {
          id: "autoReview",
          label: "Auto-Review Confirmations",
          kind: "toggle",
          value: String(settings.autoReview),
          enabled: true,
          hint: "Displays a radial confirmation ring before clicking Send, Delete, or Buy."
        },
        {
          id: "showCommands",
          label: "Show Streaming Command Log",
          kind: "toggle",
          value: String(settings.showCommands),
          enabled: true
        },
        {
          id: "continuousVoice",
          label: "Continuous Voice Mode",
          kind: "toggle",
          value: String(Boolean(settings.continuousVoice)),
          enabled: true,
          hint: "Keep listening continuously and submit utterances automatically on short pauses."
        },
        {
          id: "voiceAutoSend",
          label: "Auto-Send Voice on Pause",
          kind: "toggle",
          value: String(Boolean(settings.voiceAutoSend)),
          enabled: true,
          hint: "Automatically submit after manual microphone dictation pauses (never opens mic automatically)."
        },
        {
          id: "autoRefineVoice",
          label: "Auto-Refine Voice Transcripts",
          kind: "toggle",
          value: String(settings.autoRefineVoice !== false),
          enabled: true,
          hint: "Lightly fix homophones and punctuation on voice pause/stop without altering meaning."
        },
        {
          id: "incognitoMode",
          label: "Incognito History Mode",
          kind: "toggle",
          value: String(Boolean(settings.incognitoMode)),
          enabled: true,
          hint: "Skip persisting new tasks and step thumbnails to history.sqlite3."
        }
      ]
    }
  ];
}

export class OpenDiveSettingsSocketServer {
  readonly dirPath: string;
  readonly socketPath: string;
  readonly authToken: string;
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  private sequence = 0;

  constructor(private readonly session: DesktopSession) {
    // AF_UNIX sun_path has a 104/108-byte kernel limit on macOS/Linux; prefer /tmp if os.tmpdir() is long,
    // missing, unwritable, or an ephemeral /oacp-* directory.
    this.dirPath = makeSafeTempDirSync("opendive-", { maxLength: 50 });
    this.socketPath = path.join(this.dirPath, "settings.sock");
    this.authToken = crypto.randomBytes(32).toString("hex");
  }

  async start(): Promise<{ socketPath: string; authToken: string }> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.clients.add(socket);
        let authenticated = false;
        socket.setTimeout(5000, () => {
          if (!authenticated) socket.destroy();
        });
        socket.on("error", () => socket.destroy());
        socket.once("close", () => this.clients.delete(socket));

        const rl = readline.createInterface({ input: socket });
        rl.on("line", (line) => {
          if (!authenticated) {
            if (line.trim() !== this.authToken) {
              socket.destroy();
              return;
            }
            authenticated = true;
            socket.setTimeout(0);
            this.sendSnapshot(socket);
            return;
          }

          try {
            const msg = JSON.parse(line) as {
              sequence?: number;
              setControl?: { id: string; value: string };
              getSettings?: boolean;
            };
            if (msg.setControl) {
              this.applyControl(msg.setControl.id, msg.setControl.value);
              this.sendSnapshot(socket, msg.sequence);
            } else if (msg.getSettings) {
              this.sendSnapshot(socket, msg.sequence);
            }
          } catch {
            socket.write(
              JSON.stringify({ sequence: ++this.sequence, error: "Malformed NDJSON settings frame" }) + "\n"
            );
          }
        });
      });

      server.on("error", reject);
      server.listen(this.socketPath, () => {
        this.server = server;
        resolve({ socketPath: this.socketPath, authToken: this.authToken });
      });
    });
  }

  private applyControl(id: string, value: string): void {
    const patch: Partial<OpenDiveSettings> = {};
    if (id === "launcherShortcut") patch.launcherShortcut = value;
    else if (id === "stopShortcut") patch.stopShortcut = value;
    else if (id === "modelSpeed" && (value === "Default" || value === "Fast" || value === "Fastest")) {
      patch.modelSpeed = value;
    } else if (
      id === "cursorSpeed" &&
      (value === "Slow" || value === "Default" || value === "Fast" || value === "Instant")
    ) {
      patch.cursorSpeed = value;
    } else if (id === "maxFps") {
      const fps = Number(value);
      if (Number.isFinite(fps) && fps >= 1 && fps <= 60) patch.maxFps = fps;
    } else if (id === "privacyShield") patch.privacyShield = value === "true";
    else if (id === "autoReview") patch.autoReview = value === "true";
    else if (
      id === "approvalPolicy" &&
      (value === "always_ask" || value === "smart_risk" || value === "full_access")
    ) {
      patch.approvalPolicy = value;
    }
    else if (id === "showCommands") patch.showCommands = value === "true";
    else if (id === "continuousVoice") patch.continuousVoice = value === "true";
    else if (id === "voiceAutoSend") patch.voiceAutoSend = value === "true";
    else if (id === "includeSecondaryDisplays") patch.includeSecondaryDisplays = value === "true";
    else if (id === "autoRefineVoice") patch.autoRefineVoice = value === "true";
    else if (id === "incognitoMode") patch.incognitoMode = value === "true";
    else if (id === "language" && (value === "zh-CN" || value === "en-US")) patch.language = value;
    else if (id === "theme" && (value === "light" || value === "dark" || value === "system")) patch.theme = value;
    else if (id === "customBaseUrl") patch.customBaseUrl = value.trim() || undefined;
    else if (
      id === "providerKeys.openai" ||
      id === "providerKeys.anthropic" ||
      id === "providerKeys.gemini" ||
      id === "providerKeys.deepseek" ||
      id === "providerKeys.dashscope" ||
      id === "providerKeys.custom"
    ) {
      const vendor = id.slice("providerKeys.".length) as
        | "openai"
        | "anthropic"
        | "gemini"
        | "deepseek"
        | "custom";
      const trimmed = value.trim();
      patch.providerKeys = { [vendor]: trimmed || (null as unknown as string) };
    }
    this.session.updateSettings(patch);
  }

  private sendSnapshot(socket: net.Socket, sequence?: number): void {
    const overlay = this.session.getOverlayState();
    const payload = {
      sequence: sequence ?? ++this.sequence,
      visible: overlay.launcherState !== "closed",
      working: overlay.launcherState === "working",
      settingsReady: true,
      canReopen: true,
      sections: buildSettingsSections(this.session.getPublicSettings())
    };
    socket.write(JSON.stringify(payload) + "\n");
  }

  async close(): Promise<void> {
    for (const c of this.clients) c.destroy();
    this.clients.clear();
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
    fs.rmSync(this.dirPath, { recursive: true, force: true });
  }
}
