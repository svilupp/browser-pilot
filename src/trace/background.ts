import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { now as clockNow } from '../runtime/clock.ts';
import { acquireFileLock } from '../runtime/file-lock.ts';
import { getSessionTracePath } from './store.ts';

export const DEFAULT_BACKGROUND_TRACE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_BACKGROUND_TRACE_MAX_BYTES = 100 * 1024 * 1024;

const LOCK_DIR = join(homedir(), '.browser-pilot', 'trace-locks');

export type BackgroundTraceStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface BackgroundTraceState {
  schemaVersion: 1;
  captureId: string;
  sessionId: string;
  sessionBinding?: { incarnation?: string; createdAt: string; endpointFingerprint: string };
  pid: number;
  status: BackgroundTraceStatus;
  startedAt: string;
  updatedAt: string;
  expiresAt: string;
  timeoutMs: number;
  maxBytes: number;
  tracePath: string;
  outputPath?: string;
  logPath: string;
  stopPath: string;
  stoppedAt?: string;
  stopReason?: 'signal' | 'timeout' | 'requested' | 'size_limit';
  events?: number;
  bytesWritten?: number;
  error?: string;
}

export function getBackgroundTracePaths(sessionId: string): {
  statePath: string;
  stopPath: string;
  logPath: string;
} {
  const sessionDir = dirname(getSessionTracePath(sessionId));
  return {
    statePath: join(sessionDir, 'trace-capture.json'),
    stopPath: join(sessionDir, 'trace-capture.stop'),
    logPath: join(sessionDir, 'trace-capture.log'),
  };
}

export function createCaptureId(): string {
  return randomUUID();
}

/** Serialize state and stop-marker changes for one session. */
export async function withBackgroundTraceState<T>(
  sessionId: string,
  update: (current: BackgroundTraceState | null) => T | Promise<T>
): Promise<T> {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const release = await acquireFileLock(join(LOCK_DIR, `${sessionId}.lock`));
  try {
    return await update(readBackgroundTraceState(sessionId, true));
  } finally {
    await release();
  }
}

/** Wait for a state change belonging to the selected capture, outside the trace lock. */
export async function waitForBackgroundTraceState(
  sessionId: string,
  captureId: string,
  accept: (state: BackgroundTraceState) => boolean
): Promise<BackgroundTraceState | null> {
  const deadline = clockNow() + 5000;
  for (;;) {
    const state = readBackgroundTraceState(sessionId);
    if (state?.captureId !== captureId) return null;
    if (accept(state) || clockNow() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function readBackgroundTraceState(
  sessionId: string,
  failOnReadError = false
): BackgroundTraceState | null {
  const { statePath } = getBackgroundTracePaths(sessionId);
  let content: string;
  try {
    content = fs.readFileSync(statePath, 'utf8');
  } catch (error) {
    if (failOnReadError && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
  try {
    const value: unknown = JSON.parse(content);
    if (!value || typeof value !== 'object') return null;
    const candidate = value as Partial<BackgroundTraceState>;
    if (
      candidate.schemaVersion !== 1 ||
      typeof candidate.captureId !== 'string' ||
      typeof candidate.sessionId !== 'string' ||
      typeof candidate.pid !== 'number' ||
      typeof candidate.status !== 'string'
    ) {
      return null;
    }
    if (candidate.sessionId !== sessionId) {
      // Case variants can resolve to the same trace directory and admission lock.
      if (candidate.sessionId.toLowerCase() !== sessionId.toLowerCase()) return null;
      const selected = fs.statSync(dirname(statePath), { bigint: true });
      const owner = fs.statSync(dirname(getSessionTracePath(candidate.sessionId)), {
        bigint: true,
      });
      if (selected.dev !== owner.dev || selected.ino !== owner.ino) return null;
    }
    return candidate as BackgroundTraceState;
  } catch {
    return null;
  }
}

/** Publish a complete snapshot while holding the session's trace lock. */
export function writeBackgroundTraceState(state: BackgroundTraceState): void {
  const { statePath } = getBackgroundTracePaths(state.sessionId);
  const tempPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  const updated = { ...state, updatedAt: new Date().toISOString() };
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, statePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Keep the original publication error.
    }
    throw error;
  }
}

/** Check capture ownership on the event path, reading JSON only when the snapshot changes. */
export function backgroundTraceOwnerCheck(state: BackgroundTraceState): () => boolean {
  const { statePath } = getBackgroundTracePaths(state.sessionId);
  let matchingSnapshot: fs.Stats | undefined;
  return () => {
    try {
      const snapshot = fs.statSync(statePath, { throwIfNoEntry: false });
      if (!snapshot) return false;
      if (
        matchingSnapshot?.ino === snapshot.ino &&
        matchingSnapshot.dev === snapshot.dev &&
        matchingSnapshot.ctimeMs === snapshot.ctimeMs
      ) {
        return true;
      }
      const current = readBackgroundTraceState(state.sessionId);
      if (
        current?.captureId !== state.captureId ||
        current.pid !== state.pid ||
        current.status === 'stopped' ||
        current.status === 'failed'
      ) {
        return false;
      }
      matchingSnapshot = snapshot;
      return true;
    } catch {
      return false;
    }
  };
}

/** Request a stop for the current capture while holding the session's trace lock. */
export function requestBackgroundTraceStop(state: BackgroundTraceState): void {
  if (!backgroundTraceStopRequested(state.stopPath, state.captureId)) {
    fs.writeFileSync(state.stopPath, `${state.captureId}\n`, 'utf8');
  }
  if (state.status !== 'stopping') writeBackgroundTraceState({ ...state, status: 'stopping' });
}

/** Remove a capture's stop marker, or discard an abandoned one during locked admission. */
export function clearBackgroundTraceStop(sessionId: string, captureId?: string): void {
  const { stopPath } = getBackgroundTracePaths(sessionId);
  if (captureId !== undefined && !backgroundTraceStopRequested(stopPath, captureId)) return;
  try {
    fs.unlinkSync(stopPath);
  } catch {
    // Missing stop markers are the normal case.
  }
}

export function backgroundTraceStopRequested(stopPath: string, captureId: string): boolean {
  try {
    return fs.readFileSync(stopPath, 'utf8').trim() === captureId;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isBackgroundTraceActive(state: BackgroundTraceState | null): boolean {
  return (
    !!state &&
    (state.status === 'starting' || state.status === 'running' || state.status === 'stopping') &&
    isProcessAlive(state.pid)
  );
}
