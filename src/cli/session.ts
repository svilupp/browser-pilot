import { isRecord, parseJson } from '../utils/json.ts';
/**
 * Session persistence for CLI
 * Stores session data in ~/.browser-pilot/sessions/
 */

import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  allocateSnapshotRefs,
  decodeSnapshotRefState,
  emptySnapshotRefState,
  encodeSnapshotRefState,
  invalidateSnapshotRefState,
  SnapshotRefConflict,
  type SnapshotRefState,
  type SnapshotRefStore,
} from '../browser/refs.ts';
import { isDaemonAlive } from '../daemon/lifecycle.ts';
import { listDaemonDescriptors } from '../daemon/registry.ts';
import type { DaemonInfo } from '../daemon/types.ts';
import type { ChromeChannel, ResolvedBrowserSource } from '../providers/local-discovery.ts';
import { acquireFileLock } from '../runtime/file-lock.ts';
import type { SetCookieOptions } from '../storage/types.ts';
import {
  isBackgroundTraceActive,
  requestBackgroundTraceStop,
  waitForBackgroundTraceState,
  withBackgroundTraceState,
} from '../trace/background.ts';

export type ProviderType = import('../providers/types.ts').ProviderId;

export interface SessionData {
  /** Logical session schema; legacy records without this field are migrated on save. */
  schemaVersion?: 1;
  /** Session identifier */
  id: string;
  /** Distinguishes a recreated named session from any outstanding attachment. */
  incarnation?: string;
  snapshotRefs?: SnapshotRefState;
  /** Provider type */
  provider: ProviderType;
  /** WebSocket URL for reconnection */
  wsUrl: string;
  /** Environment variable containing a WebSocket bearer token; never the token itself. */
  wsBearerTokenEnv?: string;
  /** Credential-free request; allocation is performed inside the daemon owner. */
  cloudflareRequest?: {
    provider: 'cloudflare' | 'cloudflare:chromium' | 'cloudflare:kitesurf';
    cloudflare?: import('../providers/types.ts').CloudflareChromiumOptions;
  };
  bootstrapState?: 'queued' | 'allocation_started' | 'ready';
  /** Launch endpoints cannot recover a lost connection without losing browser state. */
  connectionBound?: boolean;
  /** Provider-specific session ID (for resumption) */
  providerSessionId?: string;
  /** CDP target ID of the page we're controlling */
  targetId?: string;
  /** Export log path for local duplication (optional) */
  exportLog?: string;
  /** Creation timestamp */
  createdAt: string;
  /** Last activity timestamp */
  lastActivity: string;
  /** Current page URL */
  currentUrl: string;
  /** Additional metadata */
  metadata?: SessionMetadata;
  /** Daemon connection info (present when daemon is running) */
  daemon?: DaemonInfo & { lastHeartbeat?: string };
  /** Explicit transport policy used for this session. */
  transport?:
    | { mode: 'daemon'; daemonId?: string }
    | { mode: 'direct'; reason: 'flag' | 'environment' | 'legacy' | 'recovery' };
}

export interface LogStats {
  entries: number;
  size: number;
  first?: string;
  last?: string;
}

export interface RecordSettings {
  /** Screenshot format. Default: 'webp' */
  format?: 'png' | 'jpeg' | 'webp';
  /** Image quality 0-100 (webp/jpeg only). Default: 40 */
  quality?: number;
  /** Inject visual highlights before capture. Default: true */
  highlights?: boolean;
}

export interface EnvSettings {
  permissions?: string[];
  geolocation?: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  };
  visibility?: 'hidden' | 'visible';
  network?: {
    offline: boolean;
    latency?: number;
    /** Bytes/sec; -1 disables the throughput cap (online/unthrottled). */
    downloadThroughput?: number;
    /** Bytes/sec; -1 disables the throughput cap (online/unthrottled). */
    uploadThroughput?: number;
  };
  /**
   * Persisted Cloudflare-Access-style auth state, reapplied on every
   * attach/reattach via `applySessionEnvironment()`. See
   * docs/guides/auth-cookies.md for the full lifecycle.
   *
   * `extraHeaders.fromEnv` stores environment variable *names*, never
   * resolved secret values — session files are plaintext on disk.
   */
  auth?: {
    extraHeaders?: {
      /** header name -> env var name, resolved at apply time via getEnv() */
      fromEnv?: Record<string, string>;
      /** header name -> literal value (use sparingly; prefer fromEnv for secrets) */
      values?: Record<string, string>;
    };
    /** value and valueFromEnv are mutually exclusive per entry */
    cookies?: (Omit<SetCookieOptions, 'value'> & { value?: string; valueFromEnv?: string })[];
  };
}

export interface SessionMetadata {
  bindingRevision?: number;
  logStats?: LogStats;
  connectionSource?: ResolvedBrowserSource;
  resolvedChannel?: ChromeChannel | 'custom';
  resolvedUserDataDir?: string;
  /** Session-level recording settings (set via `bp connect --record`) */
  record?: RecordSettings;
  env?: EnvSettings;
  /**
   * Provenance of a `bp connect --auth` cookie-snapshot restore performed at
   * connect time. Counts and a file path only — never cookie values, and
   * deliberately separate from `env.auth` (which `applySessionEnvironment()`
   * re-injects on every attach; a one-time restore must not be replayed).
   */
  cookieAuth?: {
    /** Resolved snapshot file path, `$HOME` shortened to `~`. */
    source: string;
    /** ISO timestamp of the restore. */
    restoredAt: string;
    cookieCount: number;
  };
  [key: string]: unknown;
}

export const SESSION_DIR = join(homedir(), '.browser-pilot', 'sessions');

/** Provider metadata can contain bearer links. Keep them out of CLI records and output. */
export function withoutViewerUrls(
  metadata: SessionMetadata | undefined
): SessionMetadata | undefined {
  if (!metadata) return undefined;
  const { liveUrl: _liveUrl, debugUrl: _debugUrl, ...rest } = metadata;
  return rest;
}

export function validateSessionId(id: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) {
    throw new Error(
      'Invalid session ID. Use 1-128 letters, numbers, dots, underscores, or hyphens.'
    );
  }
}

/**
 * Get the file path for a session
 */
export function getSessionFilePath(id: string): string {
  validateSessionId(id);
  return join(SESSION_DIR, `${id}.json`);
}

/**
 * Ensure the session directory exists
 */
async function ensureSessionDir(): Promise<void> {
  const fs = await import('node:fs/promises');
  await fs.mkdir(SESSION_DIR, { recursive: true });
}

function serializeSession(session: SessionData): string {
  const metadata = withoutViewerUrls(session.metadata);
  const snapshotRefs = encodeSnapshotRefState(session.snapshotRefs);
  return `${JSON.stringify({ ...session, schemaVersion: 1, metadata, snapshotRefs }, null, 2)}\n`;
}

/**
 * Save a session to disk
 */
async function saveSessionUnlocked(session: SessionData): Promise<void> {
  await ensureSessionDir();
  const fs = await import('node:fs/promises');
  const filePath = getSessionFilePath(session.id);
  // A daemon heartbeat and a CLI update can happen concurrently. Writing to a
  // sibling temp file and renaming it keeps readers from observing truncated
  // JSON (a recurring source of corrupt session files).
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(tempPath, 'wx');
    try {
      await handle.writeFile(serializeSession(session), 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export async function saveSession(
  session: SessionData,
  expected?: SessionData
): Promise<SessionData> {
  const filePath = getSessionFilePath(session.id);
  await ensureSessionDir();
  const release = await acquireFileLock(`${filePath}.lock`);
  try {
    const current = (await sessionExists(session.id)) ? await loadSession(session.id) : undefined;
    if (expected && (!current || !sameSessionBinding(expected, current)))
      throw new SnapshotRefConflict();
    if (!current) {
      await saveSessionUnlocked(session);
      return session;
    }
    if (session.incarnation !== current.incarnation) throw new SnapshotRefConflict();
    const changed = current.targetId !== session.targetId || current.wsUrl !== session.wsUrl;
    const updated = {
      ...session,
      snapshotRefs: changed ? invalidatedRefs(current.snapshotRefs) : current.snapshotRefs,
      metadata: {
        ...current.metadata,
        ...session.metadata,
        bindingRevision: (current.metadata?.bindingRevision ?? 0) + Number(changed),
      },
    };
    await saveSessionUnlocked(updated);
    return updated;
  } finally {
    await release();
  }
}

/** Persist a new session without overwriting an existing logical session. */
export async function createSession(session: SessionData): Promise<SessionData> {
  await ensureSessionDir();
  const fs = await import('node:fs/promises');
  const filePath = getSessionFilePath(session.id);
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const normalized: SessionData = {
    ...session,
    metadata: withoutViewerUrls(session.metadata),
    schemaVersion: 1,
    incarnation: randomUUID(),
    snapshotRefs: emptySnapshotRefState(),
  };
  try {
    const handle = await fs.open(tempPath, 'wx');
    try {
      await handle.writeFile(serializeSession(normalized), 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.link(tempPath, filePath);
    return normalized;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Session already exists: ${session.id}. Use --resume or close it first.`);
    }
    throw error;
  } finally {
    await fs.unlink(tempPath).catch(() => {});
  }
}

/**
 * Load a session from disk
 */
export async function loadSession(id: string): Promise<SessionData> {
  const session = await readSavedSession(id);
  if (!session) throw new Error(`Session not found: ${id}`);
  return session;
}

async function readSavedSession(id: string): Promise<SessionData | null> {
  const fs = await import('node:fs/promises');
  const filePath = getSessionFilePath(id);

  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return parseSessionData(content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function sessionExists(id: string): Promise<boolean> {
  const fs = await import('node:fs/promises');
  try {
    await fs.access(getSessionFilePath(id));
    return true;
  } catch {
    return false;
  }
}

function sameSessionBinding(expected: SessionData, current: SessionData): boolean {
  return (
    expected.id === current.id &&
    expected.incarnation === current.incarnation &&
    expected.wsUrl === current.wsUrl &&
    expected.targetId === current.targetId &&
    (expected.metadata?.bindingRevision ?? 0) === (current.metadata?.bindingRevision ?? 0) &&
    expected.transport?.mode === current.transport?.mode &&
    (expected.transport?.mode !== 'daemon' ||
      (current.transport?.mode === 'daemon' &&
        expected.transport.daemonId === current.transport.daemonId)) &&
    expected.daemon?.pid === current.daemon?.pid &&
    expected.daemon?.startedAt === current.daemon?.startedAt &&
    expected.daemon?.socketPath === current.daemon?.socketPath &&
    expected.daemon?.cdpSessionId === current.daemon?.cdpSessionId
  );
}

function invalidatedRefs(state: SnapshotRefState | undefined): SnapshotRefState | undefined {
  return state && invalidateSnapshotRefState(state);
}

function hasLegacyRefCache(session: SessionData): boolean {
  return Object.hasOwn(session.metadata ?? {}, 'refCache');
}

export function sessionRefStore(attachment: SessionData): SnapshotRefStore {
  return {
    async publish(capture, captureIsCurrent) {
      const release = await acquireFileLock(`${getSessionFilePath(attachment.id)}.lock`);
      try {
        const current = await loadSession(attachment.id);
        if (!sameSessionBinding(attachment, current)) throw new SnapshotRefConflict();
        const previous = current.snapshotRefs;
        if (!current.incarnation || !previous || hasLegacyRefCache(current)) {
          throw new Error(
            'Saved session uses an incompatible ref allocator. Start a fresh session.'
          );
        }
        if (previous.revision !== capture.expectedRevision || !captureIsCurrent())
          throw new SnapshotRefConflict();
        const publication = allocateSnapshotRefs(previous, capture);
        await saveSessionUnlocked({
          ...current,
          snapshotRefs: publication.state,
          currentUrl: capture.url,
          lastActivity: new Date().toISOString(),
        });
        return publication;
      } finally {
        await release();
      }
    },
    async contains(document, ref, binding) {
      const current = await loadSession(attachment.id);
      const value = current.snapshotRefs?.entries[ref];
      return (
        sameSessionBinding(attachment, current) &&
        !hasLegacyRefCache(current) &&
        current.snapshotRefs?.document === document &&
        value?.backendNodeId === binding.backendNodeId &&
        value.role === binding.role &&
        value.name === binding.name
      );
    },
  };
}

/**
 * Update session's last activity and current URL
 */
export async function updateSession(
  id: string,
  updates: Partial<
    Pick<SessionData, 'currentUrl' | 'lastActivity' | 'metadata' | 'targetId' | 'transport'>
  >,
  expectedBinding?: SessionData
): Promise<SessionData> {
  const release = await acquireFileLock(`${getSessionFilePath(id)}.lock`);
  try {
    const session = await loadSession(id);
    if (expectedBinding && !sameSessionBinding(expectedBinding, session)) return session;
    const mergedMetadata =
      updates.metadata !== undefined
        ? { ...session.metadata, ...updates.metadata }
        : session.metadata;
    const bindingChanged =
      Object.hasOwn(updates, 'targetId') && updates.targetId !== session.targetId;
    const updated = {
      ...session,
      ...updates,
      snapshotRefs: bindingChanged ? invalidatedRefs(session.snapshotRefs) : session.snapshotRefs,
      metadata: bindingChanged
        ? {
            ...mergedMetadata,
            bindingRevision: (session.metadata?.bindingRevision ?? 0) + 1,
          }
        : mergedMetadata,
      lastActivity: new Date().toISOString(),
    };
    await saveSessionUnlocked(updated);
    return updated;
  } finally {
    await release();
  }
}

/** Pin the attached page and discard any incompatible cache under the same lock. */
export async function pinSessionAttachment(
  expected: SessionData,
  targetId: string,
  currentUrl: string,
  cdpSessionId?: string
): Promise<SessionData> {
  if (
    expected.targetId === targetId &&
    (cdpSessionId === undefined || expected.daemon?.cdpSessionId === cdpSessionId) &&
    !hasLegacyRefCache(expected)
  ) {
    return expected;
  }
  const release = await acquireFileLock(`${getSessionFilePath(expected.id)}.lock`);
  try {
    const session = await loadSession(expected.id);
    if (!sameSessionBinding(expected, session)) throw new SnapshotRefConflict();
    const bindingChanged =
      session.targetId !== targetId ||
      (cdpSessionId !== undefined && session.daemon?.cdpSessionId !== cdpSessionId);
    const legacy = hasLegacyRefCache(session);
    const updated: SessionData = {
      ...session,
      targetId,
      currentUrl,
      ...(cdpSessionId && session.daemon ? { daemon: { ...session.daemon, cdpSessionId } } : {}),
      snapshotRefs: legacy
        ? undefined
        : session.targetId !== targetId
          ? invalidatedRefs(session.snapshotRefs)
          : session.snapshotRefs,
      metadata: {
        ...session.metadata,
        refCache: undefined,
        bindingRevision: (session.metadata?.bindingRevision ?? 0) + Number(bindingChanged),
      },
    };
    await saveSessionUnlocked(updated);
    return updated;
  } finally {
    await release();
  }
}

/** Invalidate an alias still owned by this daemon without resetting its allocator. */
export async function invalidateSessionRefs(alias: SessionData): Promise<void> {
  const release = await acquireFileLock(`${getSessionFilePath(alias.id)}.lock`);
  try {
    if (!(await sessionExists(alias.id))) return;
    const current = await loadSession(alias.id);
    if (
      current.incarnation !== alias.incarnation ||
      current.daemon?.socketPath !== alias.daemon?.socketPath ||
      current.daemon?.pid !== alias.daemon?.pid
    ) {
      return;
    }
    await saveSessionUnlocked({
      ...current,
      snapshotRefs: hasLegacyRefCache(current) ? undefined : invalidatedRefs(current.snapshotRefs),
      metadata: { ...current.metadata, refCache: undefined },
    });
  } finally {
    await release();
  }
}

/** Atomically move a logical session and its daemon transport to one exact page target. */
export async function updateSessionTargetBinding(
  id: string,
  binding: {
    targetId: string;
    currentUrl: string;
    cdpSessionId?: string;
    invalidateRefs?: boolean;
    expectedRevision?: number;
    expectedSocketPath?: string;
    expectedIncarnation?: string;
    expectedDaemonPid?: number;
  }
): Promise<SessionData> {
  const release = await acquireFileLock(`${getSessionFilePath(id)}.lock`);
  try {
    const session = await loadSession(id);
    if (
      binding.expectedSocketPath !== undefined &&
      (session.daemon?.socketPath !== binding.expectedSocketPath ||
        (binding.expectedDaemonPid !== undefined &&
          session.daemon.pid !== binding.expectedDaemonPid))
    )
      throw new Error('Owner session binding changed before handback');
    if (
      binding.expectedIncarnation !== undefined &&
      session.incarnation !== binding.expectedIncarnation
    )
      throw new SnapshotRefConflict();
    if (
      binding.expectedRevision !== undefined &&
      (session.metadata?.bindingRevision ?? 0) !== binding.expectedRevision
    )
      throw new Error('Owner session revision changed before handback');
    const daemon = session.daemon
      ? {
          ...session.daemon,
          ...(binding.invalidateRefs && session.targetId !== binding.targetId
            ? { cdpSessionId: undefined }
            : {}),
          ...(binding.cdpSessionId ? { cdpSessionId: binding.cdpSessionId } : {}),
        }
      : undefined;
    const updated: SessionData = {
      ...session,
      targetId: binding.targetId,
      currentUrl: binding.currentUrl,
      lastActivity: new Date().toISOString(),
      snapshotRefs: hasLegacyRefCache(session)
        ? undefined
        : binding.invalidateRefs || session.targetId !== binding.targetId
          ? invalidatedRefs(session.snapshotRefs)
          : session.snapshotRefs,
      metadata: {
        ...session.metadata,
        bindingRevision: (session.metadata?.bindingRevision ?? 0) + 1,
        refCache: undefined,
      },
      ...(daemon ? { daemon } : {}),
    };
    await saveSessionUnlocked(updated);
    return updated;
  } finally {
    await release();
  }
}

/**
 * Delete a session
 */
export async function deleteSession(
  id: string,
  options: { preserveDaemonRuntime?: boolean; expected?: SessionData } = {}
): Promise<void> {
  const fs = await import('node:fs/promises');
  const filePath = getSessionFilePath(id);
  const release = await acquireFileLock(`${filePath}.lock`);
  try {
    if (options.expected) checkSessionForCleanup(id, options.expected, await readSavedSession(id));

    // Remove the heartbeat while the old session still occupies its name.
    if (!options.preserveDaemonRuntime) {
      await fs.unlink(`${filePath}.heartbeat`).catch(() => {});
    }
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  } finally {
    await release();
  }
}

export class SessionCleanupDeferredError extends Error {}

function checkSessionForCleanup(
  id: string,
  selected: SessionData | null,
  current: SessionData | null
) {
  if (
    current?.id !== selected?.id ||
    current?.incarnation !== selected?.incarnation ||
    current?.createdAt !== selected?.createdAt
  ) {
    throw new SessionCleanupDeferredError(`Session "${id}" changed during cleanup`);
  }
}

function sameCleanupRuntime(
  expected: SessionData,
  current: SessionData,
  allowClearedDaemon: boolean
): boolean {
  const daemon = current.daemon;
  const selected = expected.daemon;
  return (
    expected.wsUrl === current.wsUrl &&
    expected.transport?.mode === current.transport?.mode &&
    (expected.transport?.mode !== 'daemon' ||
      (current.transport?.mode === 'daemon' &&
        expected.transport.daemonId === current.transport.daemonId)) &&
    // Stopping the selected daemon can clear its metadata in this session.
    ((!daemon && allowClearedDaemon) ||
      (selected?.pid === daemon?.pid &&
        selected?.startedAt === daemon?.startedAt &&
        selected?.socketPath === daemon?.socketPath &&
        selected?.heartbeatPath === daemon?.heartbeatPath))
  );
}

function sameExistingPath(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  try {
    const a = nodeFs.statSync(left);
    const b = nodeFs.statSync(right);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

async function liveDaemonPaths(): Promise<Array<{ socketPath: string; heartbeatPath?: string }>> {
  const sessions = (await listSessions())
    .filter((session) => session.daemon && isDaemonAlive(session.daemon.pid))
    .map((session) => session.daemon!);
  const descriptors = (await listDaemonDescriptors()).filter((descriptor) =>
    isDaemonAlive(descriptor.pid)
  );
  return [...sessions, ...descriptors];
}

/** Drain a capture before removing session data, and keep admission locked during removal. */
export async function withStoppedSessionTrace<T>(
  id: string,
  remove: (checkSession: () => Promise<SessionData | null>) => Promise<T>,
  expected?: SessionData,
  ifUnchanged = false
): Promise<T> {
  validateSessionId(id);
  const selected = expected ?? (await readSavedSession(id));
  const checkSession = async () => {
    const current = await readSavedSession(id);
    checkSessionForCleanup(id, selected, current);
    if (ifUnchanged && !isDeepStrictEqual(current, selected)) {
      throw new SessionCleanupDeferredError(`Session "${id}" was used during cleanup`);
    }
    return current;
  };
  const { captureId, requested } = await withBackgroundTraceState(id, async (state) => {
    await checkSession();
    if (state && isBackgroundTraceActive(state)) {
      requestBackgroundTraceStop(state);
      return { captureId: state.captureId, requested: true } as const;
    }
    return { captureId: state?.captureId, requested: false } as const;
  });
  if (requested) {
    await waitForBackgroundTraceState(id, captureId, (state) => !isBackgroundTraceActive(state));
  }
  return withBackgroundTraceState(id, async (current) => {
    if (current?.captureId !== captureId || isBackgroundTraceActive(current)) {
      throw new SessionCleanupDeferredError(
        `Background trace for session "${id}" is active or changed during cleanup`
      );
    }
    if (requested && current?.status !== 'stopped') {
      const detail = current?.error ?? current?.logPath ?? 'worker exited without confirming stop';
      throw new SessionCleanupDeferredError(
        `Background trace for session "${id}" failed to stop cleanly: ${detail}`
      );
    }
    await checkSession();
    return remove(checkSession);
  });
}

/**
 * Delete a session and its log directory
 */
export async function deleteSessionFull(
  id: string,
  options: {
    preserveDaemonRuntime?: boolean;
    expected?: SessionData;
    /** Keep the session if any part of its record differs from `expected`. */
    ifUnchanged?: boolean;
    /** After trace drain, run teardown and remove the files under the same runtime lock. */
    withRuntime?: (
      remove: (preserveDaemonRuntime: boolean, expectedRuntime: SessionData) => Promise<void>,
      checkSession: () => Promise<SessionData | null>
    ) => Promise<void>;
  } = {}
): Promise<void> {
  const fs = await import('node:fs/promises');
  const filePath = getSessionFilePath(id);
  await withStoppedSessionTrace(
    id,
    async (checkSession) => {
      const remove = async (
        preserveDaemonRuntime = options.preserveDaemonRuntime,
        expectedRuntime?: SessionData
      ) => {
        // Daemon shutdown may need the session record lock before removal starts.
        const release = await acquireFileLock(`${filePath}.lock`);
        try {
          const current = await checkSession();
          if (
            expectedRuntime &&
            (!current || !sameCleanupRuntime(expectedRuntime, current, !preserveDaemonRuntime))
          ) {
            throw new SessionCleanupDeferredError(`Session "${id}" runtime changed during cleanup`);
          }
          if (!preserveDaemonRuntime) {
            // Keep the old name occupied until its directory is gone. An alias
            // can still own a daemon in this bootstrap directory.
            const liveRuntime = await liveDaemonPaths();
            const directory = resolve(SESSION_DIR, id);
            const sharesDirectory = (runtime: { socketPath: string; heartbeatPath?: string }) =>
              sameExistingPath(dirname(resolve(runtime.socketPath)), directory) ||
              (runtime.heartbeatPath !== undefined &&
                sameExistingPath(dirname(resolve(runtime.heartbeatPath)), directory));
            if (!liveRuntime.some(sharesDirectory)) {
              await fs.rm(join(SESSION_DIR, id), { recursive: true, force: true });
            }
            const heartbeat = `${filePath}.heartbeat`;
            if (
              !liveRuntime.some(
                (runtime) =>
                  runtime.heartbeatPath !== undefined &&
                  sameExistingPath(runtime.heartbeatPath, heartbeat)
              )
            ) {
              await fs.unlink(heartbeat).catch(() => {});
            }
          }

          if (current) await fs.unlink(filePath);
        } finally {
          await release();
        }
      };
      if (options.withRuntime) await options.withRuntime(remove, checkSession);
      else await remove();
    },
    options.expected,
    options.ifUnchanged
  );
}

/**
 * List all sessions
 */
export async function listSessions(): Promise<SessionData[]> {
  await ensureSessionDir();
  const fs = await import('node:fs/promises');

  try {
    const files = await fs.readdir(SESSION_DIR);
    const sessions: SessionData[] = [];

    for (const file of files) {
      if (file.endsWith('.json')) {
        try {
          const content = await fs.readFile(join(SESSION_DIR, file), 'utf-8');
          sessions.push(parseSessionData(content));
        } catch {
          // Skip invalid session files
        }
      }
    }

    // Sort by last activity (most recent first)
    return sessions.sort(
      (a, b) => new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime()
    );
  } catch {
    return [];
  }
}

/**
 * Generate a unique session ID
 */
export function generateSessionId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${timestamp}-${random}`;
}

/**
 * Get the default session (most recently used)
 */
export async function getDefaultSession(): Promise<SessionData | null> {
  const sessions = await listSessions();
  return sessions[0] ?? null;
}

/** Required persisted identity plus the optional transport authority are checked before use. */
function parseSessionData(text: string): SessionData {
  const value = parseJson(text);
  if (
    !isRecord(value) ||
    !['id', 'provider', 'wsUrl'].every((key) => typeof value[key] === 'string') ||
    (value['schemaVersion'] !== undefined && value['schemaVersion'] !== 1)
  )
    throw new Error('Invalid saved session');
  const daemon = value['daemon'];
  if (
    daemon !== undefined &&
    (!isRecord(daemon) ||
      typeof daemon['socketPath'] !== 'string' ||
      typeof daemon['pid'] !== 'number')
  )
    throw new Error('Invalid saved daemon');
  const transport = value['transport'];
  if (
    transport !== undefined &&
    (!isRecord(transport) || !['daemon', 'direct'].includes(String(transport['mode'])))
  )
    throw new Error('Invalid saved transport');
  // Older records predate display timestamps and the cached current URL.
  for (const key of ['createdAt', 'lastActivity', 'currentUrl']) {
    if (value[key] === undefined) value[key] = '';
    else if (typeof value[key] !== 'string') throw new Error('Invalid saved session');
  }
  if (!isSessionData(value)) throw new Error('Invalid saved session');
  // Legacy sessions may have saved a viewer URL at connect time.
  if (value.metadata) value.metadata = withoutViewerUrls(value.metadata);
  value.snapshotRefs = decodeSnapshotRefState(value.snapshotRefs);
  return value;
}

function isSessionData(
  value: Record<string, unknown>
): value is Record<string, unknown> & SessionData {
  return (
    typeof value['id'] === 'string' &&
    (value['incarnation'] === undefined || typeof value['incarnation'] === 'string') &&
    typeof value['wsUrl'] === 'string' &&
    [
      'generic',
      'browserbase',
      'browserless',
      'browser-use',
      'cloudflare',
      'cloudflare:chromium',
      'cloudflare:kitesurf',
    ].includes(String(value['provider'])) &&
    typeof value['createdAt'] === 'string' &&
    typeof value['lastActivity'] === 'string' &&
    typeof value['currentUrl'] === 'string'
  );
}
