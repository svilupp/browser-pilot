/**
 * Clean command - Remove stale sessions
 */

import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { daemonControlMatches, stopDaemonForRecovery } from '../../daemon/control.ts';
import { isDaemonAlive, stopDaemon } from '../../daemon/lifecycle.ts';
import {
  acquireDaemonLock,
  cleanStaleDaemonLocks,
  countSessionReferences,
  type DaemonDescriptor,
  endpointFingerprint,
  listDaemonDescriptors,
  readDaemonDescriptor,
  removeDaemonDescriptor,
} from '../../daemon/registry.ts';
import type { ProviderReleaseResult } from '../../providers/types.ts';
import { output } from '../output.ts';
import { releaseBrowserbaseSession } from '../provider-release.ts';
import {
  deleteSessionFull,
  listSessions,
  SessionCleanupDeferredError,
  type SessionData,
  withStoppedSessionTrace,
} from '../session.ts';

const SESSION_DIR = join(homedir(), '.browser-pilot', 'sessions');

const CLEAN_HELP = `
bp clean - Remove stale browser sessions

Usage:
  bp clean [options]

Local options:
  --max-age <hours>    Remove sessions older than N hours (default: 24)
  --max-size <size>    Remove oldest sessions until total size < limit (e.g. "100MB", "1GB")
  --dry-run            Show what would be removed without deleting
  --all                Remove all sessions regardless of age
  --force              Skip provider release and delete local records only
                       (warns that remote Browserbase sessions were not released)

Browserbase sessions are released before deletion using BROWSERBASE_API_KEY.
Pending or failed cleanup retains the session for retry and exits nonzero.
Use --force to remove local records without provider release (e.g. when
BROWSERBASE_API_KEY is unavailable and records are stuck).

Global options:
  --json               Output JSON
  --pretty             Output readable text (default)
  -h, --help           Show this help

Examples:
  bp clean                   # Remove sessions older than 24 hours
  bp clean --max-age 4       # Remove sessions older than 4 hours
  bp clean --max-size 100MB  # Remove oldest sessions until under 100MB
  bp clean --dry-run         # Preview what would be cleaned
  bp clean --all             # Remove all sessions
  bp clean --all --force     # Remove all local records without provider release
`.trimEnd();

interface CleanOptions {
  maxAge?: number; // hours
  maxSize?: number; // bytes
  dryRun?: boolean;
  all?: boolean;
  force?: boolean;
  help?: boolean;
}

/**
 * Parse a human-readable size string (e.g. "100MB", "1GB", "500KB") to bytes
 */
function parseSize(sizeStr: string): number {
  const match = sizeStr.match(/^(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)$/i);
  if (!match) {
    throw new Error(`Invalid size format: "${sizeStr}". Use e.g. "100MB", "1GB", "500KB".`);
  }
  const value = parseFloat(match[1]!);
  const unit = match[2]!.toUpperCase();
  const multipliers: Record<string, number> = {
    KB: 1024,
    MB: 1024 * 1024,
    GB: 1024 * 1024 * 1024,
    TB: 1024 * 1024 * 1024 * 1024,
  };
  return Math.floor(value * multipliers[unit]!);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

/**
 * Calculate total size of a session (JSON file + log directory)
 */
function getSessionSize(sessionId: string): number {
  let total = 0;

  // Session JSON file
  const jsonPath = join(SESSION_DIR, `${sessionId}.json`);
  try {
    total += fs.statSync(jsonPath).size;
  } catch {
    /* missing */
  }

  // Session directory (recursive)
  const dirPath = join(SESSION_DIR, sessionId);
  try {
    total += getDirSize(dirPath);
  } catch {
    /* missing */
  }

  return total;
}

/**
 * Recursively compute directory size
 */
function getDirSize(dirPath: string): number {
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirSize(fullPath);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(fullPath).size;
        } catch {
          /* skip */
        }
      }
    }
  } catch {
    /* skip */
  }
  return total;
}

function parseCleanArgs(args: string[]): CleanOptions {
  const options: CleanOptions = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--max-age') {
      const value = args[++i];
      options.maxAge = parseInt(value ?? '24', 10);
    } else if (arg === '--max-size') {
      const value = args[++i];
      if (!value) throw new Error('--max-size requires a value (e.g. "100MB")');
      options.maxSize = parseSize(value);
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--all') {
      options.all = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    }
  }

  return options;
}

async function deleteSessionWithDaemonStop(
  session: SessionData,
  force: boolean
): Promise<ProviderReleaseResult | undefined> {
  const daemonId = session.transport?.mode === 'daemon' ? session.transport.daemonId : undefined;
  let releasePending: ProviderReleaseResult | undefined;
  await deleteSessionFull(session.id, {
    expected: session,
    withRuntime: async (remove, checkSession) => {
      const releaseRegistry = daemonId ? await acquireDaemonLock(daemonId) : undefined;
      try {
        const current = await checkSession();
        if (
          !current ||
          current.wsUrl !== session.wsUrl ||
          (current.transport?.mode === 'daemon' ? current.transport.daemonId : undefined) !==
            daemonId
        ) {
          throw new SessionCleanupDeferredError(`Session "${session.id}" changed during cleanup`);
        }
        // The bootstrap directory can still contain the runtime used by another alias.
        if (daemonId && (await countSessionReferences(daemonId)) > 1) {
          await remove(true, current);
          return;
        }
        const providerRelease = force ? undefined : await releaseBrowserbaseSession(session);
        if (providerRelease?.status === 'cleanup_pending') {
          releasePending = providerRelease;
          return;
        }
        const descriptor = daemonId ? await readDaemonDescriptor(daemonId) : null;
        const runtime = descriptor ?? current.daemon;
        let preserveRuntime = false;
        if (runtime && isDaemonAlive(runtime.pid)) {
          const owner = {
            pid: runtime.pid,
            socketPath: runtime.socketPath,
            ...(daemonId ? { daemonId } : {}),
            endpointFingerprint: endpointFingerprint(session.wsUrl),
          };
          preserveRuntime = !(await daemonControlMatches(owner));
          if (!preserveRuntime) {
            if (force && session.provider === 'cloudflare') await stopDaemonForRecovery(owner);
            else if (!(await stopDaemon(runtime.pid).catch(() => false))) {
              throw new SessionCleanupDeferredError(
                `Daemon for session "${session.id}" did not stop; cleanup was retained`
              );
            }
          }
        }
        if (runtime && !preserveRuntime && !isDaemonAlive(runtime.pid)) {
          await cleanupDeadRuntimeFiles(runtime, daemonId);
        }
        if (daemonId) await removeDaemonDescriptor(daemonId, descriptor?.pid);
        await remove(preserveRuntime, current);
      } finally {
        await releaseRegistry?.();
      }
    },
  });
  return releasePending;
}

async function cleanSelectedSessions(
  sessions: SessionData[],
  force: boolean,
  deferred: ReadonlyMap<string, string>
): Promise<{
  cleaned: string[];
  retained: Array<{ sessionId: string; providerRelease?: ProviderReleaseResult; error?: string }>;
  warnings: string[];
}> {
  const cleaned: string[] = [];
  const retained: Array<{
    sessionId: string;
    providerRelease?: ProviderReleaseResult;
    error?: string;
  }> = Array.from(deferred, ([sessionId, error]) => ({ sessionId, error }));
  const warnings: string[] = [];
  for (const session of sessions) {
    if (deferred.has(session.id)) continue;
    try {
      const providerRelease = await deleteSessionWithDaemonStop(session, force);
      if (providerRelease) {
        retained.push({ sessionId: session.id, providerRelease });
      } else {
        cleaned.push(session.id);
        if (force && (session.provider === 'browserbase' || session.provider === 'cloudflare')) {
          warnings.push(
            `${session.provider === 'browserbase' ? 'Browserbase' : 'Cloudflare'} session was not released for ${session.id}; only the local record was removed (--force).`
          );
        }
      }
    } catch (error) {
      retained.push({
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (retained.length > 0) process.exitCode = 1;
  return { cleaned, retained, warnings };
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function cleanupDeadRuntimeFiles(
  runtime: { pid: number; socketPath: string; heartbeatPath?: string },
  ownerId?: string
): Promise<void> {
  // Current daemons use a random instance ID in both filenames. Older shared
  // paths can be rebound by another runtime, so they are not safe to unlink.
  const instance = /^bp-([A-Za-z0-9_-]{22})\.sock$/.exec(basename(runtime.socketPath))?.[1];
  if (instance) {
    const paths = [runtime.socketPath, runtime.heartbeatPath].filter(
      (filePath): filePath is string => filePath !== undefined
    );
    const sameRuntimeFile = (left: string, right: string) => {
      if (resolve(left) === resolve(right)) return true;
      try {
        const a = fs.statSync(left);
        const b = fs.statSync(right);
        return a.dev === b.dev && a.ino === b.ino;
      } catch {
        return false;
      }
    };
    const sharesPath = (socketPath: string, heartbeatPath?: string) =>
      paths.some(
        (filePath) =>
          sameRuntimeFile(filePath, socketPath) ||
          (heartbeatPath !== undefined && sameRuntimeFile(filePath, heartbeatPath))
      );
    const replacementDescriptors = await listDaemonDescriptors();
    const replacementSessions = await listSessions();
    const pathInUse =
      replacementDescriptors.some(
        (other) =>
          other.id !== ownerId &&
          isDaemonAlive(other.pid) &&
          sharesPath(other.socketPath, other.heartbeatPath)
      ) ||
      replacementSessions.some(
        (session) =>
          session.daemon &&
          session.daemon.pid !== runtime.pid &&
          isDaemonAlive(session.daemon.pid) &&
          sharesPath(session.daemon.socketPath, session.daemon.heartbeatPath)
      );
    if (!pathInUse) {
      // A hard kill skips shutdown hooks. Remove only files from this instance.
      await unlinkIfPresent(runtime.socketPath);
      if (basename(runtime.heartbeatPath ?? '') === `daemon-${instance}.heartbeat`) {
        await unlinkIfPresent(runtime.heartbeatPath!);
      }
    }
  }
}

async function cleanupRegisteredDaemon(descriptor: DaemonDescriptor): Promise<boolean> {
  if (isDaemonAlive(descriptor.pid)) {
    const identityMatches = await daemonControlMatches({
      socketPath: descriptor.socketPath,
      daemonId: descriptor.id,
      endpointFingerprint: descriptor.endpointFingerprint,
    });
    if (!identityMatches) {
      // The PID or socket belongs to a different runtime. Drop only the stale pointer.
      await removeDaemonDescriptor(descriptor.id, descriptor.pid);
      return true;
    }
    if (!(await stopDaemon(descriptor.pid).catch(() => false)) || isDaemonAlive(descriptor.pid)) {
      return false;
    }
  }
  await cleanupDeadRuntimeFiles(descriptor, descriptor.id);
  await removeDaemonDescriptor(descriptor.id, descriptor.pid);
  return true;
}

async function cleanupUnreferencedDaemon(
  selected: DaemonDescriptor,
  includeHealthy: boolean
): Promise<boolean> {
  const release = await acquireDaemonLock(selected.id);
  try {
    const current = await readDaemonDescriptor(selected.id);
    if (
      !current ||
      current.pid !== selected.pid ||
      current.socketPath !== selected.socketPath ||
      current.startedAt !== selected.startedAt ||
      current.connectionKey !== selected.connectionKey ||
      current.endpointFingerprint !== selected.endpointFingerprint ||
      current.heartbeatPath !== selected.heartbeatPath ||
      (!includeHealthy && isDaemonAlive(current.pid)) ||
      (await countSessionReferences(selected.id)) > 0
    ) {
      return false;
    }
    return await cleanupRegisteredDaemon(current);
  } finally {
    await release();
  }
}

async function cleanupRegisteredDaemons(
  includeHealthy: boolean,
  dryRun: boolean
): Promise<{ daemons: string[]; locks: string[]; deferred: Map<string, string> }> {
  const selected: string[] = [];
  const deferred = new Map<string, string>();
  // Sessions own their daemon runtime. Drain a live trace in the per-session
  // pass before shutting down its daemon, regardless of provider or socket path.
  const sessionDaemons = new Set(
    (await listSessions()).flatMap((session) =>
      session.transport?.mode === 'daemon' ? [session.transport.daemonId] : []
    )
  );
  for (const descriptor of await listDaemonDescriptors()) {
    if (sessionDaemons.has(descriptor.id)) continue;
    // A missing socket plus a live PID is not enough proof to signal the PID;
    // it may have been reused by an unrelated process. `--all` is the explicit
    // operator override. Automatic cleanup handles only dead owners.
    const stale = !isDaemonAlive(descriptor.pid);
    if (!includeHealthy && !stale) continue;
    if (dryRun) {
      selected.push(descriptor.id);
      continue;
    }
    const runtimeDir = resolve(dirname(descriptor.socketPath));
    const sessionsRoot = `${resolve(SESSION_DIR)}${sep}`;
    if (includeHealthy && runtimeDir.startsWith(sessionsRoot)) {
      const sessionId = runtimeDir.slice(sessionsRoot.length).split(sep)[0]!;
      try {
        const cleaned = await withStoppedSessionTrace(sessionId, () =>
          cleanupUnreferencedDaemon(descriptor, includeHealthy)
        );
        if (cleaned) selected.push(descriptor.id);
      } catch (error) {
        if (!(error instanceof SessionCleanupDeferredError)) throw error;
        deferred.set(sessionId, error.message);
      }
    } else if (await cleanupUnreferencedDaemon(descriptor, includeHealthy)) {
      selected.push(descriptor.id);
    }
  }
  const locks = dryRun ? [] : await cleanStaleDaemonLocks();
  return { daemons: selected, locks, deferred };
}

export async function cleanCommand(
  args: string[],
  globalOptions: { format?: 'json' | 'pretty'; help?: boolean }
): Promise<void> {
  const options = parseCleanArgs(args);

  if (options.help || globalOptions.help) {
    console.log(CLEAN_HELP);
    return;
  }

  const registryCleanup = await cleanupRegisteredDaemons(
    options.all === true,
    options.dryRun === true
  );
  const cleanedDaemons = registryCleanup.daemons;
  const cleanedLocks = registryCleanup.locks;
  const { deferred } = registryCleanup;
  if (deferred.size > 0) process.exitCode = 1;
  const registryDetails = {
    ...(cleanedDaemons.length > 0 ? { daemons: cleanedDaemons } : {}),
    ...(cleanedLocks.length > 0 ? { locks: cleanedLocks } : {}),
    ...(deferred.size > 0
      ? { retained: Array.from(deferred, ([sessionId, error]) => ({ sessionId, error })) }
      : {}),
  };

  // --max-size mode: remove oldest sessions until under limit
  if (options.maxSize !== undefined) {
    const sessions = await listSessions();
    // Sessions are sorted most-recent-first; compute sizes
    const sessionsWithSize = sessions.map((s) => ({
      ...s,
      size: getSessionSize(s.id),
    }));

    let totalSize = sessionsWithSize.reduce((sum, s) => sum + s.size, 0);
    // Remove from oldest (end of list) until under limit
    // Never remove all sessions — always keep at least 1
    const toRemove: typeof sessionsWithSize = [];
    for (let i = sessionsWithSize.length - 1; i > 0 && totalSize > options.maxSize; i--) {
      const session = sessionsWithSize[i]!;
      toRemove.push(session);
      totalSize -= session.size;
    }

    if (toRemove.length === 0) {
      const totalLabel = formatBytes(totalSize);
      if (totalSize > options.maxSize) {
        output(
          {
            message: `Cannot reduce below ${totalLabel} without removing the newest session`,
            cleaned: 0,
            kept: sessionsWithSize[0]?.id,
            withinLimit: false,
            ...registryDetails,
          },
          globalOptions.format
        );
        return;
      }
      output(
        {
          message: `Total size ${totalLabel} is already under limit`,
          cleaned: 0,
          ...registryDetails,
        },
        globalOptions.format
      );
      return;
    }

    if (options.dryRun) {
      output(
        {
          message: `Would clean ${toRemove.length} session(s)`,
          sessions: toRemove.map((s) => s.id),
          dryRun: true,
          ...registryDetails,
        },
        globalOptions.format
      );
      return;
    }

    const cleanup = await cleanSelectedSessions(toRemove, options.force === true, deferred);
    // The selection above projected successful deletions. Retained records
    // still count toward the size limit.
    totalSize += toRemove
      .filter((session) => !cleanup.cleaned.includes(session.id))
      .reduce((sum, session) => sum + session.size, 0);

    output(
      {
        message:
          `Cleaned ${cleanup.cleaned.length} session(s)` +
          (cleanup.retained.length > 0
            ? `; ${cleanup.retained.length} retained for retry`
            : totalSize > options.maxSize
              ? ', but the newest session still exceeds the size limit'
              : ''),
        cleaned: cleanup.cleaned.length,
        sessions: cleanup.cleaned,
        ...(totalSize > options.maxSize
          ? { kept: sessionsWithSize[0]?.id, withinLimit: false }
          : {}),
        ...registryDetails,
        ...(cleanup.retained.length > 0 ? { retained: cleanup.retained } : {}),
        ...(cleanup.warnings.length > 0 ? { warnings: cleanup.warnings } : {}),
      },
      globalOptions.format
    );
    return;
  }

  // Default --max-age mode
  const maxAgeMs = (options.maxAge ?? 24) * 60 * 60 * 1000; // Default 24 hours
  const now = Date.now();

  const sessions = await listSessions();
  const stale = sessions.filter((s) => {
    if (options.all) return true;
    const age = now - new Date(s.lastActivity).getTime();
    return age > maxAgeMs;
  });

  if (stale.length === 0) {
    output(
      {
        message:
          cleanedDaemons.length + cleanedLocks.length > 0
            ? 'Cleaned stale daemon registry state; no stale sessions found'
            : 'No stale sessions found',
        cleaned: 0,
        ...registryDetails,
      },
      globalOptions.format
    );
    return;
  }

  if (options.dryRun) {
    output(
      {
        message: `Would clean ${stale.length} session(s)`,
        sessions: stale.map((s) => s.id),
        dryRun: true,
        ...registryDetails,
      },
      globalOptions.format
    );
    return;
  }

  const cleanup = await cleanSelectedSessions(stale, options.force === true, deferred);

  output(
    {
      message:
        `Cleaned ${cleanup.cleaned.length} session(s)` +
        (cleanup.retained.length > 0 ? `; ${cleanup.retained.length} retained for retry` : ''),
      cleaned: cleanup.cleaned.length,
      sessions: cleanup.cleaned,
      ...registryDetails,
      ...(cleanup.retained.length > 0 ? { retained: cleanup.retained } : {}),
      ...(cleanup.warnings.length > 0 ? { warnings: cleanup.warnings } : {}),
    },
    globalOptions.format
  );
}
