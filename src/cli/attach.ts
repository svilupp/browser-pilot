import { probeDaemon, stopDaemonForRecovery } from '../daemon/control.ts';
import { resolveWsHeaders } from './ws-auth.ts';
/**
 * Shared session attach helper for CLI commands.
 *
 * Tries the daemon fast-path first (Unix socket). Explicit direct sessions use
 * a direct WebSocket; daemon sessions recover once and then fail explicitly if
 * their owner cannot be restored.
 */

import { dirname, join } from 'node:path';
import type { BatchOptions, BatchResult, Step } from '../actions/types.ts';
import type { Browser } from '../browser/browser.ts';
import type { Page } from '../browser/page.ts';
import { emptySnapshotRefState, SnapshotRefConflict } from '../browser/refs.ts';
import { TargetNotFoundError } from '../browser/types.ts';
import { type CDPClient, CDPError } from '../cdp/client.ts';
import { clearDaemonFromSession, isDaemonAlive } from '../daemon/lifecycle.ts';
import {
  acquireDaemonLock,
  connectionKeyForBrowser,
  countSessionReferences,
  daemonIdForConnection,
  endpointFingerprint,
  readDaemonDescriptor,
  removeDaemonDescriptor,
  writeDaemonDescriptor,
} from '../daemon/registry.ts';
import { DAEMON_LEASE_TIMEOUT_MS } from '../daemon/types.ts';
import { addBatchToPage, connect } from '../index.ts';
import type { OwnerGrant } from '../owner/lease-controller.ts';
import type { RunOwnerOperation } from '../owner/page-operations.ts';
import { getDaemonTimeoutMs, getEnv, isDaemonDisabledByEnv } from '../runtime/env.ts';
import { resolveCLIEndpoint } from './browser-endpoint.ts';
import { spawnDaemon, stopSpawnedDaemonIfIdle, waitForDaemonReady } from './daemon-spawn.ts';
import {
  applyNetworkEmulation,
  applyNetworkOverride,
  applyPermissionState,
  applyVisibilityState,
  originFromUrl,
} from './env-state.ts';
import {
  type EnvSettings,
  getDefaultSession,
  getSessionFilePath,
  loadSession,
  pinSessionAttachment,
  type SessionData,
  saveSession,
  sessionRefStore,
} from './session.ts';

export interface AttachOptions {
  trace?: boolean;
  /** Observe preserves existing viewport/auth/permissions/network/visibility. */
  policy?: 'automation' | 'observe';
  /** Explicit switching selects this target before attaching any old target. */
  targetId?: string;
  /** Borrowers never update the logical owner's current target or CDP binding. */
  persistBinding?: boolean;
  borrow?: {
    signal: AbortSignal;
    observationSignal: AbortSignal;
    run: RunOwnerOperation;
    onGrant(client: CDPClient, grant: OwnerGrant): void;
  };
}

export interface AttachResult {
  session: SessionData;
  browser: Browser;
  page: Page & { batch: (steps: Step[], options?: BatchOptions) => Promise<BatchResult> };
  /** Whether this attachment used the daemon fast-path */
  viaDaemon: boolean;
}

/**
 * Re-applies persisted permission/geolocation/visibility/network/auth
 * settings to a page. Used on every daemon attach and by `bp env network
 * online --recreate-tab` after swapping in a fresh page/target.
 */
export async function applySessionEnvironment(
  page: Page,
  currentUrl: string,
  settings: EnvSettings | undefined
): Promise<void> {
  if (!settings) {
    return;
  }

  const origin = originFromUrl(currentUrl);

  if (Array.isArray(settings.permissions)) {
    await applyPermissionState(page.cdpClient, origin, settings.permissions);
  }

  if (settings.geolocation) {
    await page.setGeolocation(settings.geolocation);
  }

  if (settings.visibility) {
    await applyVisibilityState(page.cdpClient, settings.visibility);
  }

  if (settings.network) {
    // Best effort: if the target rejects Network.enable/emulateNetworkConditions
    // (e.g. unsupported target type), attach must still succeed — otherwise
    // `bp env network online` (the only way to clear persisted state) could
    // never run.
    try {
      await applyNetworkEmulation(page.cdpClient, settings.network);
    } catch (error) {
      console.warn(
        `[browser-pilot] failed to re-apply network emulation: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    await applyNetworkOverride(page.cdpClient, settings.network);
  }

  if (settings.auth?.extraHeaders) {
    const { fromEnv, values } = settings.auth.extraHeaders;
    const headers: Record<string, string> = { ...values };
    if (fromEnv) {
      for (const [headerName, envVarName] of Object.entries(fromEnv)) {
        const resolved = getEnv(envVarName);
        if (resolved !== undefined) {
          headers[headerName] = resolved;
        }
      }
    }
    if (Object.keys(headers).length > 0) {
      await page.setExtraHTTPHeaders(headers);
    }
  }

  if (settings.auth?.cookies) {
    for (const cookie of settings.auth.cookies) {
      const { valueFromEnv, ...rest } = cookie;
      const value = valueFromEnv !== undefined ? getEnv(valueFromEnv) : rest.value;
      if (value === undefined) {
        continue;
      }
      await page.setCookie({ ...rest, value });
    }
  }
}

/**
 * Resolve the session to use (explicit ID or most recent).
 */
export async function resolveSession(sessionId?: string): Promise<SessionData> {
  if (sessionId) {
    return loadSession(sessionId);
  }
  const session = await getDefaultSession();
  if (!session) {
    throw new Error('No session found. Run "bp connect" first.');
  }
  return session;
}

async function isDaemonHealthy(session: SessionData, signal?: AbortSignal): Promise<boolean> {
  if (!session.daemon || !isDaemonAlive(session.daemon.pid)) return false;
  const daemonId = session.transport?.mode === 'daemon' ? session.transport.daemonId : undefined;
  const ping = await probeDaemon(
    {
      socketPath: session.daemon.socketPath,
      pid: session.daemon.pid,
      daemonId,
      endpointFingerprint: endpointFingerprint(session.wsUrl),
    },
    { allowLegacyIdentity: !daemonId, signal }
  );
  return ping !== undefined && ping.browserConnected !== false;
}

/** Remove stale legacy metadata after any verified owner has shut down. */
async function cleanupStaleDaemon(session: SessionData, reason: string): Promise<void> {
  console.warn(`[browser-pilot] Daemon unavailable (${reason})`);
  const runtime = session.daemon;
  const sessionFilePath = getSessionFilePath(session.id);
  const canonicalSocket = join(dirname(sessionFilePath), session.id, 'daemon.sock');
  if (runtime?.socketPath === canonicalSocket) {
    if (isDaemonAlive(runtime.pid))
      await stopDaemonForRecovery({
        ...runtime,
        endpointFingerprint: endpointFingerprint(session.wsUrl),
      });
    const fs = await import('node:fs/promises');
    await fs.unlink(runtime.socketPath).catch(() => {});
    await fs.unlink(runtime.heartbeatPath ?? `${sessionFilePath}.heartbeat`).catch(() => {});
  }
  await clearDaemonFromSession(sessionFilePath, runtime ?? undefined);
}

/** Recover a daemon-owned session once, without ever downgrading it to direct mode. */
async function recoverDaemonAttachment(
  session: SessionData,
  options: AttachOptions,
  allowRecovery: boolean,
  reason: string
): Promise<AttachResult> {
  if (!allowRecovery || session.connectionBound) {
    throw new Error(
      `Daemon for session "${session.id}" is unavailable (${reason}). ` +
        `Daemon log: ${session.daemon?.socketPath ? join(dirname(session.daemon.socketPath), 'daemon.log') : 'unavailable'}. ` +
        'Restart the session with "bp connect".'
    );
  }

  let spawnedDaemon: ReturnType<typeof spawnDaemon> | undefined;
  let recovered: SessionData;
  try {
    let resolvedSession = session;
    if (session.provider === 'generic' && session.metadata?.connectionSource !== 'explicit-ws') {
      const endpoint = await resolveCLIEndpoint({
        channel:
          session.metadata?.resolvedChannel === 'custom'
            ? undefined
            : session.metadata?.resolvedChannel,
        userDataDir: session.metadata?.resolvedUserDataDir,
      });
      if (endpoint.wsUrl !== session.wsUrl) {
        resolvedSession = {
          ...session,
          wsUrl: endpoint.wsUrl,
          metadata: {
            ...session.metadata,
            connectionSource: endpoint.source,
            ...(endpoint.channel ? { resolvedChannel: endpoint.channel } : {}),
            ...(endpoint.userDataDir ? { resolvedUserDataDir: endpoint.userDataDir } : {}),
          },
        };
      }
    }

    const connectionKey = connectionKeyForBrowser({
      provider: resolvedSession.provider,
      wsUrl: resolvedSession.wsUrl,
      userDataDir: resolvedSession.metadata?.resolvedUserDataDir,
      ...(resolvedSession.metadata?.connectionSource === 'json-version'
        ? { legacyHost: new URL(resolvedSession.wsUrl).host }
        : {}),
      providerSessionId: resolvedSession.providerSessionId,
    });
    const expectedDaemonId =
      resolvedSession.provider === 'cloudflare' &&
      resolvedSession.transport?.mode === 'daemon' &&
      resolvedSession.transport.daemonId
        ? resolvedSession.transport.daemonId
        : daemonIdForConnection(connectionKey);
    const releaseLock = await acquireDaemonLock(expectedDaemonId);
    try {
      // Another command may have recovered this browser while we waited for
      // the lock. Re-read and re-check before stopping or spawning anything.
      const fresh = await loadSession(session.id);
      if (
        fresh.incarnation !== session.incarnation ||
        (fresh.wsUrl !== session.wsUrl && fresh.wsUrl !== resolvedSession.wsUrl)
      ) {
        throw new SnapshotRefConflict();
      }
      const candidate: SessionData = {
        ...fresh,
        wsUrl: resolvedSession.wsUrl,
        metadata: {
          ...fresh.metadata,
          connectionSource: resolvedSession.metadata?.connectionSource,
          resolvedChannel: resolvedSession.metadata?.resolvedChannel,
          resolvedUserDataDir: resolvedSession.metadata?.resolvedUserDataDir,
        },
        transport: { mode: 'daemon', daemonId: expectedDaemonId },
      };
      if (
        candidate.daemon &&
        fresh.transport?.mode === 'daemon' &&
        fresh.transport.daemonId === expectedDaemonId &&
        (await isDaemonHealthy(candidate))
      ) {
        recovered = candidate;
      } else {
        const descriptor = await readDaemonDescriptor(expectedDaemonId);
        const descriptorCandidate: SessionData | undefined = descriptor
          ? {
              ...candidate,
              daemon: {
                pid: descriptor.pid,
                socketPath: descriptor.socketPath,
                startedAt: descriptor.startedAt,
                ...(descriptor.heartbeatPath ? { heartbeatPath: descriptor.heartbeatPath } : {}),
              },
            }
          : undefined;
        if (descriptorCandidate && (await isDaemonHealthy(descriptorCandidate))) {
          recovered = await saveSession(descriptorCandidate, fresh);
        } else {
          if (descriptor) {
            await stopDaemonForRecovery({ ...descriptor, daemonId: expectedDaemonId });
            await removeDaemonDescriptor(expectedDaemonId, descriptor.pid);
            const fs = await import('node:fs/promises');
            await fs.unlink(descriptor.socketPath).catch(() => {});
            if (descriptor.heartbeatPath) await fs.unlink(descriptor.heartbeatPath).catch(() => {});
          }
          const recoverySession: SessionData = { ...candidate, daemon: undefined };
          const latest = await loadSession(fresh.id);
          await saveSession(
            recoverySession,
            latest.daemon ? fresh : { ...fresh, daemon: undefined }
          );
          const spawned = spawnDaemon(recoverySession.id);
          spawnedDaemon = spawned;
          const readinessBudget = recoverySession.provider === 'cloudflare' ? 65000 : 3000;
          const ready = await waitForDaemonReady(recoverySession.id, spawned, readinessBudget);
          if (!ready) {
            throw new Error(
              `Daemon did not become ready within ${readinessBudget}ms (pid ${spawned.pid})`
            );
          }

          recovered = await loadSession(recoverySession.id);
        }
      }
      if (!recovered.daemon) throw new Error('Recovered daemon did not publish metadata');
      const { pid, socketPath, startedAt, heartbeatPath } = recovered.daemon;
      await writeDaemonDescriptor({
        schemaVersion: 1,
        id: expectedDaemonId,
        connectionKey,
        endpointFingerprint: endpointFingerprint(recovered.wsUrl),
        pid,
        socketPath,
        startedAt,
        heartbeatPath,
      });
    } finally {
      await releaseLock();
    }
  } catch (error) {
    if (spawnedDaemon) await stopSpawnedDaemonIfIdle(session.id, spawnedDaemon);
    if (error instanceof SnapshotRefConflict) throw error;
    throw new Error(
      `Daemon for session "${session.id}" is unavailable (${reason}); recovery failed: ${error instanceof Error ? error.message : String(error)}. ` +
        `Daemon log: ${session.daemon?.socketPath ? join(dirname(session.daemon.socketPath), 'daemon.log') : 'unavailable'}. ` +
        'Restart the session with "bp connect".'
    );
  }
  return attachSession(recovered, options, false);
}

/**
 * Attach to a browser session.
 *
 * Daemon sessions stay on the daemon transport and get one bounded recovery
 * attempt. Only sessions explicitly persisted as direct (or legacy records
 * without a transport policy) open a direct browser WebSocket.
 */
export async function attachSession(
  savedSession: SessionData,
  options: AttachOptions = {},
  allowRecovery = true
): Promise<AttachResult> {
  let session = savedSession;
  const ownsBinding = options.policy !== 'observe' && options.persistBinding !== false;
  if (options.targetId && options.targetId !== session.targetId) {
    session = {
      ...session,
      targetId: options.targetId,
      daemon: session.daemon ? { ...session.daemon, cdpSessionId: undefined } : undefined,
    };
  }
  if (options.policy === 'observe' && !session.targetId)
    throw new Error('Observation borrowing requires an explicit existing target ID');
  const pageOptions = {
    targetId: session.targetId,
    ...(options.policy === 'observe' ? { minViewport: false as const } : {}),
    fallbackToBestTarget: false,
  };
  const daemonDisabled = isDaemonDisabledByEnv();
  const daemonRequired = session.transport?.mode === 'daemon';
  const leaseTimeout =
    !daemonDisabled && (session.daemon || daemonRequired)
      ? getDaemonTimeoutMs(DAEMON_LEASE_TIMEOUT_MS)
      : DAEMON_LEASE_TIMEOUT_MS;

  // The environment switch controls how a session is created; it must not
  // silently rewrite an existing daemon-owned session into a direct one. This
  // preserves the one-browser-connection guarantee and makes transport
  // failures observable instead of reintroducing repeated consent prompts.
  if (daemonRequired && daemonDisabled) {
    throw new Error(
      `Session "${session.id}" requires its daemon transport, but ` +
        'BROWSER_PILOT_NO_DAEMON is enabled. Unset it or create a new session with --no-daemon.'
    );
  }

  // 1. Try daemon fast-path if daemon info is present
  if (!daemonDisabled && session.daemon) {
    const signal = options.borrow?.signal;
    const healthy = await isDaemonHealthy(session, signal);
    signal?.throwIfAborted();
    if (!healthy) {
      const reason = !isDaemonAlive(session.daemon.pid)
        ? 'PID not alive'
        : 'browser disconnected or control socket unresponsive';
      if (daemonRequired) {
        return recoverDaemonAttachment(session, options, allowRecovery, reason);
      }
      await cleanupStaleDaemon(session, reason);
      session = { ...session, daemon: undefined };
    } else {
      let closeDaemonClient: (() => Promise<void>) | undefined;
      let daemonClientIsConnected: (() => boolean) | undefined;
      try {
        const { createDaemonTransport } = await import('../daemon/transport.ts');
        const { createCDPClientFromTransport } = await import('../cdp/client.ts');

        const transport = await createDaemonTransport(session.daemon.socketPath, { signal });
        const cdp = createCDPClientFromTransport(transport, {
          debug: options.trace,
        });
        closeDaemonClient = () => cdp.close();
        daemonClientIsConnected = () => cdp.isConnected;
        const ownerGrant = await cdp.send<{
          protocolVersion: number;
          ownerEpoch: string;
          grantId: string;
          rawCompatibility?: boolean;
        }>('daemon.acquireLease', { session: session.id }, null, {
          timeout: leaseTimeout,
          signal,
        });
        if (ownerGrant.protocolVersion !== 2 || !ownerGrant.ownerEpoch || !ownerGrant.grantId)
          throw new Error(
            'Daemon owner protocol version 2 is required; upgrade the owner outside an active workflow'
          );
        if (ownerGrant.rawCompatibility === false)
          throw new Error(
            'Owner uses the strict action profile; use borrowOwnerActions instead of a raw Page'
          );
        options.borrow?.onGrant(cdp, ownerGrant);

        const { Browser: BrowserClass } = await import('../browser/browser.ts');
        const { Page: PageClass } = await import('../browser/page.ts');
        const { createSessionScopedCDP } = await import('../cdp/session-scope.ts');
        const browser = BrowserClass.fromCDP(cdp, session);
        if (session.targetId) {
          const { targetInfos } = await cdp.send<{
            targetInfos: Array<{ type: string; targetId: string; url: string; title?: string }>;
          }>('Target.getTargets', undefined, null);
          const pageTargets = targetInfos.filter((target) => target.type === 'page');
          if (!pageTargets.some((target) => target.targetId === session.targetId)) {
            throw new TargetNotFoundError({
              targetId: session.targetId,
              availableTargets: pageTargets,
              reason: 'The persisted session target is no longer attached.',
            });
          }
        }
        const page =
          session.daemon.cdpSessionId && session.targetId
            ? addBatchToPage(
                await (async () => {
                  const cdpSessionId = session.daemon?.cdpSessionId as string;
                  // Keep the raw client's default session in sync for any code
                  // that reads it, but pin the Page to a scoped view so its
                  // session-omitting sends/events stay on ITS target even if
                  // another target is later attached on the shared client.
                  cdp.setSessionId(cdpSessionId);
                  const scoped = createSessionScopedCDP(cdp, cdpSessionId);
                  const { nodeRecordingIo } = await import('../adapters/node/recording.ts');
                  const attachedPage = new PageClass(scoped, session.targetId!, {
                    recordingIo: nodeRecordingIo,
                  });
                  try {
                    await attachedPage.init();
                    return attachedPage;
                  } catch (error) {
                    attachedPage.dispose();
                    if (
                      error instanceof CDPError &&
                      error.message.includes('Session with given id not found')
                    ) {
                      // The target was verified above. A stale flat attachment
                      // can be replaced on this owner without changing tabs or
                      // allocating/reconnecting the browser.
                      return browser.page(undefined, pageOptions);
                    }
                    throw error;
                  }
                })()
              )
            : addBatchToPage(await browser.page(undefined, pageOptions));

        const currentUrl = await page.url();
        if (options.policy !== 'observe')
          await applySessionEnvironment(page, currentUrl, session.metadata?.env);

        // `bp connect` starts the daemon before a target is selected, so the
        // daemon cannot know the flat CDP session id until this first attach.
        const activeCdpSessionId = page.cdpClient.sessionId;
        let attachedSession = session;
        if (ownsBinding) {
          const previousCdpSessionId = session.daemon.cdpSessionId;
          attachedSession = await pinSessionAttachment(
            session,
            page.targetId,
            currentUrl,
            activeCdpSessionId ?? undefined
          );
          page.configureSnapshotRefs(
            attachedSession.snapshotRefs ?? emptySnapshotRefState(),
            sessionRefStore(attachedSession)
          );
          if (
            previousCdpSessionId &&
            previousCdpSessionId !== activeCdpSessionId &&
            attachedSession.transport?.mode === 'daemon' &&
            attachedSession.transport.daemonId &&
            (await countSessionReferences(
              attachedSession.transport.daemonId,
              previousCdpSessionId
            )) === 0
          ) {
            await cdp
              .send('daemon.detach', { sessionId: previousCdpSessionId }, null)
              .catch(() => {});
          }
        }

        const { withOwnerOperations } = await import('../owner/page-operations.ts');
        const originalPage = browser.page.bind(browser);
        const { run, observationSignal } = options.borrow ?? {};
        browser.page = (...args: Parameters<typeof browser.page>) => {
          const open = async () =>
            withOwnerOperations(await originalPage(...args), cdp, run, observationSignal);
          return run ? run(open) : open();
        };
        return {
          session: attachedSession,
          browser,
          page: withOwnerOperations(page, cdp, run, observationSignal),
          viaDaemon: true,
        };
      } catch (err) {
        if (
          err instanceof TargetNotFoundError ||
          err instanceof SnapshotRefConflict ||
          daemonClientIsConnected?.()
        ) {
          // A healthy control socket plus a page/session error is not evidence
          // that the browser owner died. Restarting here can repeat Chrome's
          // permission prompt and can replay unrelated initialization work.
          await closeDaemonClient?.().catch(() => {});
          throw err;
        }
        const reason = err instanceof Error ? err.message : String(err);
        if (daemonRequired) {
          return recoverDaemonAttachment(session, options, allowRecovery, reason);
        }
        await cleanupStaleDaemon(session, reason);
        session = { ...session, daemon: undefined };
        // Legacy sessions without an explicit transport policy retain the
        // historical direct reconnect behavior.
      }
    }
  }

  if (daemonRequired && !daemonDisabled && !session.daemon) {
    return recoverDaemonAttachment(session, options, allowRecovery, 'no daemon metadata');
  }

  // 2. Fallback: direct WebSocket connection (original behavior)
  let browser: Browser;
  try {
    browser = await connect({
      // The stored URL already identifies the session. Running a cloud
      // provider handshake here would allocate another browser per command.
      provider: 'generic',
      wsUrl: session.wsUrl,
      wsHeaders: resolveWsHeaders(session.wsBearerTokenEnv),
      debug: options.trace,
    });
  } catch {
    // Keep the logical record recoverable. A transient browser outage should
    // not silently destroy the user's session and persisted environment.
    throw new Error(
      `Session "${session.id}" is no longer valid (browser may have closed).\n` +
        'Session file was preserved. Restart the browser or run "bp clean" to remove it.'
    );
  }

  try {
    const page = addBatchToPage(await browser.page(undefined, pageOptions));

    const currentUrl = await page.url();
    if (options.policy !== 'observe')
      await applySessionEnvironment(page, currentUrl, session.metadata?.env);
    if (ownsBinding) {
      session = await pinSessionAttachment(session, page.targetId, currentUrl);
      page.configureSnapshotRefs(
        session.snapshotRefs ?? emptySnapshotRefState(),
        sessionRefStore(session)
      );
    }

    return { session, browser, page, viaDaemon: false };
  } catch (error) {
    await browser.disconnect().catch(() => {});
    throw error;
  }
}

/** Canonical connection entry point for stored CLI sessions. */
export const openSession = attachSession;

/** Only standalone reads may discard a conflicted capture and attach again. */
export async function withSnapshotRead<T>(
  session: SessionData,
  trace: boolean | undefined,
  read: (page: AttachResult['page']) => Promise<T>
): Promise<T> {
  let expected = session;
  for (let attempt = 0; ; attempt++) {
    let attached: AttachResult | undefined;
    try {
      attached = await attachSession(expected, { trace });
      return await read(attached.page);
    } catch (error) {
      if (!(error instanceof SnapshotRefConflict) || attempt >= 1) throw error;
    } finally {
      await attached?.browser.disconnect();
    }
    expected = await loadSession(session.id);
    if (expected.incarnation !== session.incarnation) throw new SnapshotRefConflict();
  }
}
