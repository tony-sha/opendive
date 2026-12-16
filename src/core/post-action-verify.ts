// Fast Post-Action Lightweight Verification (Text Entry, Message Send, Navigation/Focus)
// Compares compact before/after snapshot summaries (AX input value, focused element,
// window title, chat region, and frameHash) to prevent blind duplicate typing/resending.

import crypto from "node:crypto";
import type { AxElement, DesktopSnapshot, WindowInfo } from "./types.js";

export interface FocusedElementSummary {
  id?: string;
  role?: string;
  label?: string;
  value?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  focused?: boolean;
}

export interface ActionSnapshotSummary {
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  url?: string | null;
  frameHash?: string | null;
  inputValue?: string | null;
  focusedElement?: FocusedElementSummary | null;
  chatAreaText?: string | null;
  transcriptHash?: string | null;
  frontmostWindow?: WindowInfo | null;
  elements?: Array<AxElement & { focused?: boolean }>;
  timestamp?: number;
}

export type PostActionSnapshot = DesktopSnapshot | ActionSnapshotSummary;

export interface NormalizedSnapshotSummary {
  appName: string;
  bundleId: string;
  windowTitle: string;
  url: string;
  frameHash: string;
  hasInputValue: boolean;
  inputValue: string;
  focusedKey: string;
  focusedRole: string;
  focusedLabel: string;
  chatAreaText: string;
  nonInputSignature: string;
  elementsSignature: string;
  elementCount: number;
}

export type PostActionVerifyStatus =
  | "entered"
  | "already_present"
  | "not_entered"
  | "sent"
  | "possibly_sent"
  | "not_sent"
  | "changed"
  | "unchanged";

export interface PostActionVerifyResult {
  verified: boolean;
  confidence: number;
  status: PostActionVerifyStatus;
  reason: string;
  advice: string;
  shouldAvoidRetyping: boolean;
  signals: {
    inputChanged: boolean;
    inputCleared: boolean;
    titleChanged: boolean;
    appChanged: boolean;
    focusChanged: boolean;
    frameHashChanged: boolean;
    elementsChanged: boolean;
    chatRegionChanged: boolean;
  };
}

const TEXT_INPUT_ROLE_RE =
  /(textfield|textarea|text_field|text_area|searchfield|search_field|combobox|combo_box|textbox|input|edit)/i;

function isTextInputElement(el: FocusedElementSummary | AxElement | null | undefined): boolean {
  if (!el || typeof el.role !== "string") return false;
  return TEXT_INPUT_ROLE_RE.test(el.role);
}

function hashText(input: string): string {
  if (!input) return "";
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function findPrimaryInputElement(
  elements: Array<AxElement & { focused?: boolean }>
): (AxElement & { focused?: boolean }) | null {
  const focusedInput = elements.find((el) => el.focused && isTextInputElement(el));
  if (focusedInput) return focusedInput;

  const withValue = elements.find(
    (el) => isTextInputElement(el) && typeof el.value === "string" && el.value.length > 0
  );
  if (withValue) return withValue;

  return elements.find((el) => isTextInputElement(el)) ?? null;
}

function findFocusedElement(
  snap: PostActionSnapshot
): FocusedElementSummary | null {
  const summary = snap as ActionSnapshotSummary;
  if (summary.focusedElement && typeof summary.focusedElement === "object") {
    return summary.focusedElement;
  }
  const elements = Array.isArray(snap.elements)
    ? (snap.elements as Array<AxElement & { focused?: boolean }>)
    : [];
  const explicitlyFocused = elements.find((el) => el.focused);
  if (explicitlyFocused) return explicitlyFocused;
  return findPrimaryInputElement(elements);
}

/**
 * Extracts a compact, deterministic summary from either a full `DesktopSnapshot`
 * or a lightweight `ActionSnapshotSummary`.
 */
export function summarizeSnapshotForVerify(
  snap: PostActionSnapshot | null | undefined
): NormalizedSnapshotSummary {
  if (!snap || typeof snap !== "object") {
    return {
      appName: "",
      bundleId: "",
      windowTitle: "",
      url: "",
      frameHash: "",
      hasInputValue: false,
      inputValue: "",
      focusedKey: "",
      focusedRole: "",
      focusedLabel: "",
      chatAreaText: "",
      nonInputSignature: "",
      elementsSignature: "",
      elementCount: 0
    };
  }

  const s = snap as ActionSnapshotSummary;
  const fw = s.frontmostWindow ?? null;
  const appName = (s.appName ?? fw?.app ?? "").trim();
  const bundleId = (s.bundleId ?? fw?.bundleId ?? "").trim();
  const windowTitle = (s.windowTitle ?? fw?.title ?? "").trim();
  const url = typeof s.url === "string" ? s.url.trim() : "";
  const frameHash = typeof s.frameHash === "string" ? s.frameHash.trim() : "";

  const elements = Array.isArray(s.elements) ? s.elements : [];
  const focused = findFocusedElement(snap);
  const primaryInput =
    focused && isTextInputElement(focused) ? focused : findPrimaryInputElement(elements);

  let hasInputValue = false;
  let inputValue = "";
  if (typeof s.inputValue === "string") {
    hasInputValue = true;
    inputValue = s.inputValue;
  } else if (focused && typeof focused.value === "string" && isTextInputElement(focused)) {
    hasInputValue = true;
    inputValue = focused.value;
  } else if (primaryInput && typeof primaryInput.value === "string") {
    hasInputValue = true;
    inputValue = primaryInput.value;
  }

  const focusedRole = (focused?.role ?? "").trim();
  const focusedLabel = (focused?.label ?? "").trim();
  const focusedKey = focused
    ? [
        focused.id ?? "",
        focusedRole,
        focusedLabel,
        focused.x ?? "",
        focused.y ?? ""
      ].join("|")
    : "";

  const nonInputParts: string[] = [];
  const allParts: string[] = [];
  for (const el of elements) {
    const val = typeof el.value === "string" ? el.value : "";
    const sig = `${el.id}|${el.role}|${el.label}|${val}|${el.x},${el.y}`;
    allParts.push(sig);
    if (!isTextInputElement(el)) {
      const content = [el.label, val].filter(Boolean).join(" ").trim();
      if (content) nonInputParts.push(content);
    }
  }

  const rawChatAreaText =
    typeof s.chatAreaText === "string"
      ? s.chatAreaText
      : nonInputParts.join("\n");
  const transcriptSig =
    typeof s.transcriptHash === "string" && s.transcriptHash.trim()
      ? s.transcriptHash.trim()
      : hashText(rawChatAreaText);

  return {
    appName,
    bundleId,
    windowTitle,
    url,
    frameHash,
    hasInputValue,
    inputValue,
    focusedKey,
    focusedRole,
    focusedLabel,
    chatAreaText: rawChatAreaText,
    nonInputSignature: transcriptSig,
    elementsSignature: hashText(allParts.join("\n")),
    elementCount: elements.length
  };
}

function computeBaseSignals(
  before: NormalizedSnapshotSummary,
  after: NormalizedSnapshotSummary
) {
  const inputChanged =
    before.hasInputValue && after.hasInputValue && before.inputValue !== after.inputValue;
  const inputCleared =
    after.hasInputValue &&
    after.inputValue.trim() === "" &&
    (!before.hasInputValue || before.inputValue.trim().length > 0);
  const titleChanged =
    Boolean(before.windowTitle || after.windowTitle) &&
    before.windowTitle !== after.windowTitle;
  const appChanged =
    (Boolean(before.appName || after.appName) && before.appName !== after.appName) ||
    (Boolean(before.bundleId || after.bundleId) && before.bundleId !== after.bundleId);
  const focusChanged =
    Boolean(before.focusedKey || after.focusedKey) && before.focusedKey !== after.focusedKey;
  const frameHashChanged =
    Boolean(before.frameHash && after.frameHash) && before.frameHash !== after.frameHash;
  const elementsChanged =
    (before.elementCount > 0 || after.elementCount > 0) &&
    before.elementsSignature !== after.elementsSignature;
  const chatRegionChanged =
    Boolean(before.nonInputSignature && after.nonInputSignature) &&
    before.nonInputSignature !== after.nonInputSignature;

  return {
    inputChanged,
    inputCleared,
    titleChanged,
    appChanged,
    focusChanged,
    frameHashChanged,
    elementsChanged,
    chatRegionChanged
  };
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Verifies whether `expectedText` was actually entered into the target input field,
 * or whether identical content was already present so we avoid duplicate pasting.
 */
export function verifyTextEntered(
  before: PostActionSnapshot | null | undefined,
  after: PostActionSnapshot | null | undefined,
  expectedText: string
): PostActionVerifyResult {
  const b = summarizeSnapshotForVerify(before);
  const a = summarizeSnapshotForVerify(after);
  const signals = computeBaseSignals(b, a);
  const expected = expectedText.trim();

  if (!expected) {
    return {
      verified: false,
      confidence: 0,
      status: "not_entered",
      reason: "Expected text is empty; nothing to verify.",
      advice: "Provide non-empty expected text before calling verifyTextEntered.",
      shouldAvoidRetyping: false,
      signals
    };
  }

  const expectedNorm = normalizeWhitespace(expected);

  if (a.hasInputValue) {
    const afterTrim = a.inputValue.trim();
    const beforeTrim = b.hasInputValue ? b.inputValue.trim() : "";
    const afterNorm = normalizeWhitespace(a.inputValue);
    const beforeNorm = b.hasInputValue ? normalizeWhitespace(b.inputValue) : "";

    const alreadyHadExact = b.hasInputValue && beforeNorm.includes(expectedNorm);
    const nowHasExact = afterNorm.includes(expectedNorm);

    if (alreadyHadExact && nowHasExact && beforeTrim === afterTrim) {
      return {
        verified: true,
        confidence: 0.92,
        status: "already_present",
        reason: "Expected text was already present in the input field and remained unchanged.",
        advice: "Do NOT paste or type the text again; proceed directly to the next action.",
        shouldAvoidRetyping: true,
        signals
      };
    }

    if (nowHasExact) {
      const exactMatch = afterTrim === expected;
      return {
        verified: true,
        confidence: exactMatch ? 0.97 : 0.88,
        status: "entered",
        reason: exactMatch
          ? "Target input AX value matches the expected text."
          : "Target input AX value contains the expected text.",
        advice: "Text entry verified. Proceed with the next step (respecting send confirmation policy).",
        shouldAvoidRetyping: true,
        signals
      };
    }

    if (b.hasInputValue && beforeTrim === afterTrim) {
      return {
        verified: false,
        confidence: 0.9,
        status: "not_entered",
        reason: "Target input AX value did not change and does not contain the expected text.",
        advice: "Click/focus the target input field first, then retry entering the text.",
        shouldAvoidRetyping: false,
        signals
      };
    }

    return {
      verified: false,
      confidence: 0.78,
      status: "not_entered",
      reason: "Input value changed, but does not contain the expected text.",
      advice: "Inspect the current input value before retyping to avoid corrupting partial text.",
      shouldAvoidRetyping: false,
      signals
    };
  }

  // Fallback when AX input value is unavailable (e.g., WebGL/custom canvas)
  if (signals.frameHashChanged || signals.elementsChanged) {
    return {
      verified: true,
      confidence: 0.58,
      status: "entered",
      reason: "AX input value is unavailable, but screen frameHash/elements changed after typing.",
      advice: "Visual change detected after typing; avoid blindly retyping without inspecting the field.",
      shouldAvoidRetyping: true,
      signals
    };
  }

  return {
    verified: false,
    confidence: 0.72,
    status: "not_entered",
    reason: "Neither AX input value nor frameHash changed after typing.",
    advice: "Ensure the input field has keyboard focus before retrying text entry.",
    shouldAvoidRetyping: false,
    signals
  };
}

/**
 * Verifies whether a message send action succeeded by checking if the composer input cleared
 * or the conversation transcript area updated. Explicitly warns against blind retyping when unsent.
 */
export function verifyMessageSent(
  before: PostActionSnapshot | null | undefined,
  after: PostActionSnapshot | null | undefined,
  sentText?: string
): PostActionVerifyResult {
  const b = summarizeSnapshotForVerify(before);
  const a = summarizeSnapshotForVerify(after);
  const signals = computeBaseSignals(b, a);
  const sent = (sentText ?? "").trim();
  const sentNorm = sent ? normalizeWhitespace(sent) : "";

  const sentAppearedInChat =
    Boolean(sentNorm) &&
    normalizeWhitespace(a.chatAreaText).includes(sentNorm) &&
    !normalizeWhitespace(b.chatAreaText).includes(sentNorm);

  if (a.hasInputValue) {
    const afterTrim = a.inputValue.trim();
    const afterNorm = normalizeWhitespace(a.inputValue);
    const beforeTrim = b.hasInputValue ? b.inputValue.trim() : "";

    // Input cleared
    if (afterTrim === "") {
      if (b.hasInputValue && beforeTrim.length > 0) {
        const boosted = sentAppearedInChat || signals.chatRegionChanged || signals.frameHashChanged;
        return {
          verified: true,
          confidence: boosted ? 0.98 : 0.9,
          status: "sent",
          reason: sentAppearedInChat
            ? "Composer input cleared and sent message appeared in chat area."
            : "Composer input cleared after send action.",
          advice: "Message send verified. Do not retype or resend the same message.",
          shouldAvoidRetyping: true,
          signals
        };
      }
      if (sentAppearedInChat || signals.chatRegionChanged) {
        return {
          verified: true,
          confidence: 0.9,
          status: "sent",
          reason: "Composer input is empty and conversation area updated.",
          advice: "Message send verified. Do not retype or resend the same message.",
          shouldAvoidRetyping: true,
          signals
        };
      }
    }

    // Input STILL contains the unsent text!
    const stillContainsSent =
      (sentNorm && afterNorm.includes(sentNorm)) ||
      (b.hasInputValue && beforeTrim.length > 0 && afterTrim === beforeTrim);

    if (stillContainsSent) {
      return {
        verified: false,
        confidence: 0.93,
        status: "not_sent",
        reason: "Composer input was NOT cleared and still holds the unsent message.",
        advice:
          "Do NOT retype the same message! Check input focus and try `press enter` (or Cmd+Enter / click the Send button) instead.",
        shouldAvoidRetyping: true,
        signals
      };
    }
  }

  if (sentAppearedInChat || signals.chatRegionChanged) {
    return {
      verified: true,
      confidence: sentAppearedInChat ? 0.84 : 0.72,
      status: "sent",
      reason: sentAppearedInChat
        ? "Sent message appeared in the conversation transcript area."
        : "Conversation area updated after send action.",
      advice: "Message appears sent; do not retype the same message.",
      shouldAvoidRetyping: true,
      signals
    };
  }

  if (signals.frameHashChanged) {
    return {
      verified: false,
      confidence: 0.45,
      status: "possibly_sent",
      reason: "AX composer state is unavailable, though screen frameHash changed.",
      advice:
        "Inspect the chat transcript before taking action; do NOT blindly retype. If unsent, focus the composer and use `press enter`.",
      shouldAvoidRetyping: true,
      signals
    };
  }

  return {
    verified: false,
    confidence: 0.86,
    status: "not_sent",
    reason: "No input clearing, chat area update, or frameHash change detected after send.",
    advice:
      "Do NOT retype the same message; verify focus in the composer and try `press enter` or click Send.",
    shouldAvoidRetyping: true,
    signals
  };
}

/**
 * Verifies whether a click or shortcut caused a meaningful navigation, focus,
 * window title, AX tree, or visual frame change.
 */
export function verifyNavigationChanged(
  before: PostActionSnapshot | null | undefined,
  after: PostActionSnapshot | null | undefined
): PostActionVerifyResult {
  const b = summarizeSnapshotForVerify(before);
  const a = summarizeSnapshotForVerify(after);
  const signals = computeBaseSignals(b, a);
  const urlChanged = Boolean(b.url || a.url) && b.url !== a.url;

  const strongChanges: string[] = [];
  if (signals.appChanged) strongChanges.push("frontmost app");
  if (signals.titleChanged) strongChanges.push("window title");
  if (urlChanged) strongChanges.push("URL");
  if (signals.focusChanged) strongChanges.push("focused element");
  if (signals.elementsChanged) strongChanges.push("UI elements");

  if (strongChanges.length > 0) {
    const confidence = Math.min(0.98, 0.82 + strongChanges.length * 0.05);
    return {
      verified: true,
      confidence,
      status: "changed",
      reason: `Navigation/UI change detected (${strongChanges.join(", ")}).`,
      advice: "UI transition verified; proceed with the next step on the updated view.",
      shouldAvoidRetyping: false,
      signals
    };
  }

  if (signals.frameHashChanged) {
    return {
      verified: true,
      confidence: 0.72,
      status: "changed",
      reason: "Visual frameHash changed after interaction.",
      advice: "Visual change detected; verify the updated target region before acting again.",
      shouldAvoidRetyping: false,
      signals
    };
  }

  return {
    verified: false,
    confidence: 0.88,
    status: "unchanged",
    reason: "Window title, focus, UI elements, and frameHash remained unchanged.",
    advice:
      "Click or shortcut may have missed or been ignored. Try zoom-crop targeting, keyboard shortcut, or CDP/Browser Bridge.",
    shouldAvoidRetyping: false,
    signals
  };
}
