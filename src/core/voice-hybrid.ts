// Pure State Helpers for Hybrid Voice + Manual Editing + Optimistic Refine Lock
// Guarantees:
// 1. Manual edits freeze the current composer text as an anchor and consume prior speech output.
// 2. Async semantic refine results are applied ONLY if editRevision and snapshotText still match.

export interface VoiceHybridState {
  anchorText: string;
  consumedLength: number;
  lastTranscript: string;
  editRevision: number;
  userEdited: boolean;
}

export function createVoiceHybridState(currentInputText = ""): VoiceHybridState {
  return {
    anchorText: currentInputText,
    consumedLength: 0,
    lastTranscript: "",
    editRevision: 0,
    userEdited: false
  };
}

/**
 * Call whenever the user manually edits the composer input (keyboard/paste/backspace)
 * while voice recognition is active or paused. Freezes the edited text as the new
 * anchor, bumps editRevision, and marks all prior speech transcript characters as consumed.
 */
export function applyManualEditToVoiceState(
  state: VoiceHybridState,
  editedInputText: string
): VoiceHybridState {
  return {
    anchorText: editedInputText,
    consumedLength: state.lastTranscript.length,
    lastTranscript: state.lastTranscript,
    editRevision: state.editRevision + 1,
    userEdited: true
  };
}

/**
 * Joins an existing manually-edited anchor string with an incremental voice delta,
 * inserting a space only between adjacent ASCII alphanumeric tokens.
 */
export function joinAnchorAndVoiceDelta(anchorText: string, delta: string): string {
  if (!anchorText) return delta;
  if (!delta) return anchorText;
  const lastChar = anchorText[anchorText.length - 1];
  const firstChar = delta[0];
  if (/[A-Za-z0-9]/.test(lastChar) && /[A-Za-z0-9]/.test(firstChar)) {
    return `${anchorText} ${delta}`;
  }
  return `${anchorText}${delta}`;
}

/**
 * Merges a new cumulative speech transcript onto the current hybrid state without
 * overwriting or re-inserting previously edited/consumed portions.
 */
export function mergeVoiceTranscriptWithAnchor(
  state: VoiceHybridState,
  rawTranscript: string
): {
  nextState: VoiceHybridState;
  delta: string;
  composedText: string;
} {
  const transcript = rawTranscript;
  let effectiveConsumed = state.consumedLength;
  if (transcript.length < effectiveConsumed) {
    // Recognizer reset or rolled over to a fresh utterance
    effectiveConsumed = 0;
  }
  const delta = transcript.slice(effectiveConsumed);
  const changed = transcript !== state.lastTranscript;
  const nextState: VoiceHybridState = {
    anchorText: state.anchorText,
    consumedLength: effectiveConsumed,
    lastTranscript: transcript,
    editRevision: changed ? state.editRevision + 1 : state.editRevision,
    userEdited: state.userEdited
  };
  return {
    nextState,
    delta,
    composedText: joinAnchorAndVoiceDelta(state.anchorText, delta)
  };
}

/**
 * Optimistic concurrency check before applying an async /api/voice/refine result:
 * rejects stale responses if the user edited text or spoke new words in the meantime.
 */
export function canApplyVoiceRefineResult(
  state: Pick<VoiceHybridState, "editRevision">,
  snapshotText: string,
  snapshotRevision: number,
  currentComposerText: string
): boolean {
  return state.editRevision === snapshotRevision && currentComposerText === snapshotText;
}

/**
 * Commits a refined string into the hybrid state as the new anchor and consumes any
 * recognizer output seen up to this point so old words never return.
 */
export function applyVoiceRefineResult(
  state: VoiceHybridState,
  refinedText: string
): VoiceHybridState {
  return {
    anchorText: refinedText,
    consumedLength: state.lastTranscript.length,
    lastTranscript: state.lastTranscript,
    editRevision: state.editRevision + 1,
    userEdited: false
  };
}
