import { expect, spyOn, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { mkdtemp, readdir, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireFileLock } from '../../src/runtime/file-lock.ts';

test('recovers a truncated legacy lock and cleans up a timed-out contender', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bp-file-lock-'));
  const lock = join(dir, 'capture.lock');
  try {
    await writeFile(lock, '{', 'utf8');
    await utimes(lock, 0, 0);
    const release = await acquireFileLock(lock);
    const owner = await readFile(lock, 'utf8');
    await rejects(acquireFileLock(lock, 0), /Timed out acquiring file lock/);
    expect(await readFile(lock, 'utf8')).toBe(owner);
    expect(await readdir(dir)).toEqual(['capture.lock']);
    await release();
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an old release preserves a replacement lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bp-file-lock-'));
  const lock = join(dir, 'capture.lock');
  try {
    const releaseOld = await acquireFileLock(lock);
    const oldOwner = await readFile(lock, 'utf8');
    await unlink(lock);
    const releaseCurrent = await acquireFileLock(lock);
    const currentOwner = await readFile(lock, 'utf8');
    expect(currentOwner).not.toBe(oldOwner);
    await releaseOld();
    expect(await readFile(lock, 'utf8')).toBe(currentOwner);
    await releaseCurrent();
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const nested of [false, true]) {
  test(`stale reclamation preserves a replacement ${nested ? 'reclaim lock' : 'lock'}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bp-file-lock-'));
    const lock = join(dir, 'capture.lock');
    const target = nested ? `${lock}.reclaim` : lock;
    const deadOwner = JSON.stringify({ pid: 99_999_999, token: 'dead' });
    const staleRead = Promise.withResolvers<void>();
    const resumeStale = Promise.withResolvers<void>();
    const interveningRead = Promise.withResolvers<void>();
    const resumeIntervening = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<void>();
    const read = fs.readFile;
    const link = fs.link;
    let pauseStale = true;
    let interveningOwner: string | undefined;
    let replacementHeld = false;
    const readSpy = spyOn(fs, 'readFile').mockImplementation((async (
      ...args: Parameters<typeof read>
    ) => {
      const content = await read(...args);
      if (args[0] === target && pauseStale && content === deadOwner) {
        pauseStale = false;
        staleRead.resolve();
        await resumeStale.promise;
      } else if (args[0] === target && content === interveningOwner) {
        interveningOwner = undefined;
        interveningRead.resolve();
        await resumeIntervening.promise;
      }
      return content;
    }) as typeof read);
    const linkSpy = spyOn(fs, 'link').mockImplementation((from, to) => {
      if (replacementHeld && to === target) retried.resolve();
      return link(from, to);
    });

    let contender: ReturnType<typeof acquireFileLock> | undefined;
    let middle: ReturnType<typeof Bun.spawn> | undefined;
    let releaseReplacement: Awaited<ReturnType<typeof acquireFileLock>> | undefined;
    try {
      await writeFile(lock, deadOwner);
      if (nested) await writeFile(target, deadOwner);
      contender = acquireFileLock(lock);
      await staleRead.promise;

      const ownerModule = new URL('../../src/runtime/file-lock.ts', import.meta.url).href;
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          '--eval',
          `import { acquireFileLock } from ${JSON.stringify(ownerModule)};
          const release = await acquireFileLock(${JSON.stringify(target)});
          process.stdout.write('ready');
          await Bun.stdin.text();
          await release();`,
        ],
        { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' }
      );
      middle = child;
      const output = child.stdout.getReader();
      const ready = await output.read();
      output.releaseLock();
      expect(ready.done).toBe(false);
      interveningOwner = await read(target, 'utf8');
      resumeStale.resolve();
      await interveningRead.promise;

      await child.stdin.end();
      expect(await child.exited).toBe(0);
      releaseReplacement = await acquireFileLock(target);
      const replacement = await read(target, 'utf8');
      replacementHeld = true;
      resumeIntervening.resolve();
      await retried.promise;

      expect(await read(target, 'utf8').catch(() => undefined)).toBe(replacement);
      await releaseReplacement();
      await (await contender)();
      expect(await readdir(dir)).toEqual([]);
    } finally {
      resumeStale.resolve();
      resumeIntervening.resolve();
      if (middle?.exitCode === null) {
        middle.kill();
        await middle.exited;
      }
      await releaseReplacement?.();
      await contender?.then(
        (release) => release(),
        () => {}
      );
      readSpy.mockRestore();
      linkSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
