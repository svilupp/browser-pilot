/**
 * Daemon spawning helper for the CLI.
 *
 * Spawns the daemon as a detached subprocess and waits for it to signal readiness
 * by writing daemon info to the session file.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopDaemonForRecovery } from '../daemon/control.ts';
import { isDaemonAlive } from '../daemon/lifecycle.ts';
import { endpointFingerprint } from '../daemon/registry.ts';
import { DAEMON_READY_TIMEOUT_MS } from '../daemon/types.ts';
import { isRecord } from '../utils/json.ts';
import { loadSession } from './session.ts';

/**
 * Spawn a daemon subprocess for a session.
 *
 * The daemon is spawned detached so it survives the parent process exiting.
 * Stdout/stderr are redirected to the daemon log.
 *
 * @returns The child process PID
 */
export function spawnDaemon(sessionId: string, idleTimeoutMs?: number): { pid: number } {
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

  return { pid: child.pid };
}

/**
 * Wait for the daemon to become ready by polling the session file
 * for the `daemon` field.
 *
 * @returns true if daemon is ready, false if timeout
 */
export async function waitForDaemonReady(
  sessionFilePath: string,
  expectedPid: number,
  timeoutMs: number = DAEMON_READY_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const pollInterval = 100;

  while (Date.now() < deadline) {
    try {
      process.kill(expectedPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    }
    try {
      const raw = fs.readFileSync(sessionFilePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) continue;
      const daemon = isRecord(parsed['daemon']) ? parsed['daemon'] : null;
      if (daemon?.['pid'] === expectedPid && typeof daemon['socketPath'] === 'string') {
        return true;
      }
    } catch {
      // File might not be ready yet
    }
    await new Promise((r) => setTimeout(r, pollInterval));
  }

  return false;
}

/** A child without published and verified control identity cannot be stopped safely. */
export async function stopSpawnedDaemonIfIdle(sessionId: string, pid: number): Promise<boolean> {
  if (!isDaemonAlive(pid)) return true;
  try {
    const session = await loadSession(sessionId);
    if (session.daemon?.pid === pid)
      await stopDaemonForRecovery({
        ...session.daemon,
        daemonId: session.transport?.mode === 'daemon' ? session.transport.daemonId : undefined,
        endpointFingerprint: endpointFingerprint(session.wsUrl),
      });
  } catch {
    // Retain the record when an owner is active, still starting or unresponsive.
  }
  return !isDaemonAlive(pid);
}
