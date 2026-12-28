#!/usr/bin/env bun
import type { Browser } from '../browser/browser.ts';
import { connect as connectBrowser } from '../browser/connect.ts';
import type { SessionData } from '../cli/session.ts';
import { resolveWsHeaders } from '../cli/ws-auth.ts';
import { decodeObject, jsonString, optionalJson, parseJson } from '../utils/json.ts';

/**
 * Daemon entry point — spawned as a detached subprocess by `bp connect`.
 *
 * Usage: bun ./src/daemon/index.ts <sessionId> [--idle-timeout <ms>]
 *
 * The daemon:
 * 1. Reads session data from ~/.browser-pilot/sessions/{sessionId}.json
 * 2. Connects to Chrome via the saved WebSocket URL
 * 3. Attaches to the saved target and enables CDP domains
 * 4. Starts a Unix socket server for CLI clients
 * 5. Updates the session file with daemon info (PID, socket path)
 * 6. Runs until idle timeout, Chrome disconnection, or SIGTERM
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBunTransportFactory } from '../adapters/bun/index.ts';
import { createCDPClient } from '../cdp/client.ts';
import { acquireFileLock } from '../runtime/file-lock.ts';
import { isRecord } from '../utils/json.ts';
import {
  checkSessionFileExists,
  clearDaemonFromSession,
  closeDaemonLog,
  createIdleTimer,
  daemonLog,
  initDaemonLog,
  installSignalHandlers,
  startHeartbeat,
} from './lifecycle.ts';
import type { OwnerJournalLocation } from './owner-journal.ts';
import {
  endpointFingerprint,
  readDaemonDescriptor,
  removeOwnedDaemonDescriptor,
} from './registry.ts';
import { startDaemonServer } from './server.ts';
import type { DaemonInfo } from './types.ts';

const SESSION_DIR = join(homedir(), '.browser-pilot', 'sessions');
const SOCKET_PATH_BYTES = 104; // macOS sockaddr_un capacity, including the null terminator.

function daemonSocketPath(sessionDir: string, instanceId: string): string {
  const name = `bp-${instanceId}.sock`;
  return (
    [sessionDir, tmpdir()]
      .map((directory) => resolve(directory, name))
      .find((path) => Buffer.byteLength(path) < SOCKET_PATH_BYTES) ?? join('/tmp', name)
  );
}

async function ownerJournalPaths(sessionId: string, wsUrl: string, daemonId?: string) {
  const { listSessions } = await import('../cli/session.ts');
  const sessionDir = join(SESSION_DIR, sessionId);
  const fingerprint = endpointFingerprint(wsUrl);
  const shared = /\/devtools\/browser\/[^/]+\/?$/.test(new URL(wsUrl).pathname);
  const dirs = new Map<string, OwnerJournalLocation['runtime']>([[sessionDir, undefined]]);
  const addRuntimeDir = (runtime: DaemonInfo) => {
    const { heartbeatPath } = runtime;
    if (heartbeatPath && dirname(dirname(heartbeatPath)) === SESSION_DIR)
      dirs.set(dirname(heartbeatPath), runtime);
  };
  const descriptor = shared && daemonId ? await readDaemonDescriptor(daemonId) : null;
  if (descriptor?.endpointFingerprint === fingerprint) addRuntimeDir(descriptor);
  for (const session of await listSessions()) {
    if (!shared && session.id !== sessionId) continue;
    if (endpointFingerprint(session.wsUrl) !== fingerprint) continue;
    const dir = join(SESSION_DIR, session.id);
    if (!dirs.get(dir)) dirs.set(dir, session.daemon);
    if (shared && session.daemon) addRuntimeDir(session.daemon);
  }
  const legacyOwnerJournals = [...dirs].flatMap(([dir, runtime]) => {
    const hash = createHash('sha256').update(dir).digest('hex').slice(0, 16);
    return [
      { path: join(dir, 'daemon.sock.owner-pending'), runtime },
      { path: resolve(tmpdir(), `bp-${hash}.sock.owner-pending`), runtime },
    ];
  });
  const journalDir = join(homedir(), '.browser-pilot', 'owner-journals');
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const ownerJournalPath = join(
    journalDir,
    shared ? `${fingerprint}.json` : `${fingerprint}-${sessionId}.json`
  );
  return { ownerJournalPath, legacyOwnerJournals };
}

function parseSessionRecord(raw: string): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(raw);
  return isRecord(parsed) ? parsed : null;
}

function writeSessionRecord(filePath: string, session: Record<string, unknown>): void {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(tempPath, 'wx');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(session, null, 2)}\n`, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Temp file may not have been created.
    }
    throw error;
  }
}

async function updateDaemonSessionRecord(
  filePath: string,
  expected: { incarnation?: unknown; wsUrl: string },
  update: (session: Record<string, unknown>) => void
): Promise<void> {
  const release = await acquireFileLock(`${filePath}.lock`);
  try {
    const session = parseSessionRecord(fs.readFileSync(filePath, 'utf-8'));
    if (
      !session ||
      session['incarnation'] !== expected.incarnation ||
      session['wsUrl'] !== expected.wsUrl
    ) {
      throw new Error('Session changed while daemon was starting');
    }
    update(session);
    writeSessionRecord(filePath, session);
  } finally {
    await release();
  }
}

function parseArgs(args: string[]): { sessionId: string; idleTimeoutMs?: number } {
  const id = args[0];
  if (!id) {
    console.error('Usage: daemon <sessionId> [--idle-timeout <ms>]');
    process.exit(1);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) {
    throw new Error('Invalid session ID');
  }

  // Daemons are persistent by default. An idle timeout is an explicit opt-in
  // (`--daemon-idle` from the CLI) so a healthy browser connection is not
  // torn down on a clock boundary and forced to prompt again.
  let idleTimeoutMs: number | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--idle-timeout' && args[i + 1]) {
      idleTimeoutMs = parseInt(args[i + 1]!, 10);
      i++;
    }
  }

  return { sessionId: id, idleTimeoutMs };
}

function redactWsUrl(wsUrl: string): string {
  try {
    const parsed = new URL(wsUrl);
    return `${parsed.protocol}//${parsed.host}/…`;
  } catch {
    return '<redacted>';
  }
}

function printHelp(): void {
  console.log('Usage: daemon <sessionId> [--idle-timeout <ms>]');
}

function printVersion(): void {
  if (process.env['npm_package_version']) {
    console.log(process.env['npm_package_version']);
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  for (const packagePath of [
    join(here, 'package.json'),
    join(here, '..', 'package.json'),
    join(here, '..', '..', 'package.json'),
  ]) {
    try {
      const parsed = decodeObject(parseJson(fs.readFileSync(packagePath, 'utf8')), {
        version: optionalJson(jsonString),
      });
      if (typeof parsed.version === 'string') {
        console.log(parsed.version);
        return;
      }
    } catch {
      // Try the next package location; source and bundled layouts differ.
    }
  }
  console.log('unknown');
}

function readSessionData(filePath: string): {
  wsUrl: string;
  incarnation?: unknown;
  targetId?: string;
  daemonId?: string;
  wsBearerTokenEnv?: string;
  cloudflareRequest?: SessionData['cloudflareRequest'];
  providerSessionId?: string;
} {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const session = parseSessionRecord(raw);
  if (!session || typeof session['wsUrl'] !== 'string') {
    throw new Error('Invalid session file: missing wsUrl');
  }
  const targetId = typeof session['targetId'] === 'string' ? session['targetId'] : undefined;
  const transport = isRecord(session['transport']) ? session['transport'] : undefined;
  const daemonId =
    transport && typeof transport['daemonId'] === 'string' ? transport['daemonId'] : undefined;
  return {
    wsUrl: session['wsUrl'],
    incarnation: session['incarnation'],
    cloudflareRequest: session['cloudflareRequest'] as SessionData['cloudflareRequest'],
    providerSessionId: session['providerSessionId'] as string | undefined,
    targetId,
    daemonId,
    wsBearerTokenEnv:
      typeof session['wsBearerTokenEnv'] === 'string' ? session['wsBearerTokenEnv'] : undefined,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }
  if (args.includes('--version')) {
    // Keep the standalone entry point side-effect free and useful in package
    // smoke tests without importing or touching a session.
    printVersion();
    return;
  }
  const { sessionId, idleTimeoutMs } = parseArgs(args);

  const sessionDir = join(SESSION_DIR, sessionId);
  const sessionFilePath = join(SESSION_DIR, `${sessionId}.json`);
  const instanceId = randomBytes(16).toString('base64url');
  const socketPath = daemonSocketPath(sessionDir, instanceId);

  // Initialize logging first so all subsequent ops are logged
  initDaemonLog(sessionDir);
  daemonLog('info', `Daemon starting for session ${sessionId} (PID: ${process.pid})`);

  // Verify session file exists (protect against orphan daemons)
  if (!fs.existsSync(sessionFilePath)) {
    daemonLog('error', `Session file not found: ${sessionFilePath}`);
    closeDaemonLog();
    process.exit(1);
  }

  // Read session data
  let sessionData: ReturnType<typeof readSessionData>;
  try {
    sessionData = readSessionData(sessionFilePath);
    daemonLog(
      'info',
      `Session loaded: wsUrl=${redactWsUrl(sessionData.wsUrl)}, targetId=${sessionData.targetId ?? 'none'}`
    );
  } catch (err) {
    daemonLog('error', `Failed to read session file: ${String(err)}`);
    closeDaemonLog();
    process.exit(1);
  }

  // Also schedule a delayed re-check in case of race conditions. A shared
  // browser daemon can outlive its first logical session, so its registry
  // descriptor is an alternate owner marker.
  const descriptorPath = sessionData.daemonId
    ? join(homedir(), '.browser-pilot', 'daemons', `${sessionData.daemonId}.json`)
    : undefined;
  const orphanTimer = checkSessionFileExists(sessionFilePath, 5000, descriptorPath);

  // Connect to Chrome via persistent WebSocket
  let ownedBrowser: Browser | undefined;
  const cdp = await (async () => {
    if (!sessionData.cloudflareRequest)
      return createCDPClient(sessionData.wsUrl, {
        transportFactory: createBunTransportFactory(),
        timeout: 30000,
        headers: resolveWsHeaders(sessionData.wsBearerTokenEnv),
      });
    let takeOwnership = false;
    await updateDaemonSessionRecord(sessionFilePath, sessionData, (session) => {
      if (!sessionData.providerSessionId && session['bootstrapState'] !== 'queued')
        throw new Error('SESSION_LOST: allocation outcome unknown; refusing to allocate again');
      const metadata = session['metadata'];
      takeOwnership = isRecord(metadata) && metadata['ownership'] === 'owned';
      session['bootstrapState'] = 'allocation_started';
    });
    const request = sessionData.cloudflareRequest;
    ownedBrowser = await connectBrowser({
      ...request,
      cloudflare: {
        ...request.cloudflare,
        ...(sessionData.providerSessionId
          ? {
              providerSessionId: sessionData.providerSessionId,
              takeOwnership,
            }
          : {}),
      },
    } as Parameters<typeof connectBrowser>[0]);
    const { wsUrl, sessionId, metadata } = ownedBrowser;
    await updateDaemonSessionRecord(sessionFilePath, sessionData, (session) => {
      session['wsUrl'] = wsUrl;
      session['providerSessionId'] = sessionId;
      session['metadata'] = {
        ...(isRecord(session['metadata']) ? session['metadata'] : {}),
        ...metadata,
      };
      session['bootstrapState'] = 'ready';
    });
    sessionData.wsUrl = wsUrl;
    sessionData.providerSessionId = sessionId;
    return ownedBrowser.cdpClient;
  })().catch(async (err) => {
    if (
      err instanceof Error &&
      'providerCleanup' in err &&
      isRecord(err.providerCleanup) &&
      typeof err.providerCleanup['sessionId'] === 'string'
    ) {
      const cleanup = err.providerCleanup;
      await updateDaemonSessionRecord(sessionFilePath, sessionData, (session) => {
        session['providerSessionId'] = cleanup['sessionId'];
        session['providerCleanup'] = cleanup;
        session['metadata'] = {
          ...(isRecord(session['metadata']) ? session['metadata'] : {}),
          ownership: 'owned',
        };
      }).catch((error: unknown) =>
        daemonLog('warn', `Failed to save provider cleanup: ${String(error)}`)
      );
    }
    daemonLog('error', `Failed to connect to Chrome: ${err}`);
    closeDaemonLog();
    process.exit(1);
  });

  daemonLog('info', 'CDP WebSocket connection established');

  // Attach to target if we have one
  let cdpSessionId: string | undefined;
  if (sessionData.targetId) {
    try {
      cdpSessionId = await cdp.attachToTarget(sessionData.targetId);
      daemonLog('info', `Attached to target ${sessionData.targetId} (sessionId: ${cdpSessionId})`);
    } catch (err) {
      daemonLog('warn', `Failed to attach to target ${sessionData.targetId}: ${String(err)}`);
    }
  }

  // Enable CDP domains so clients don't have to
  try {
    await Promise.all([
      cdp.send('Page.enable'),
      cdp.send('DOM.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Network.enable'),
    ]);
    daemonLog('info', 'CDP domains enabled (Page, DOM, Runtime, Network)');
  } catch (err) {
    daemonLog('warn', `Failed to enable some CDP domains: ${String(err)}`);
  }

  // Shutdown procedure (defined early so it can be referenced)
  let isShuttingDown = false;

  // Start the Unix socket server
  const fingerprint = endpointFingerprint(sessionData.wsUrl);
  const journal = await ownerJournalPaths(sessionId, sessionData.wsUrl, sessionData.daemonId);
  const idleTimer = idleTimeoutMs
    ? createIdleTimer(() => {
        if (daemonServer.commandLeaseActive) {
          idleTimer.reset();
          return;
        }
        void shutdown();
      }, idleTimeoutMs)
    : { reset() {}, stop() {} };

  const daemonServer = await startDaemonServer(
    socketPath,
    cdp,
    () => {
      idleTimer.reset();
    },
    (reason) => {
      void shutdown(reason);
    },
    {
      ...(sessionData.daemonId ? { daemonId: sessionData.daemonId } : {}),
      endpointFingerprint: fingerprint,
      requireLease: true,
      ...journal,
      resolveBinding: async (sessionId) => {
        const { loadSession } = await import('../cli/session.ts');
        const current = await loadSession(sessionId);
        if (current.daemon?.socketPath !== socketPath || current.daemon.pid !== process.pid)
          throw new Error('Owner session binding mismatch');
        return current.metadata?.bindingRevision ?? 0;
      },
      handback: async (sessionId, targetId, currentUrl, _epoch, expectedRevision) => {
        const { loadSession, listSessions, updateSessionTargetBinding, invalidateSessionRefs } =
          await import('../cli/session.ts');
        const current = await loadSession(sessionId);
        if (current.daemon?.socketPath !== socketPath || current.daemon.pid !== process.pid)
          throw new Error('Owner session binding mismatch');
        const updated = await updateSessionTargetBinding(sessionId, {
          targetId,
          currentUrl,
          invalidateRefs: true,
          expectedRevision,
          expectedSocketPath: socketPath,
          expectedDaemonPid: process.pid,
          expectedIncarnation: current.incarnation,
        });
        for (const alias of await listSessions()) {
          if (
            alias.id !== sessionId &&
            alias.daemon?.socketPath === socketPath &&
            alias.daemon.pid === process.pid
          ) {
            await invalidateSessionRefs(alias);
          }
        }
        return updated.metadata?.bindingRevision ?? 0;
      },
    }
  ).catch((err) => {
    daemonLog('error', `Failed to start Unix socket server: ${err}`);
    void cdp.close();
    closeDaemonLog();
    process.exit(1);
  });

  // Write daemon info to session file
  const heartbeatBase = join(sessionDir, `daemon-${instanceId}`);
  const heartbeatPath = `${heartbeatBase}.heartbeat`;
  const daemonInfo: DaemonInfo = {
    socketPath,
    pid: process.pid,
    cdpSessionId,
    startedAt: new Date().toISOString(),
    heartbeatPath,
  };

  // Start heartbeat
  const heartbeat = startHeartbeat(heartbeatBase);

  // Handle Chrome WebSocket disconnection
  cdp.on('Inspector.detached', () => {
    daemonLog('warn', 'Chrome inspector detached');
    void shutdown('connection_lost');
  });

  // Watch for CDP connection loss
  const connectionCheckInterval = setInterval(() => {
    if (!cdp.isConnected) {
      daemonLog('warn', 'CDP connection lost, shutting down');
      void shutdown('connection_lost');
    }
  }, 5000);

  async function shutdown(reason?: 'connection_lost' | 'recovery'): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;

    daemonLog('info', 'Daemon shutting down...');
    clearTimeout(orphanTimer);
    clearInterval(connectionCheckInterval);
    idleTimer.stop();
    heartbeat.stop();

    try {
      await daemonServer.close();
      daemonLog('info', 'Unix socket server closed');
    } catch (err) {
      daemonLog('error', `Error closing server: ${String(err)}`);
    }

    try {
      if (ownedBrowser) {
        if (reason && ownedBrowser.metadata?.['detectedEngine'] === 'chromium') {
          // Connection loss and owner replacement retain the authoritative
          // allocation ID so the next daemon can resume the same browser.
          await ownedBrowser.disconnect();
        } else {
          const cleanup = await ownedBrowser.close();
          if (cleanup?.status === 'cleanup_pending')
            daemonLog('warn', 'Provider cleanup pending; retain session record for bp close');
        }
      } else await cdp.close();
      daemonLog('info', 'CDP connection closed');
    } catch (err) {
      daemonLog('error', `Error closing CDP: ${String(err)}`);
    }

    // A delayed shutdown may find a replacement daemon in the session record.
    const clearedOwnSession = await clearDaemonFromSession(sessionFilePath, {
      pid: process.pid,
      socketPath,
    });
    if (clearedOwnSession) {
      daemonLog('info', 'Daemon info removed from session file');
    }

    if (sessionData.daemonId) {
      // Recovery may hold the registry lock while asking this daemon to stop.
      // Shutdown must not block on that lock; the recovery owner will replace
      // or remove the descriptor after this process exits.
      await removeOwnedDaemonDescriptor(sessionData.daemonId, process.pid, 50).catch(() => false);
    }

    try {
      fs.unlinkSync(heartbeatPath);
    } catch {
      // Sidecar may already be gone.
    }

    daemonLog('info', 'Daemon shutdown complete');
    closeDaemonLog();
    process.exit(0);
  }

  // Install signal handlers
  installSignalHandlers(() => shutdown());

  try {
    await updateDaemonSessionRecord(sessionFilePath, sessionData, (session) => {
      if (isShuttingDown) throw new Error('Daemon stopped before publishing its control socket');
      if (session['targetId'] !== sessionData.targetId) daemonInfo.cdpSessionId = undefined;
      session['schemaVersion'] = 1;
      session['daemon'] = { ...daemonInfo };
    });
    daemonLog(
      'info',
      `Unix socket server ready at ${socketPath}. Daemon info written to session file`
    );
  } catch (err) {
    if (isShuttingDown) return;
    daemonLog('error', `Failed to update session file with daemon info: ${String(err)}`);
    clearTimeout(orphanTimer);
    clearInterval(connectionCheckInterval);
    idleTimer.stop();
    heartbeat.stop();
    await fs.promises.unlink(heartbeatPath).catch(() => {});
    await daemonServer.close();
    await cdp.close();
    closeDaemonLog();
    process.exitCode = 1;
    return;
  }

  daemonLog(
    'info',
    `Daemon fully operational (idle timeout: ${idleTimeoutMs ? `${idleTimeoutMs}ms` : 'disabled'})`
  );
}

// Run
main().catch((error: unknown) => {
  daemonLog('error', `Daemon failed to start: ${String(error)}`);
  process.exit(1);
});
