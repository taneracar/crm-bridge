/** Errors the API clients raise, shaped after the HTTP statuses the real APIs return. */
export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  /** Called before each wait; the engine counts retries with it. */
  onRetry?: (attempt: number, delayMs: number, err: ApiError) => void;
  /** 0..1, injected so tests are deterministic. */
  random?: () => number;
}

/**
 * Retries 429 and 5xx. A 429's Retry-After wins over our own backoff; otherwise
 * exponential backoff with full jitter, capped. 4xx other than 429 fail at once.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const random = opts.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || !e.retryable || attempt >= opts.maxAttempts) throw e;
      const backoff = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** (attempt - 1));
      const delay = e.retryAfterMs ?? Math.round(backoff * random());
      opts.onRetry?.(attempt, delay, e);
      await opts.sleep(delay);
    }
  }
}
