import { now as clockNow } from '../runtime/clock.ts';
import { CapabilityError } from './ports.ts';

export const DEFAULT_POLL_INTERVAL_MS = 100;

export function remainingTime(deadline: number, now = clockNow()): number {
  return Math.max(0, deadline - now);
}

/** Run a read only while there is time left, sharing the same budget with its transport. */
export async function readWithinDeadline<T>(
  read: (options: { timeout: number; signal?: AbortSignal }) => Promise<T>,
  deadline: number,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted();
  const timeout = remainingTime(deadline);
  if (timeout === 0) throw new CapabilityError('deadline');
  const options = { timeout, signal };
  const value = await withinBudget(read(options), options);
  signal?.throwIfAborted();
  if (remainingTime(deadline) === 0) throw new CapabilityError('deadline');
  return value;
}

/** Sleep at most until the deadline. Return false on cancellation or expiry. */
export async function sleepWithinDeadline(
  ms: number,
  deadline: number,
  signal?: AbortSignal
): Promise<boolean> {
  const remaining = remainingTime(deadline);
  if (signal?.aborted || remaining === 0) return false;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(ms, remaining));
    signal?.addEventListener('abort', done, { once: true });
  });
  return !signal?.aborted && remainingTime(deadline) > 0;
}

/** Bound a host operation even when the host ignores AbortSignal. Dispose late success. */
export function withinBudget<T>(
  pending: Promise<T>,
  options: { timeout?: number; signal?: AbortSignal },
  lateCleanup?: (value: T) => Promise<unknown> | void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () =>
      fail(new CapabilityError('cancelled', 'Host operation cancelled; outcome may be unknown'));
    const timer = setTimeout(
      () =>
        fail(
          new CapabilityError(
            'deadline',
            'Host operation deadline exceeded; outcome may be unknown'
          )
        ),
      options.timeout ?? 30000
    );
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    void pending.then(
      (value) => {
        if (settled) {
          void Promise.resolve(lateCleanup?.(value)).catch(() => {});
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(error);
        }
      }
    );
  });
}
