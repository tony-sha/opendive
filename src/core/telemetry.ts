// Six-Clock Latency Profiler & Real-Time Performance Telemetry
// Tracks: Observation, Transport, Inference, Dispatch, App Response, Feedback

import type { ExecutionMode, SixClockSample } from "./types.js";

export interface TelemetrySummary {
  sampleCount: number;
  avgTotalMs: number;
  p50TotalMs: number;
  p95TotalMs: number;
  avgObservationMs: number;
  avgInferenceMs: number;
  avgDispatchMs: number;
  actionsPerMinute: number;
  currentFps: number;
  framesSent: number;
  framesSkippedChangeGate: number;
  recent: SixClockSample[];
}

export class SixClockProfiler {
  private samples: SixClockSample[] = [];
  private readonly maxSamples = 200;
  private framesSent = 0;
  private framesSkipped = 0;
  private currentFps = 0;
  private actionTimestamps: number[] = [];

  recordAction(sample: SixClockSample): void {
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
    this.actionTimestamps.push(sample.timestamp);
    this.pruneOldActions(sample.timestamp);
  }

  recordFrame(sent: boolean, fps: number): void {
    if (sent) this.framesSent += 1;
    else this.framesSkipped += 1;
    this.currentFps = fps;
  }

  private pruneOldActions(now: number): void {
    const cutoff = now - 60_000;
    while (this.actionTimestamps.length > 0 && this.actionTimestamps[0] < cutoff) {
      this.actionTimestamps.shift();
    }
  }

  createSample(params: {
    commandId: string;
    commandRaw: string;
    observationMs: number;
    transportMs: number;
    inferenceMs: number;
    dispatchMs: number;
    appResponseMs: number;
    feedbackMs: number;
    mode: ExecutionMode;
    source: "instant" | "model" | "mcp";
  }): SixClockSample {
    const totalMs =
      params.observationMs +
      params.transportMs +
      params.inferenceMs +
      params.dispatchMs +
      params.appResponseMs +
      params.feedbackMs;
    const sample: SixClockSample = {
      ...params,
      totalMs: Math.round(totalMs * 100) / 100,
      timestamp: Date.now()
    };
    this.recordAction(sample);
    return sample;
  }

  getSummary(): TelemetrySummary {
    const now = Date.now();
    this.pruneOldActions(now);
    const n = this.samples.length;
    if (n === 0) {
      return {
        sampleCount: 0,
        avgTotalMs: 0,
        p50TotalMs: 0,
        p95TotalMs: 0,
        avgObservationMs: 0,
        avgInferenceMs: 0,
        avgDispatchMs: 0,
        actionsPerMinute: 0,
        currentFps: this.currentFps,
        framesSent: this.framesSent,
        framesSkippedChangeGate: this.framesSkipped,
        recent: []
      };
    }

    const totals = this.samples.map((s) => s.totalMs).sort((a, b) => a - b);
    const avg = (arr: number[]) =>
      Math.round((arr.reduce((sum, v) => sum + v, 0) / arr.length) * 10) / 10;

    return {
      sampleCount: n,
      avgTotalMs: avg(totals),
      p50TotalMs: totals[Math.floor(n * 0.5)] ?? 0,
      p95TotalMs: totals[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0,
      avgObservationMs: avg(this.samples.map((s) => s.observationMs)),
      avgInferenceMs: avg(this.samples.map((s) => s.inferenceMs)),
      avgDispatchMs: avg(this.samples.map((s) => s.dispatchMs)),
      actionsPerMinute: this.actionTimestamps.length,
      currentFps: this.currentFps,
      framesSent: this.framesSent,
      framesSkippedChangeGate: this.framesSkipped,
      recent: this.samples.slice(-24)
    };
  }
}
