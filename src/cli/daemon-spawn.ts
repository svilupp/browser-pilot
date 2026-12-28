/**
 * Daemon spawning helper for the CLI.
 *
 * Spawns the daemon as a detached subprocess and waits for it to signal readiness
 * by writing daemon info to the session file.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopDaemonForRecovery } from '../daemon/control.ts';
import { isDaemonAlive } from '../daemon/lifecycle.ts';
import { endpointFingerprint } from '../daemon/registry.ts';
import { DAEMON_READY_TIMEOUT_MS } from '../daemon/types.ts';
import { acquireFileLock } from '../runtime/file-lock.ts';
import { isRecord } from '../utils/json.ts';
import { getSessionFilePath, loadSession } from './session.ts';

interface SpawnedDaemon {
  pid: number;
  child: ChildProcess;
}

/**
 * Spawn a daemon subprocess for a session.
 *
 * The daemon is spawned detached so it survives the parent process exiting.
 * Stdout/stderr are redirected to the daemon log.
 *
 * @returns The child process and its PID
 */
export function spawnDaemon(sessionId: string, idleTimeoutMs?: number): SpawnedDaemon {
  // Resolve the packaged daemon next to cli.mjs first. In source/dev mode the
  // TypeScript entry remains the fallback. The previous implementation always
  // looked for `daemon/index.ts`, which does not exist in npm/global installs.
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const packagedDaemon = resolve(join(thisDir, 'daemon.mjs'));
  const sourceDaemon = resolve(join(thisDir, '..', 'daemon', 'index.ts'));
  const daemonScript = fs.existsSync(packagedDaemon) ? packagedDaemon : sourceDaemon;

  if (!fs.existsSync(daemonScript)) {
    throw new Error(`Daemon entry point not found: ${daemonScript}`);
  }

  const args = [daemonScript, sessionId];
  if (idleTimeoutMs) {
    args.push('--idle-timeout', String(idleTimeoutMs));
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
  });

  // Unref so the parent can exit without waiting for the daemon
  child.unref();

  if (!child.pid) {
    throw new Error('Failed to spawn daemon process');
  }

  return { pid: child.pid, child };
}

/**
 * Wait for the daemon to become ready by polling the session file
 * for the `daemon` field.
 *
 * @throws when the daemon exits or does not become ready in time
 */
export async function waitForDaemonReady(
  sessionId: string,
  spawned: SpawnedDaemon,
  timeoutMs: number = DAEMON_READY_TIMEOUT_MS
): Promise<void> {
  const sessionFilePath = getSessionFilePath(sessionId);
  const deadline = Date.now() + timeoutMs;
  const pollInterval = 100;

  while (Date.now() < deadline) {
    const exit = spawned.child.exitCode ?? spawned.child.signalCode;
    if (exit !== null) {
      const reason = daemonStartFailure(sessionId, spawned.pid);
      throw new Error(`Daemon exited during startup (${exit})${reason ? `: ${reason}` : ''}`);
    }
    try {
      const raw = fs.readFileSync(sessionFilePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) continue;
      const daemon = isRecord(parsed['daemon']) ? parsed['daemon'] : null;
      if (daemon?.['pid'] === spawned.pid && typeof daemon['socketPath'] === 'string') {
        return;
      }
    } catch {
      // File might not be ready yet
    }
    await new Promise((r) => setTimeout(r, pollInterval));
  }

  await stopSpawnedDaemonIfIdle(sessionId, spawned, true);
  throw new Error(`Daemon did not become ready within ${timeoutMs}ms (pid ${spawned.pid})`);
}

/** The last error that this daemon process logged. */
function daemonStartFailure(sessionId: string, pid: number): string | undefined {
  try {
    const logPath = join(dirname(getSessionFilePath(sessionId)), sessionId, 'daemon.log');
    const log = fs.readFileSync(logPath, 'utf8');
    const own = log.slice(log.lastIndexOf(`(PID: ${pid})`));
    return own
      .split('\n')
      .findLast((line) => line.includes(' [ERROR] '))
      ?.split(' [ERROR] ')[1];
  } catch {
    return undefined;
  }
}

/** Stop a failed startup before publishing, or ask a published daemon to shut down while idle. */
export async function stopSpawnedDaemonIfIdle(
  sessionId: string,
  { pid, child }: SpawnedDaemon,
  stopUnpublished = false
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  try {
    const filePath = getSessionFilePath(sessionId);
    const unlock = await acquireFileLock(`${filePath}.lock`);
    let session: Awaited<ReturnType<typeof loadSession>> | undefined;
    try {
      session = fs.existsSync(filePath) ? await loadSession(sessionId) : undefined;
      if (stopUnpublished && session?.daemon?.pid !== pid) {
        // The child must take this lock to publish its control socket.
        if (child.kill('SIGKILL')) {
          child.ref();
          await once(child, 'exit');
        }
        return !isDaemonAlive(pid);
      }
    } finally {
      await unlock();
    }
    if (session?.daemon?.pid === pid)
      await stopDaemonForRecovery({
        ...session.daemon,
        daemonId: session.transport?.mode === 'daemon' ? session.transport.daemonId : undefined,
        endpointFingerprint: endpointFingerprint(session.wsUrl),
      });
  } catch {
    // Retain the record when a published owner is active or unresponsive.
  }
  return !isDaemonAlive(pid);
}
