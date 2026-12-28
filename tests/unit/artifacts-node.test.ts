import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock } from '../../src/adapters/memory/index.ts';
import { checkDestination } from '../../src/artifacts/destination.ts';
import { NodeArtifactSink } from '../../src/artifacts/node.ts';
import type { OperationContext } from '../../src/artifacts/types.ts';
import { waitUntil } from '../utils/retry.ts';

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    signal: new AbortController().signal,
    clock: new FakeClock(),
    ...overrides,
  };
}

// NOTE: an EACCES-style permission-denied case (e.g. a read-only parent
// directory) is not exercised here — Bun/Node test runs are frequently
// executed as a user that can still write into 0o555 dirs on macOS/CI
// sandboxes, making such a test flaky/unreliable across environments. The
// `checkDestination`/`writeAtomic` error paths already funnel any lstat or
// open() errno (including EACCES) into a generic `failed` result via
// `errnoCode()`, exercised indirectly by the other failure-path tests.

// Shared behavior lives in artifacts-contract.test.ts.
describe('NodeArtifactSink', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'artifacts-node-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('rejects dangling symlink as final entry and does not create target', async () => {
    const sink = NodeArtifactSink({ root });
    const ctx = makeCtx();
    await symlink(join(root, 'nonexistent-target'), join(root, 'dangling-link'));

    const result = await sink.put(new Uint8Array([1]), {
      path: 'dangling-link',
      type: 'text/plain',
      ctx,
    });

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.error).toContain('symlink');

    await expect(readFile(join(root, 'nonexistent-target'))).rejects.toThrow();
  });

  test('rejects existing-target symlink', async () => {
    const sink = NodeArtifactSink({ root });
    const ctx = makeCtx();
    await Bun.write(join(root, 'real-target.txt'), 'x');
    await symlink(join(root, 'real-target.txt'), join(root, 'link-to-real'));

    const result = await sink.put(new Uint8Array([1]), {
      path: 'link-to-real',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.error).toContain('symlink');
  });

  test('rejects symlinked parent directory', async () => {
    const sink = NodeArtifactSink({ root });
    const ctx = makeCtx();
    const realDir = join(root, 'real-dir');
    await mkdir(realDir);
    await symlink(realDir, join(root, 'link-dir'));

    const result = await sink.put(new Uint8Array([1]), {
      path: 'link-dir/file.txt',
      type: 'text/plain',
      ctx,
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.error).toContain('symlinked parent');
  });

  test('does not create a parent directory if the deadline expires during preparation', async () => {
    const sink = NodeArtifactSink({ root });
    const clock = new FakeClock();
    const ctx = makeCtx({
      deadline: 10,
      clock: {
        now: () => clock.now(),
        sleep(ms, signal) {
          // Consume the remaining budget synchronously while keeping the timer pending.
          clock.advance(ms);
          return clock.sleep(ms, signal);
        },
      },
    });

    const result = await sink.put(Uint8Array.of(1), {
      path: 'parent/new.bin',
      type: 'application/octet-stream',
      ctx,
    });

    expect(result).toMatchObject({
      status: 'failed',
      error: 'deadline exceeded before start',
      dispatched: false,
    });
    expect(await readdir(root)).toEqual([]);
    expect(clock.pendingSleeps).toBe(0);
  });

  test('publishes the original subarray after a pending result and caller reuse', async () => {
    const writing = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    const sink = NodeArtifactSink({
      root,
      beforeWriteFile: () => {
        writing.resolve();
        return write.promise;
      },
    });
    const clock = new FakeClock();
    const ctx = makeCtx({ clock, deadline: 10 });
    const name = 'pending.bin';
    const target = join(root, name);
    const backing = Uint8Array.of(0, 1, 2, 3, 4);
    const original = Uint8Array.of(1, 2, 3);
    const put = sink.put(backing.subarray(1, 4), {
      path: name,
      type: 'application/octet-stream',
      ctx,
    });

    await writing.promise;
    clock.advance(10);
    const result = await put;
    try {
      expect(result).toMatchObject({ status: 'write_pending_after_deadline', path: name });
      expect(result).toHaveProperty('error', expect.stringContaining('deadline'));
      const files = await readdir(root);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^\.artifact-tmp-/);
      backing.fill(9);
    } finally {
      write.resolve();
    }

    await waitUntil(
      async () => {
        const files = await readdir(root);
        return files.length === 1 && files[0] === name;
      },
      { timeout: 20000, interval: 10, message: 'Expected the late artifact to finish publishing' }
    );
    expect(new Uint8Array(await readFile(target))).toEqual(original);
    expect(result.status).toBe('write_pending_after_deadline');
  });

  test('checkDestination: parent lstat->ENOENT->mkdir race re-lstats and rejects a raced-in symlink', async () => {
    const calls: string[] = [];
    let lstatCallCount = 0;
    const fakeFs = {
      async lstat(p: import('node:fs').PathLike) {
        lstatCallCount++;
        calls.push(`lstat:${String(p)}`);
        if (lstatCallCount === 1) {
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        // Second lstat (post-mkdir re-check) sees a symlink raced in by
        // another process/attacker between the first lstat and mkdir.
        return {
          isSymbolicLink: () => true,
          isDirectory: () => false,
          isFile: () => false,
        } as unknown as import('node:fs').Stats;
      },
      async mkdir() {
        calls.push('mkdir');
      },
    };

    const resolved = { full: join(root, 'evil', 'file.txt'), segments: ['evil', 'file.txt'] };
    const result = await checkDestination(
      root,
      resolved,
      false,
      fakeFs as unknown as Parameters<typeof checkDestination>[3]
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('symlinked parent');
    expect(calls).toEqual([`lstat:${join(root, 'evil')}`, 'mkdir', `lstat:${join(root, 'evil')}`]);
  });

  test('abort mid-write returns pending and the write still publishes', async () => {
    const writing = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    const sink = NodeArtifactSink({
      root,
      beforeWriteFile: () => {
        writing.resolve();
        return write.promise;
      },
    });
    const controller = new AbortController();
    const put = sink.put(Uint8Array.of(9), {
      path: 'abort-mid.bin',
      type: 'application/octet-stream',
      ctx: makeCtx({ signal: controller.signal }),
    });

    await writing.promise;
    controller.abort();
    const result = await put;
    write.resolve();
    expect(result).toMatchObject({ status: 'write_pending_after_deadline' });

    await waitUntil(async () => (await readdir(root)).join() === 'abort-mid.bin', { interval: 10 });
    expect(new Uint8Array(await readFile(join(root, 'abort-mid.bin')))).toEqual(Uint8Array.of(9));
  });
});
