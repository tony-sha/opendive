// Mid-Run Pause, Resume, and Instruction Steer State Machine
// Coordinates race-free turn-boundary pausing, AbortSignal-safe wakeup,
// and user mid-flight instruction injection for multi-turn desktop tasks.

export interface SteerHistoryItem {
  instruction: string;
  timestamp: number;
  turn: number;
  consumedAt?: number;
}

export interface SteerState {
  paused: boolean;
  pendingSteer: string | null;
  steerHistory: SteerHistoryItem[];
  stepLabel: string;
  currentTurn: number;
  maxTurns: number;
}

export type SteerStateListener = (state: SteerState) => void;

interface PauseWaiter {
  resolve: (proceed: boolean) => void;
  cleanup: () => void;
}

export class TaskSteerController {
  private paused = false;
  private pendingSteer: string | null = null;
  private steerHistory: SteerHistoryItem[] = [];
  private stepLabel = "";
  private currentTurn = 0;
  private maxTurns = 8;

  private waiters = new Set<PauseWaiter>();
  private listeners = new Set<SteerStateListener>();

  constructor(initial: { maxTurns?: number; stepLabel?: string } = {}) {
    if (typeof initial.maxTurns === "number" && initial.maxTurns > 0) {
      this.maxTurns = initial.maxTurns;
    }
    if (typeof initial.stepLabel === "string") {
      this.stepLabel = initial.stepLabel;
    }
  }

  /**
   * Returns a defensive snapshot of the current steer/pause state for UI subscriptions.
   */
  getState(): SteerState {
    return {
      paused: this.paused,
      pendingSteer: this.pendingSteer,
      steerHistory: this.steerHistory.map((item) => ({ ...item })),
      stepLabel: this.stepLabel,
      currentTurn: this.currentTurn,
      maxTurns: this.maxTurns
    };
  }

  /**
   * Subscribes to state transitions; returns an unsubscribe callback.
   */
  subscribe(listener: SteerStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber failures from task control loop
      }
    }
  }

  private wakeWaiters(proceed: boolean): void {
    if (this.waiters.size === 0) return;
    const pending = Array.from(this.waiters);
    this.waiters.clear();
    for (const waiter of pending) {
      waiter.cleanup();
      waiter.resolve(proceed);
    }
  }

  /**
   * Requests a pause at the next turn boundary.
   */
  pause(): SteerState {
    if (!this.paused) {
      this.paused = true;
      this.notify();
    }
    return this.getState();
  }

  /**
   * Resumes a paused task and immediately wakes any suspended `waitIfPaused` caller.
   */
  resume(): SteerState {
    const wasPaused = this.paused;
    this.paused = false;
    this.wakeWaiters(true);
    if (wasPaused) {
      this.notify();
    }
    return this.getState();
  }

  /**
   * Injects a user mid-flight steering instruction, records it in history,
   * automatically wakes a paused task, and queues it for the next turn.
   */
  steer(instruction: string): SteerState {
    const trimmed = instruction.trim();
    if (!trimmed) {
      return this.getState();
    }

    this.pendingSteer = trimmed;
    this.steerHistory.push({
      instruction: trimmed,
      timestamp: Date.now(),
      turn: this.currentTurn
    });
    this.paused = false;
    this.wakeWaiters(true);
    this.notify();
    return this.getState();
  }

  /**
   * Atomically takes and clears the queued steer instruction for the upcoming turn.
   */
  consumePendingSteer(): string | null {
    const next = this.pendingSteer;
    if (!next) return null;

    this.pendingSteer = null;
    const now = Date.now();
    for (const item of this.steerHistory) {
      if (item.consumedAt === undefined) {
        item.consumedAt = now;
      }
    }
    this.notify();
    return next;
  }

  /**
   * Suspends at a turn boundary while `paused === true`.
   * Resolves immediately with `false` if `signal` is already aborted or aborts mid-wait,
   * preventing deadlocks when a paused task is cancelled or superseded.
   */
  waitIfPaused(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.resolve(false);
    }
    if (!this.paused) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const finish = (proceed: boolean) => {
        if (settled) return;
        settled = true;
        this.waiters.delete(entry);
        entry.cleanup();
        resolve(proceed);
      };

      const onAbort = () => {
        finish(false);
      };

      const entry: PauseWaiter = {
        resolve: finish,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        }
      };

      this.waiters.add(entry);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          finish(false);
          return;
        }
      }

      // Re-check after registration in case resume/steer raced synchronously
      if (!this.paused) {
        finish(true);
      }
    });
  }

  /**
   * Updates step label / turn progress metadata for UI mini-pill subscribers.
   */
  setProgress(update: {
    stepLabel?: string;
    currentTurn?: number;
    maxTurns?: number;
  }): SteerState {
    let changed = false;
    if (update.stepLabel !== undefined && update.stepLabel !== this.stepLabel) {
      this.stepLabel = update.stepLabel;
      changed = true;
    }
    if (
      typeof update.currentTurn === "number" &&
      Number.isFinite(update.currentTurn) &&
      update.currentTurn !== this.currentTurn
    ) {
      this.currentTurn = Math.max(0, Math.floor(update.currentTurn));
      changed = true;
    }
    if (
      typeof update.maxTurns === "number" &&
      Number.isFinite(update.maxTurns) &&
      update.maxTurns > 0 &&
      update.maxTurns !== this.maxTurns
    ) {
      this.maxTurns = Math.floor(update.maxTurns);
      changed = true;
    }
    if (changed) {
      this.notify();
    }
    return this.getState();
  }

  /**
   * Initializes controller state for a newly started multi-turn run.
   */
  startRun(opts: { maxTurns?: number; stepLabel?: string } = {}): SteerState {
    this.paused = false;
    this.pendingSteer = null;
    this.steerHistory = [];
    this.currentTurn = 0;
    if (typeof opts.maxTurns === "number" && opts.maxTurns > 0) {
      this.maxTurns = Math.floor(opts.maxTurns);
    }
    this.stepLabel = opts.stepLabel ?? "";
    this.wakeWaiters(false);
    this.notify();
    return this.getState();
  }

  /**
   * Clears pause state when a run finishes or aborts so no waiter remains suspended.
   */
  finishRun(stepLabel?: string): SteerState {
    this.paused = false;
    if (stepLabel !== undefined) {
      this.stepLabel = stepLabel;
    }
    this.wakeWaiters(false);
    this.notify();
    return this.getState();
  }

  /**
   * Resets all steer/pause state back to defaults.
   */
  reset(): SteerState {
    this.paused = false;
    this.pendingSteer = null;
    this.steerHistory = [];
    this.currentTurn = 0;
    this.stepLabel = "";
    this.wakeWaiters(false);
    this.notify();
    return this.getState();
  }
}

/**
 * Formats a consumed steer instruction for inclusion in the next planner turn prompt.
 */
export function formatSteerPromptContext(
  instruction: string,
  history: SteerHistoryItem[] = []
): string {
  const trimmed = instruction.trim();
  if (!trimmed) return "";
  const prior = history
    .slice(0, -1)
    .map((h) => `- Turn ${h.turn}: ${h.instruction}`);
  const parts = [
    `USER STEER CORRECTION (highest priority — adjust your plan immediately): ${trimmed}`
  ];
  if (prior.length > 0) {
    parts.push(`Earlier steer notes:\n${prior.join("\n")}`);
  }
  return parts.join("\n");
}
