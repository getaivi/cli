// Logging that the network can trigger (`aivi serve` events) must not grow
// without bound when nobody reads the output: lines are dropped (and
// counted) while too much is waiting, and repeated rejections are
// summarised.
import type { Writable } from "node:stream";

export class BoundedLog {
  private dropped = 0;
  private readonly stream: Writable;
  private readonly limit: number;

  constructor(stream: Writable, limit = 64 * 1024) {
    this.stream = stream;
    this.limit = limit;
    stream.on("error", () => {}); // a closed pipe must not crash a background server
  }

  write(line: string): void {
    if (this.stream.destroyed || this.stream.writableLength > this.limit) {
      this.dropped++;
      return;
    }
    if (this.dropped) {
      this.stream.write(`(${this.dropped} log lines dropped: output was not being read)\n`);
      this.dropped = 0;
    }
    this.stream.write(line + "\n");
  }

  get droppedLines(): number { return this.dropped; }
}

/** Lets `burst` events through per `windowMs`, counts the rest, and reports the count once the window ends. */
export class RateLimiter {
  private windowStart = 0;
  private passed = 0;
  private suppressed = 0;
  private readonly burst: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(burst = 5, windowMs = 10_000, now = () => Date.now()) {
    this.burst = burst;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Whether to show this event; `summary` is how many were hidden in the window that just ended, if any. */
  allow(): { show: boolean; summary: number } {
    const t = this.now();
    let summary = 0;
    if (t - this.windowStart >= this.windowMs) {
      summary = this.suppressed;
      this.windowStart = t;
      this.passed = 0;
      this.suppressed = 0;
    }
    if (this.passed < this.burst) {
      this.passed++;
      return { show: true, summary };
    }
    this.suppressed++;
    return { show: false, summary };
  }
}
