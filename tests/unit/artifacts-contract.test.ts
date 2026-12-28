/** The ArtifactSink contract, run against every sink. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import * as crypto from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock, MemoryArtifactSink } from '../../src/adapters/memory/index.ts';
import { NodeArtifactSink } from '../../src/artifacts/node.ts';
import type { ArtifactSink, OperationContext } from '../../src/artifacts/types.ts';

interface Harness {
  sink: ArtifactSink;
  refPrefix: string;
  read(path: string): Promise<Uint8Array | undefined>;
  /** Everything stored, including leftover temp files and directories. */
  list(): Promise<string[]>;
  cleanup(): Promise<void>;
}

const sinks: Array<[string, () => Promise<Harness>]> = [
  [
    'MemoryArtifactSink',
    async () => {
      const sink = MemoryArtifactSink();
      return {
        sink,
        refPrefix: 'memory://',
        read: async (path) => sink.store.get(path)?.bytes,
        list: async () => [...sink.store.keys()],
        cleanup: async () => {},
      };
    },
  ],
  [
    'NodeArtifactSink',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'artifacts-contract-'));
      return {
        sink: NodeArtifactSink({ root }),
        refPrefix: `file://${root}/`,
        read: async (path) => new Uint8Array(await readFile(join(root, path))),
        list: () => readdir(root, { recursive: true }),
        cleanup: () => rm(root, { recursive: true, force: true }),
      };
    },
  ],
];

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  return { signal: new AbortController().signal, clock: new FakeClock(), ...overrides };
}

const text = (value: string) => new TextEncoder().encode(value);
const sha256 = (bytes: Uint8Array) =>
  `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

describe.each(sinks)('%s contract', (_name, makeHarness) => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await makeHarness();
  });
  afterEach(() => harness.cleanup());

  const put = (
    path: string,
    bytes: Uint8Array,
    options: { ctx?: OperationContext; overwrite?: boolean } = {}
  ) => harness.sink.put(bytes, { path, type: 'text/plain', ctx: makeCtx(), ...options });

  test('stores the bytes and reports ref, size, hash and type', async () => {
    const bytes = text('hello world');
    expect(await put('a/b/file.txt', bytes)).toEqual({
      status: 'written',
      ref: `${harness.refPrefix}a/b/file.txt`,
      path: 'a/b/file.txt',
      size: bytes.byteLength,
      hash: sha256(bytes),
      type: 'text/plain',
    });
    expect(await harness.read('a/b/file.txt')).toEqual(bytes);
  });

  // Buffer.slice() aliases its memory, unlike Uint8Array.slice().
  test.each([
    ['Buffer', () => Buffer.from([0, 1, 2, 3, 4])],
    ['Uint8Array', () => Uint8Array.of(0, 1, 2, 3, 4)],
  ])('snapshots a %s view before returning the put promise', async (_type, makeBacking) => {
    const backing = makeBacking();
    const original = Uint8Array.of(1, 2, 3);

    const pending = put('view.bin', backing.subarray(1, 4));
    backing.fill(9);

    expect(await pending).toMatchObject({ status: 'written', size: 3, hash: sha256(original) });
    expect(await harness.read('view.bin')).toEqual(original);
  });

  test('fails before dispatch when the input view is detached', async () => {
    const bytes = Uint8Array.of(1);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });

    expect(await put('new-dir/detached.bin', bytes)).toMatchObject({
      status: 'failed',
      dispatched: false,
    });
    expect(await harness.list()).toEqual([]);
  });

  test.each([
    ['../escape.txt', 'traversal'],
    ['a/../../escape.txt', 'traversal'],
    ['/etc/passwd', 'absolute'],
  ])('rejects %s', async (path, error) => {
    expect(await put(path, text('x'))).toEqual({
      status: 'failed',
      path,
      error: expect.stringContaining(error),
      dispatched: false,
    });
    expect(await harness.list()).toEqual([]);
  });

  test('normalizes a/../b to b', async () => {
    expect(await put('a/../b', text('x'))).toMatchObject({
      status: 'written',
      ref: `${harness.refPrefix}b`,
    });
    expect(await harness.list()).toEqual(['b']);
  });

  test.each([
    ['a', 'a/b', 'parent path component is not a directory'],
    ['a/b', 'a', 'target exists and is not a regular file'],
  ])('after %s, rejects %s with and without overwrite', async (first, second, error) => {
    expect((await put(first, text('first'))).status).toBe('written');
    const before = await harness.list();
    for (const overwrite of [false, true]) {
      expect(await put(second, text('second'), { overwrite })).toMatchObject({
        status: 'failed',
        error,
        dispatched: false,
      });
    }
    expect(await harness.read(first)).toEqual(text('first'));
    expect(await harness.list()).toEqual(before);
  });

  test('replaces an existing entry only with overwrite', async () => {
    await put('exists.txt', text('old'));

    expect((await put('exists.txt', text('new'))).status).toBe('failed');
    expect(await harness.read('exists.txt')).toEqual(text('old'));

    expect((await put('exists.txt', text('new'), { overwrite: true })).status).toBe('written');
    expect(await harness.read('exists.txt')).toEqual(text('new'));
  });

  test('concurrent no-overwrite puts publish one winner and leave nothing else', async () => {
    const results = await Promise.all([
      put('collision.txt', text('first')),
      put('collision.txt', text('second')),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['failed', 'written']);
    const winner = results[0].status === 'written' ? 'first' : 'second';
    expect(await harness.read('collision.txt')).toEqual(text(winner));
    expect(await harness.list()).toEqual(['collision.txt']);
  });

  test.each([
    ['an aborted signal', { signal: AbortSignal.abort() }, 'aborted before start'],
    [
      'an expired deadline',
      { clock: new FakeClock(1000), deadline: 500 },
      'deadline exceeded before start',
    ],
  ])('stores nothing with %s', async (_case, overrides, error) => {
    expect(await put('never.txt', text('x'), { ctx: makeCtx(overrides) })).toMatchObject({
      status: 'failed',
      error,
      dispatched: false,
    });
    expect(await harness.list()).toEqual([]);
  });
});
