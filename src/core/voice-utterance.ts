// Voice Utterance Segmentation, Noise Filtering & Emergency/Instant Keyword Helpers
// Shared by Web Studio GlassComposer and unit tests; mirrored in native OpenDiveMacApp.swift.

const STRIP_EDGE_PUNCT_RE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const STRIP_ALL_PUNCT_RE = /[\s\p{P}\p{S}]+/gu;
const FILLER_NOISE_RE = /^(?:uh+|um+|ah+|oh+|er+|hm+|mm+|嗯+|啊+|呃+|哦+|唉+|诶+)$/i;

const EMERGENCY_STOP_RE = /^(?:停止|停下|暂停|急停|取消|算了|stop|cancel|abort|halt|never\s*mind)$/i;

const INSTANT_VOICE_RE =
  /^(?:向下滚动|向上滚动|往下滑|往上滑|清除标注|清屏|清除画面|左键点击|双击|右键点击|scroll\s+down|scroll\s+up|clear\s+annotations|clear\s+drawings|double\s+click|right\s+click)$/i;

export function cleanVoiceText(raw: string): string {
  return raw.replace(STRIP_EDGE_PUNCT_RE, "").trim();
}

export function isMeaningfulUtterance(raw: string): boolean {
  const cleaned = cleanVoiceText(raw);
  if (!cleaned) return false;
  if (FILLER_NOISE_RE.test(cleaned)) return false;
  const core = cleaned.replace(STRIP_ALL_PUNCT_RE, "");
  return core.length >= 2;
}

export function isEmergencyVoiceStopCommand(raw: string): boolean {
  const cleaned = cleanVoiceText(raw);
  return EMERGENCY_STOP_RE.test(cleaned);
}

export function isInstantVoiceCommand(raw: string): boolean {
  const cleaned = cleanVoiceText(raw);
  return INSTANT_VOICE_RE.test(cleaned);
}

export function extractIncrementalUtterance(
  fullTranscript: string,
  committedLength: number
): { delta: string; nextCommittedLength: number } {
  const safeOffset = committedLength > fullTranscript.length ? 0 : Math.max(0, committedLength);
  const rawSlice = fullTranscript.slice(safeOffset);
  const delta = cleanVoiceText(rawSlice);
  return {
    delta,
    nextCommittedLength: fullTranscript.length
  };
}

export type VoiceConfirmDecision = "approve" | "cancel" | null;

const VOICE_CONFIRM_NEGATION_GUARD_RE =
  /(?:不|别|勿|没|算了|取消|停止|拒绝)|(?<![a-z])(?:no|not|never|don'?t|do\s+not|cancel|stop|deny|abort|reject|decline)(?![a-z])/i;

const VOICE_CONFIRM_CANCEL_ZH_EXACT = new Set([
  "取消",
  "不要",
  "别发",
  "别删",
  "算了",
  "停止",
  "拒绝",
  "不行",
  "不",
  "停",
  "别",
  "不用",
  "不发",
  "不删",
  "不要发",
  "不要删",
  "不要确认",
  "不许发",
  "别执行",
  "别点",
  "取消吧",
  "算了吧",
  "停下",
  "停下来",
  "不确认",
  "不允许",
  "不同意"
]);

const VOICE_CONFIRM_CANCEL_EN_EXACT = new Set([
  "cancel",
  "no",
  "stop",
  "deny",
  "abort",
  "never mind",
  "nevermind",
  "don't",
  "dont",
  "nope",
  "reject",
  "decline",
  "don't allow",
  "dont allow",
  "do not allow",
  "don't confirm",
  "dont confirm",
  "do not confirm",
  "not yes",
  "don't send",
  "dont send",
  "do not send",
  "don't delete",
  "dont delete",
  "do not delete",
  "don't approve",
  "dont approve",
  "do not approve"
]);

const VOICE_CONFIRM_APPROVE_ZH_EXACT = new Set([
  "确认",
  "允许",
  "同意",
  "好的",
  "行",
  "可以",
  "发吧",
  "执行",
  "继续",
  "确定",
  "确认吧",
  "允许吧",
  "同意吧",
  "行吧",
  "可以吧",
  "发出去",
  "确认执行",
  "允许执行",
  "确认发送",
  "确认删除"
]);

const VOICE_CONFIRM_APPROVE_EN_EXACT = new Set([
  "confirm",
  "allow",
  "yes",
  "approve",
  "approved",
  "go ahead",
  "proceed",
  "do it",
  "send it",
  "confirm it",
  "allow it"
]);

/**
 * Parses a voice transcript when a ConfirmRing / pending confirm gate is active.
 * Strictly guards against negations ("不要确认", "don't allow", "not yes") and ignores
 * ambient noise / unrelated speech (returns null).
 */
export function parseVoiceConfirmDecision(raw: string): VoiceConfirmDecision {
  const cleaned = cleanVoiceText(raw);
  if (!cleaned) return null;

  const compactZh = cleaned.replace(/[\s，。！？、,.!?]+/g, "");
  const normalizedEn = cleaned
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

  if (
    VOICE_CONFIRM_CANCEL_ZH_EXACT.has(compactZh) ||
    VOICE_CONFIRM_CANCEL_EN_EXACT.has(normalizedEn) ||
    /^(?:don'?t|do\s+not|not)\s+(?:allow|confirm|approve|send|delete|proceed|execute|do\s+it|yes)$/i.test(
      normalizedEn
    ) ||
    /^(?:不要|别|不许|不能)(?:确认|允许|同意|执行|发送|发|删|继续)/.test(compactZh)
  ) {
    return "cancel";
  }

  // Never allow approve if any negative token appears anywhere in the phrase
  if (VOICE_CONFIRM_NEGATION_GUARD_RE.test(cleaned)) {
    return null;
  }

  if (
    VOICE_CONFIRM_APPROVE_ZH_EXACT.has(compactZh) ||
    VOICE_CONFIRM_APPROVE_EN_EXACT.has(normalizedEn)
  ) {
    return "approve";
  }

  return null;
}
