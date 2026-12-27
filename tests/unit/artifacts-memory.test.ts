import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import * as crypto from 'node:crypto';
import { FakeClock, MemoryArtifactSink } from '../../src/adapters/memory/index.ts';
import type { OperationContext } from '../../src/artifacts/types.ts';
import { waitUntil } from '../utils/retry.ts';

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    signal: new AbortController().signal,
    clock: new FakeClock(),
    ...overrides,
  };
}

// Shared behavior lives in artifacts-contract.test.ts.
describe('MemoryArtifactSink', () => {
  test.each([
    ['deadline', 'deadline exceeded before start'],
    ['cancellation', 'aborted before start'],
    ['cancellation from the clock', 'aborted before start'],
  ] as const)('%s during synchronous preparation fails before dispatch', async (mode, error) => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const deadline = 10;
    const sink = MemoryArtifactSink({ delayMs: 20 });
    let abortOnClockRead = false;
    let writeStarted = false;
    const ctx = makeCtx({
      signal: controller.signal,
      deadline,
      clock: {
        now() {
          if (abortOnClockRead) controller.abort();
          return clock.now();
        },
        sleep(ms, signal) {
          const waiting = clock.sleep(ms, signal);
          if (!signal) {
            writeStarted = true;
          } else if (mode === 'deadline') {
            clock.setTime(deadline);
          } else if (mode === 'cancellation') {
            controller.abort();
          } else {
            abortOnClockRead = true;
          }
          return waiting;
        },
      },
    });

    const result = await sink.put(Uint8Array.of(1), {
      path: 'never.txt',
      type: 'text/plain',
      ctx,
    });

    expect(result).toEqual({ status: 'failed', path: 'never.txt', error, dispatched: false });
    expect(writeStarted).toBe(false);
    expect(clock.pendingSleeps).toBe(0);
    expect(sink.store.has('never.txt')).toBe(false);
  });

  test('publishes the original Buffer view after a pending result and caller reuse', async () => {
    const clock = new FakeClock();
    const delayMs = 1000;
    const ctx = makeCtx({ clock, deadline: 10 });
    const sink = MemoryArtifactSink({ delayMs });
    const backing = Buffer.from([0, 1, 2, 3, 4]);
    const original = Uint8Array.of(1, 2, 3);
    const hash = crypto.createHash('sha256').update(original).digest('hex');
    const put = sink.put(backing.subarray(1, 4), {
      path: 'slow.txt',
      type: 'text/plain',
      ctx,
    });
    clock.advance(10);

    const result = await put;
    try {
      expect(result).toMatchObject({ status: 'write_pending_after_deadline', path: 'slow.txt' });
      expect(sink.store.has('slow.txt')).toBe(false);
      backing.fill(9);
    } finally {
      clock.setTime(delayMs);
    }

    await waitUntil(() => sink.store.has('slow.txt'), { interval: 10 });
    expect(sink.store.get('slow.txt')).toMatchObject({ bytes: original, hash });
    expect(result.status).toBe('write_pending_after_deadline');
  });

  test('abort via ctx.signal mid-write -> pending, no partial state visible before completion', async () => {
    const sink = MemoryArtifactSink({ delayMs: 50 });
    const controller = new AbortController();
    const clock = new FakeClock();
    const ctx = makeCtx({ signal: controller.signal, clock });

    const putPromise = sink.put(new Uint8Array([9]), {
      path: 'abort-mid.txt',
      type: 'text/plain',
      ctx,
    });
    controller.abort();
    const result = await putPromise;

    expect(result.status).toBe('write_pending_after_deadline');
    expect(sink.store.has('abort-mid.txt')).toBe(false);
    clock.advance(50);
    await waitUntil(() => sink.store.has('abort-mid.txt'), { interval: 10 });
  });
});
