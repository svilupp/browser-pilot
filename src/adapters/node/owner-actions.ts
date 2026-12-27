import { type CDPClient, createCDPClientFromTransport } from '../../cdp/client.ts';
import { resolveSession } from '../../cli/attach.ts';
import type { OwnerActionPort } from '../../core/owner-actions/types.ts';
import { endpointFingerprint } from '../../daemon/registry.ts';
import { createDaemonTransport } from '../../daemon/transport.ts';
import { DAEMON_PING_TIMEOUT_MS } from '../../daemon/types.ts';
import { MAX_TIMER_MS, now } from '../../runtime/clock.ts';
import { getDaemonTimeoutMs } from '../../runtime/env.ts';
import { createBorrowLifetime } from './borrow-lifetime.ts';
import type { NamedSessionHandback, NamedSessionOptions } from './named-session.ts';

export interface BorrowedOwnerActions {
  protocolVersion: 1;
  ownerEpoch: string;
  fencingToken: string;
  exclusive: true;
  pageTargetId: string;
  port: OwnerActionPort;
  handback(options: { targetId: string }): Promise<NamedSessionHandback>;
  detach(): Promise<void>;
}

/** Strict typed port: no raw Page, expression or CDP client escapes to the caller. */
export async function borrowOwnerActions(
  options: NamedSessionOptions
): Promise<BorrowedOwnerActions> {
  const pingTimeout = getDaemonTimeoutMs(DAEMON_PING_TIMEOUT_MS);
  const lifetime = createBorrowLifetime(options);
  let connection: CDPClient | undefined;
  try {
    const saved = await resolveSession(options.session);
    const pageTargetId = options.targetPolicy === 'exact' ? options.targetId : saved.targetId;
    if (!saved.daemon || !pageTargetId)
      throw new Error('Typed owner borrowing requires an existing daemon and page');
    const signal = lifetime.acquisitionSignal;
    const cdp = createCDPClientFromTransport(
      await createDaemonTransport(saved.daemon.socketPath, { signal })
    );
    connection = cdp;
    const remaining = () => (options.deadline ?? Infinity) - now();
    const hello = await cdp.send<{
      protocolVersion: number;
      ownerEpoch: string;
      endpointFingerprint?: string;
      daemonId?: string;
      browserConnected?: boolean;
    }>('daemon.ping', undefined, null, {
      signal,
      timeout: Math.max(0, Math.min(pingTimeout, remaining())),
    });
    if (hello.browserConnected === false) throw new Error('Daemon lost its browser connection');
    if (hello.protocolVersion !== 2)
      throw new Error('Typed borrowing requires owner protocol version 2');
    if (
      hello.endpointFingerprint !== endpointFingerprint(saved.wsUrl) ||
      (saved.transport?.mode === 'daemon' &&
        saved.transport.daemonId !== undefined &&
        hello.daemonId !== saved.transport.daemonId)
    )
      throw new Error('Typed borrowing owner identity does not match the named session');
    const grant = await cdp.send<{ ownerEpoch: string; grantId: string }>(
      'daemon.acquireLease',
      { session: saved.id },
      null,
      {
        signal,
        timeout:
          options.deadline === undefined
            ? undefined
            : Math.max(0, Math.min(MAX_TIMER_MS, remaining())),
      }
    );
    lifetime.acquired(cdp);
    if (grant.ownerEpoch !== hello.ownerEpoch || !grant.grantId)
      throw new Error('Owner epoch changed during acquisition');
    const invoke = <T>(method: string, params?: Record<string, unknown>) =>
      lifetime.run(() =>
        cdp.send<T>(method, params, null, {
          timeout:
            options.deadline === undefined
              ? undefined
              : Math.max(0, Math.min(MAX_TIMER_MS, remaining() + lifetime.graceMs)),
        })
      );
    const port: OwnerActionPort = {
      capabilities: () => invoke('owner.action.capabilities'),
      observe: (request) => invoke('owner.action.observe', request),
      extract: (request) => invoke('owner.action.extract', { ...request }),
      prepare: (request) => invoke('owner.action.prepare', request),
      authorize: (request) => invoke('owner.action.authorize', request),
      dispatch: (request) => invoke('owner.action.dispatch', request),
    };
    await port.capabilities();
    // Resolve the exact page using owner-controlled observations before returning authority.
    await port.observe({ pageTargetId, kind: 'state' });
    lifetime.initialized();
    if (options.signal?.aborted || remaining() <= 0)
      throw new Error('Owner borrowing cancelled after acquisition');
    return {
      protocolVersion: 1,
      ownerEpoch: grant.ownerEpoch,
      fencingToken: grant.grantId,
      exclusive: true,
      pageTargetId,
      port,
      handback: lifetime.handback,
      detach: lifetime.detach,
    };
  } catch (error) {
    lifetime.initialized(async () => {
      await connection?.close();
    });
    await lifetime.detach().catch(() => {});
    throw error;
  }
}
