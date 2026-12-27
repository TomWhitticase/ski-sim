/**
 * Per-frame CPU timings, split by system, for `scripts/perf.mjs` (`?prof=1`). Off, every
 * call is a single branch. On, each frame records the time since the previous frame
 * started (the frame interval), the frame loop's own CPU time and each section's share
 * (`lap` measures from the previous lap), in flat typed arrays so recording allocates
 * nothing. `take()` hands the recorded frames over and starts again.
 */
export class FrameProfiler {
  readonly enabled: boolean;
  readonly names: string[] = [];
  private readonly index = new Map<string, number>();
  private readonly capacity: number;
  private intervals: Float32Array;
  private cpu: Float32Array;
  private sections: Float32Array;
  private count = 0;
  private frameStart = 0;
  private lapStart = 0;
  private lastStart = 0;
  private static readonly MAX_SECTIONS = 32;

  constructor(enabled: boolean, capacity = 20_000) {
    this.enabled = enabled;
    this.capacity = enabled ? capacity : 0;
    this.intervals = new Float32Array(this.capacity);
    this.cpu = new Float32Array(this.capacity);
    this.sections = new Float32Array(this.capacity * FrameProfiler.MAX_SECTIONS);
  }

  /** The frame loop starts. */
  begin(now: number): void {
    if (!this.enabled) return;
    if (this.count < this.capacity) {
      this.intervals[this.count] = this.lastStart ? now - this.lastStart : 0;
      this.sections.fill(
        0,
        this.count * FrameProfiler.MAX_SECTIONS,
        (this.count + 1) * FrameProfiler.MAX_SECTIONS,
      );
    }
    this.lastStart = now;
    this.frameStart = now;
    this.lapStart = now;
  }

  /** The work since the last lap (or the frame's start) was `name`. */
  lap(name: string): void {
    if (!this.enabled) return;
    const now = performance.now();
    let i = this.index.get(name);
    if (i === undefined) {
      if (this.names.length >= FrameProfiler.MAX_SECTIONS) return;
      i = this.names.length;
      this.names.push(name);
      this.index.set(name, i);
    }
    if (this.count < this.capacity)
      this.sections[this.count * FrameProfiler.MAX_SECTIONS + i]! += now - this.lapStart;
    this.lapStart = now;
  }

  /** Record a count for this frame (e.g. shadow cascades rendered) in place of a time. */
  note(name: string, value: number): void {
    if (!this.enabled) return;
    const now = this.lapStart;
    this.lap(name);
    const i = this.index.get(name);
    if (i !== undefined && this.count < this.capacity)
      this.sections[this.count * FrameProfiler.MAX_SECTIONS + i] = value;
    this.lapStart = now;
  }

  /** The frame loop ends. */
  end(): void {
    if (!this.enabled) return;
    if (this.count < this.capacity) {
      this.cpu[this.count] = performance.now() - this.frameStart;
      this.count++;
    }
  }

  /** The frames recorded since the last call: intervals, CPU and per-section times (ms). */
  take(): {
    names: string[];
    interval: number[];
    cpu: number[];
    sections: number[][];
  } {
    const n = this.count;
    const sections = this.names.map((_, s) =>
      Array.from({ length: n }, (_, f) => this.sections[f * FrameProfiler.MAX_SECTIONS + s]!),
    );
    const out = {
      names: [...this.names],
      interval: Array.from(this.intervals.subarray(0, n)),
      cpu: Array.from(this.cpu.subarray(0, n)),
      sections,
    };
    this.count = 0;
    return out;
  }
}
