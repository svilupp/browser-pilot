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

describe('MemoryArtifactSink', () => {
  test('writes bytes and returns correct sha256/size/type', async () => {
    const sink = MemoryArtifactSink();
    const bytes = new TextEncoder().encode('hello world');
    const ctx = makeCtx();

    const result = await sink.put(bytes, { path: 'a/b/file.txt', type: 'text/plain', ctx });

    expect(result.status).toBe('written');
    if (result.status !== 'written') throw new Error('expected written');
    const expectedHash = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    expect(result.hash).toBe(expectedHash);
    expect(result.size).toBe(bytes.byteLength);
    expect(result.type).toBe('text/plain');
    expect(result.ref).toBe('memory://a/b/file.txt');

    const stored = sink.store.get('a/b/file.txt');
    expect(stored).toBeDefined();
    expect(stored?.bytes).toEqual(bytes);
  });

  test('keeps stored bytes when a Buffer view is reused after a written result', async () => {
    const sink = MemoryArtifactSink();
    const backing = Buffer.from([0, 1, 2, 3, 4]);
    const bytes = backing.subarray(1, 4);
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');

    const result = await sink.put(bytes, {
      path: 'view.bin',
      type: 'application/octet-stream',
      ctx: makeCtx(),
    });
    expect(result).toMatchObject({ status: 'written', hash: `sha256:${hash}` });
    backing.fill(9);

    const stored = sink.store.get('view.bin');
    expect(stored?.hash).toBe(hash);
    expect(Array.from(stored?.bytes ?? [])).toEqual([1, 2, 3]);
  });

  test('snapshots a subarray before returning the put promise', async () => {
    const sink = MemoryArtifactSink();
    const backing = Uint8Array.of(0, 1, 2, 3, 4);
    const original = Uint8Array.of(1, 2, 3);
    const hash = crypto.createHash('sha256').update(original).digest('hex');

    const put = sink.put(backing.subarray(1, 4), {
      path: 'view.bin',
      type: 'application/octet-stream',
      ctx: makeCtx(),
    });
    backing.fill(9);

    expect(await put).toMatchObject({
      status: 'written',
      size: original.byteLength,
      hash: `sha256:${hash}`,
    });
    expect(sink.store.get('view.bin')).toMatchObject({ bytes: original, hash });
  });

  test('fails before dispatch when the input view is detached', async () => {
    const sink = MemoryArtifactSink();
    const bytes = Uint8Array.of(1);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });

    const result = await sink.put(bytes, {
      path: 'detached.bin',
      type: 'application/octet-stream',
      ctx: makeCtx(),
    });

    expect(result).toMatchObject({ status: 'failed', dispatched: false });
    expect(sink.store.size).toBe(0);
  });

  test('rejects ../ traversal', async () => {
    const sink = MemoryArtifactSink();
    const ctx = makeCtx();
    const result = await sink.put(new Uint8Array([1]), {
      path: '../escape.txt',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
  });

  test('normalizes a/../b to b, matching NodeArtifactSink semantics', async () => {
    const sink = MemoryArtifactSink();
    const ctx = makeCtx();
    const result = await sink.put(new Uint8Array([1]), {
      path: 'a/../b',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('written');
    if (result.status !== 'written') throw new Error('expected written');
    expect(result.ref).toBe('memory://b');
    expect(sink.store.has('b')).toBe(true);
    expect(sink.store.has('a')).toBe(false);
  });

  test('still rejects traversal that escapes the root after normalization', async () => {
    const sink = MemoryArtifactSink();
    const ctx = makeCtx();
    const result = await sink.put(new Uint8Array([1]), {
      path: 'a/../../escape.txt',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
  });

  test('rejects put("a/b") after put("a") - parent path component is not a directory', async () => {
    const sink = MemoryArtifactSink();
    const first = await sink.put(new Uint8Array([1]), {
      path: 'a',
      type: 'text/plain',
      ctx: makeCtx(),
    });
    expect(first.status).toBe('written');

    const result = await sink.put(new Uint8Array([2]), {
      path: 'a/b',
      type: 'text/plain',
      ctx: makeCtx(),
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
    expect(sink.store.has('a/b')).toBe(false);
  });

  test('rejects put("a") when "a" is already a directory (has a/b stored)', async () => {
    const sink = MemoryArtifactSink();
    const first = await sink.put(new Uint8Array([1]), {
      path: 'a/b',
      type: 'text/plain',
      ctx: makeCtx(),
    });
    expect(first.status).toBe('written');

    const result = await sink.put(new Uint8Array([2]), {
      path: 'a',
      type: 'text/plain',
      ctx: makeCtx(),
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
    expect(sink.store.has('a')).toBe(false);
  });

  test('rejects absolute path', async () => {
    const sink = MemoryArtifactSink();
    const ctx = makeCtx();
    const result = await sink.put(new Uint8Array([1]), {
      path: '/etc/passwd',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
  });

  test('existing entry: failed without overwrite, written with overwrite', async () => {
    const sink = MemoryArtifactSink();
    const ctx1 = makeCtx();
    await sink.put(new TextEncoder().encode('old'), {
      path: 'exists.txt',
      type: 'text/plain',
      ctx: ctx1,
    });

    const failResult = await sink.put(new TextEncoder().encode('new'), {
      path: 'exists.txt',
      type: 'text/plain',
      ctx: makeCtx(),
    });
    expect(failResult.status).toBe('failed');

    const okResult = await sink.put(new TextEncoder().encode('new'), {
      path: 'exists.txt',
      type: 'text/plain',
      ctx: makeCtx(),
      overwrite: true,
    });
    expect(okResult.status).toBe('written');
    expect(new TextDecoder().decode(sink.store.get('exists.txt')?.bytes)).toBe('new');
  });

  test('concurrent no-overwrite puts publish only one winner', async () => {
    const sink = MemoryArtifactSink();
    const ctx = makeCtx();
    const [first, second] = await Promise.all([
      sink.put(new TextEncoder().encode('first'), {
        path: 'collision.txt',
        type: 'text/plain',
        ctx,
      }),
      sink.put(new TextEncoder().encode('second'), {
        path: 'collision.txt',
        type: 'text/plain',
        ctx,
      }),
    ]);

    expect([first.status, second.status].sort()).toEqual(['failed', 'written']);
    const content = new TextDecoder().decode(sink.store.get('collision.txt')?.bytes);
    expect(['first', 'second']).toContain(content);
  });

  test('already aborted signal -> failed', async () => {
    const sink = MemoryArtifactSink();
    const controller = new AbortController();
    controller.abort();
    const ctx = makeCtx({ signal: controller.signal });

    const result = await sink.put(new Uint8Array([1]), {
      path: 'never.txt',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
    expect(sink.store.has('never.txt')).toBe(false);
  });

  test('deadline already expired -> failed dispatched:false, nothing stored', async () => {
    const sink = MemoryArtifactSink();
    const ctx = makeCtx({ clock: new FakeClock(1000), deadline: 500 });

    const result = await sink.put(new Uint8Array([1]), {
      path: 'never.txt',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.dispatched).toBe(false);
    expect(sink.store.has('never.txt')).toBe(false);
  });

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
