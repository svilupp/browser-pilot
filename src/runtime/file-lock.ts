import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isRecord } from '../utils/json.ts';
import { now as clockNow } from './clock.ts';

type StaleOwner =
  | { token: string; pid: number }
  | { file: fs.FileHandle; stat: BigIntStats; content: string };

const UNKNOWN_OWNER_MAX_AGE_MS = 30_000;

function isProcessDead(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff)
    return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function parseOwner(content: string): Record<string, unknown> | undefined {
  try {
    const owner: unknown = JSON.parse(content);
    return isRecord(owner) ? owner : undefined;
  } catch {
    return undefined;
  }
}

/** Acquire an owner-checked file lock with bounded waiting. */
export async function acquireFileLock(
  path: string,
  timeoutMs = 5000
): Promise<() => Promise<void>> {
  return acquireUntil(
    path,
    clockNow() + timeoutMs,
    Math.max(timeoutMs * 2, UNKNOWN_OWNER_MAX_AGE_MS)
  );
}

/** Sweep one abandoned lock without waiting for a competing reclaimer. */
export function reclaimStaleFileLock(path: string): Promise<boolean> {
  return reclaimUntil(path, clockNow(), UNKNOWN_OWNER_MAX_AGE_MS);
}

async function readStaleOwner(
  path: string,
  unknownOwnerMaxAgeMs: number
): Promise<StaleOwner | undefined> {
  const content = await fs.readFile(path, 'utf8').catch(() => undefined);
  if (content === undefined) return undefined;

  const owner = parseOwner(content);
  const token = owner?.['token'];
  const legacyPid = /^\d+$/.test(content.trim()) ? Number(content) : undefined;
  const pid = owner?.['pid'] ?? legacyPid;
  if (typeof token === 'string') {
    return typeof pid === 'number' && isProcessDead(pid) ? { token, pid } : undefined;
  }

  // Pin a tokenless file so its device and inode identify the same entry until the recheck.
  const file = await fs.open(path, 'r').catch(() => undefined);
  if (!file) return undefined;
  const stat = await file.stat({ bigint: true }).catch(() => undefined);
  if (
    stat &&
    (await file.readFile('utf8').catch(() => undefined)) === content &&
    (typeof pid === 'number'
      ? isProcessDead(pid)
      : clockNow() - Number(stat.mtimeMs) > unknownOwnerMaxAgeMs)
  ) {
    return { file, stat, content };
  }
  await file.close();
  return undefined;
}

async function matchesStaleOwner(path: string, stale: StaleOwner): Promise<boolean> {
  const content = await fs.readFile(path, 'utf8').catch(() => undefined);
  if (content === undefined) return false;
  if ('token' in stale) {
    const owner = parseOwner(content);
    return owner?.['token'] === stale.token && owner['pid'] === stale.pid;
  }
  if (content !== stale.content) return false;
  const stat = await fs.stat(path, { bigint: true }).catch(() => undefined);
  return (
    stat?.dev === stale.stat.dev &&
    stat.ino === stale.stat.ino &&
    stat.mtimeNs === stale.stat.mtimeNs
  );
}

async function releaseOwnedLock(path: string, token: string): Promise<void> {
  const content = await fs.readFile(path, 'utf8').catch(() => undefined);
  if (content !== undefined && parseOwner(content)?.['token'] === token) {
    await fs.unlink(path).catch(() => {});
  }
}

async function reclaimUntil(
  path: string,
  deadline: number,
  unknownOwnerMaxAgeMs: number
): Promise<boolean> {
  const stale = await readStaleOwner(path, unknownOwnerMaxAgeMs);
  if (!stale) return false;
  try {
    const releaseReclaim = await acquireUntil(`${path}.reclaim`, deadline, unknownOwnerMaxAgeMs);
    try {
      // Hold the gate through unlink. Only a live owner with the matching token
      // could otherwise remove this entry, and publication needs a free name.
      if (!(await matchesStaleOwner(path, stale))) return false;
      return await fs.unlink(path).then(
        () => true,
        () => false
      );
    } finally {
      await releaseReclaim();
    }
  } finally {
    if ('file' in stale) await stale.file.close();
  }
}

async function acquireUntil(
  path: string,
  deadline: number,
  unknownOwnerMaxAgeMs: number
): Promise<() => Promise<void>> {
  const token = randomUUID();
  const ownerPath = `${path}.${token}.tmp`;
  const handle = await fs.open(ownerPath, 'wx');
  try {
    try {
      await handle.writeFile(
        `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), token })}\n`,
        'utf8'
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (;;) {
      try {
        // Publish the completed owner record only if the lock name is still free.
        await fs.link(ownerPath, path);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await reclaimUntil(path, deadline, unknownOwnerMaxAgeMs);
      if (clockNow() >= deadline) throw new Error(`Timed out acquiring file lock: ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await fs.unlink(ownerPath).catch(() => {});
  }
  let release: Promise<void> | undefined;
  return () => (release ??= releaseOwnedLock(path, token));
}
