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
