import { ApiError } from "../core/retry.ts";

/**
 * Fault injection shared by both fake APIs. Everything here is synthetic; it
 * exists so tests and the demo can show how the bridge behaves when a real
 * API pushes back.
 */
export interface FaultConfig {
  /** Every Nth call answers 429 with this Retry-After (ms). 0 = off. */
  rateLimitEvery: number;
  retryAfterMs: number;
  /** Queue of one-shot failures keyed by operation name ("update", "create", ...). */
  scripted: { op: string; status: number; message: string; times: number }[];
}

export class Faults {
  config: FaultConfig = { rateLimitEvery: 0, retryAfterMs: 1000, scripted: [] };
  calls = 0;

  check(op: string): void {
    this.calls++;
    const s = this.config.scripted.find((x) => x.op === op && x.times > 0);
    if (s) {
      s.times--;
      throw new ApiError(s.status, s.message);
    }
    const n = this.config.rateLimitEvery;
    if (n > 0 && this.calls % n === 0) {
      throw new ApiError(429, "rate limit: too many requests", this.config.retryAfterMs);
    }
  }

  failNext(op: string, status: number, message: string, times = 1): void {
    this.config.scripted.push({ op, status, message, times });
  }

  reset(): void {
    this.config = { rateLimitEvery: 0, retryAfterMs: 1000, scripted: [] };
    this.calls = 0;
  }
}

export interface Clock {
  now(): number;
}

/** A clock that only moves when told to, and never returns the same ms twice. */
export class ManualClock implements Clock {
  private t: number;
  constructor(start = Date.UTC(2026, 11, 9, 16, 0, 0)) {
    this.t = start;
  }
  now(): number {
    return ++this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

/** Wall clock, made strictly increasing so updatedAt works as a version number. */
export class SystemClock implements Clock {
  private last = 0;
  now(): number {
    this.last = Math.max(Date.now(), this.last + 1);
    return this.last;
  }
}
