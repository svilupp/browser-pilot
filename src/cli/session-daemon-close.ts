import { DaemonControlUnavailable, reserveDaemonClose } from '../daemon/control.ts';
import { isDaemonAlive } from '../daemon/lifecycle.ts';
import {
  acquireDaemonLock,
  countSessionReferences,
  endpointFingerprint,
  readDaemonDescriptor,
} from '../daemon/registry.ts';
import { loadSession, SessionCleanupDeferredError, type SessionData } from './session.ts';

/** Reserve an idle daemon before touching the trace, provider, or logical record. */
export async function withSessionDaemonClose<T>(
  session: SessionData,
  force: boolean,
  run: (closing: {
    current: SessionData;
    shared: boolean;
    descriptor: Awaited<ReturnType<typeof readDaemonDescriptor>>;
    control?: Awaited<ReturnType<typeof reserveDaemonClose>>;
  }) => Promise<T>
): Promise<T> {
  const daemonId = session.transport?.mode === 'daemon' ? session.transport.daemonId : undefined;
  const unlock = daemonId ? await acquireDaemonLock(daemonId) : undefined;
  let control: Awaited<ReturnType<typeof reserveDaemonClose>> | undefined;
  try {
    const current = daemonId ? await loadSession(session.id) : session;
    if (
      current.incarnation !== session.incarnation ||
      current.createdAt !== session.createdAt ||
      current.wsUrl !== session.wsUrl ||
      (current.transport?.mode === 'daemon' ? current.transport.daemonId : undefined) !== daemonId
    )
      throw new SessionCleanupDeferredError(`Session "${session.id}" changed during cleanup`);

    const descriptor = daemonId ? await readDaemonDescriptor(daemonId) : null;
    const shared = daemonId !== undefined && (await countSessionReferences(daemonId)) > 1;
    const owner = descriptor ?? current.daemon;
    if (owner && isDaemonAlive(owner.pid)) {
      const sid = current.daemon?.pid === owner.pid ? current.daemon.cdpSessionId : undefined;
      const sharedAttachment = daemonId && sid && (await countSessionReferences(daemonId, sid)) > 1;
      try {
        control = await reserveDaemonClose(
          {
            socketPath: owner.socketPath,
            pid: owner.pid,
            daemonId,
            endpointFingerprint:
              descriptor?.endpointFingerprint ?? endpointFingerprint(current.wsUrl),
          },
          sharedAttachment ? undefined : sid
        );
      } catch (error) {
        if (isDaemonAlive(owner.pid)) {
          if (!(error instanceof DaemonControlUnavailable)) throw error;
          if (!force)
            throw new Error(`${error.message}. Use --force to remove only the local record.`, {
              cause: error,
            });
        }
      }
    }
    return await run({ current, descriptor, shared, control });
  } finally {
    await control?.close().catch(() => {});
    await unlock?.();
  }
}
