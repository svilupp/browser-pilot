import { type CDPClient, DEFAULT_CDP_COMMAND_TIMEOUT_MS } from '../../cdp/client.ts';
import { MAX_TIMER_MS, now, scheduleDeadline } from '../../runtime/clock.ts';
import type { NamedSessionHandback, NamedSessionOptions } from './named-session.ts';

/** Drain operations and release over the live IPC connection before disconnecting. */
export function createBorrowLifetime(options: NamedSessionOptions) {
  const grace = options.cleanupGraceMs ?? 1000;
  if (!Number.isFinite(grace) || grace < 0 || grace > MAX_TIMER_MS)
    throw new Error('cleanupGraceMs must be a nonnegative, finite timer delay');
  if (options.signal?.aborted || (options.deadline !== undefined && options.deadline <= now()))
    throw new Error('Named session borrowing cancelled before acquisition');

  const acquisition = new AbortController();
  const observations = new AbortController();
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const pending = new Set<Promise<unknown>>();
  let cdp: CDPClient | undefined;
  let disconnect: (() => Promise<void>) | undefined;
  let cleanup: Promise<void> | undefined;
  let returnedTarget: string | undefined;
  let receipt: Promise<NamedSessionHandback> | undefined;
  let releasing = false;
  let cleanupDeadline: number | undefined;
  let rearmCleanup: (() => void) | undefined;

  const expire = () => {
    if (!cdp) {
      acquisition.abort();
      return;
    }
    const graceDeadline = Math.min(now(), options.deadline ?? Infinity) + grace;
    if (cleanupDeadline === undefined || graceDeadline < cleanupDeadline) {
      cleanupDeadline = graceDeadline;
      rearmCleanup?.();
    }
    void detach().catch(() => {});
  };
  const stopDeadline = scheduleDeadline(options.deadline, expire);
  options.signal?.addEventListener('abort', expire, { once: true });

  function stopWatching() {
    stopDeadline();
    options.signal?.removeEventListener('abort', expire);
  }

  function detach(): Promise<void> {
    if (cleanup) return cleanup;
    cleanup = (async () => {
      let forced = false;
      let stopCleanupTimer: (() => void) | undefined;
      cleanupDeadline ??= now() + DEFAULT_CDP_COMMAND_TIMEOUT_MS;
      const limit = new Promise<void>((resolve) => {
        rearmCleanup = () => {
          stopCleanupTimer?.();
          stopCleanupTimer = scheduleDeadline(cleanupDeadline, () => {
            forced = true;
            resolve();
          });
        };
        rearmCleanup();
      });
      async function release() {
        await ready;
        await Promise.allSettled(pending);
        if (forced || !cdp) return;
        releasing = true;
        if (returnedTarget !== undefined) {
          receipt = cdp.send<NamedSessionHandback>(
            'daemon.handback',
            { targetId: returnedTarget },
            null
          );
          await receipt.catch(() => {});
        }
        if (!forced) await cdp.send('daemon.releaseLease', undefined, null);
      }
      try {
        await Promise.race([release(), limit]);
      } finally {
        rearmCleanup = undefined;
        stopCleanupTimer?.();
        stopWatching();
        if (disconnect) await disconnect();
        else await cdp?.close();
      }
    })();
    observations.abort(new Error('Named session borrowing has ended'));
    return cleanup;
  }

  return {
    acquisitionSignal: acquisition.signal,
    observationSignal: observations.signal,
    graceMs: grace,
    acquired(client: CDPClient) {
      cdp = client;
      if (acquisition.signal.aborted) expire();
    },
    initialized(close?: () => Promise<void>) {
      if (close) disconnect = close;
      markReady();
    },
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (cleanup || acquisition.signal.aborted)
        throw new Error('Named session borrowing has ended');
      const result = operation();
      pending.add(result);
      try {
        return await result;
      } finally {
        pending.delete(result);
      }
    },
    async handback({ targetId }: { targetId: string }): Promise<NamedSessionHandback> {
      if (returnedTarget !== undefined && returnedTarget !== targetId)
        throw new Error('Owner handback already selected another target');
      if (releasing && returnedTarget === undefined)
        throw new Error('Named session release has already started');
      returnedTarget = targetId;
      try {
        await detach();
      } catch (error) {
        await receipt;
        throw error;
      }
      if (!receipt) throw new Error('Owner handback did not complete before cleanup timed out');
      return await receipt;
    },
    detach,
  };
}
