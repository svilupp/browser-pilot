/**
 * Centralized time access.
 *
 * All `Date.now()` / `new Date()` in library code should go through this
 * module so that ast-grep can enforce the boundary and tests can freeze time.
 */

import type { Clock } from '../core/execution.ts';

/** Monotonic-ish millisecond timestamp (wraps `Date.now()`). */
export function now(): number {
  return Date.now();
}

/** Real time source with cancellable sleeps. */
export const systemClock: Clock = {
  now,
  sleep(ms, signal) {
    return new Promise<void>((resolve, reject) => {
      const abortReason = () => {
        const reason: unknown = signal?.reason;
        return reason instanceof Error ? reason : new Error(String(reason ?? 'Aborted'));
      };
      if (signal?.aborted) {
        reject(abortReason());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortReason());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  },
};

/** Current time as an ISO-8601 string. */
export function isoNow(): string {
  return new Date().toISOString();
}
