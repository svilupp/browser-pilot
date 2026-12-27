import {
  DaemonControlUnavailable,
  daemonControlMatches,
  reserveDaemonClose,
} from '../daemon/control.ts';
import { isDaemonAlive } from '../daemon/lifecycle.ts';
import {
  acquireDaemonLock,
  countSessionReferences,
  endpointFingerprint,
  readDaemonDescriptor,
  removeDaemonDescriptor,
} from '../daemon/registry.ts';
import { loadSession, SessionCleanupDeferredError, type SessionData } from './session.ts';

/** Reserve an idle daemon before touching the trace, provider, or logical record. */
export async function withSessionDaemonClose<T>(
  session: SessionData,
  force: boolean,
  run: (closing: {
    current: SessionData;
    shared: boolean;
    runtime?: SessionData['daemon'];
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
    const recorded = current.daemon;
    const fingerprint = endpointFingerprint(current.wsUrl);
    const useRecorded =
      recorded &&
      (!descriptor ||
        !isDaemonAlive(descriptor.pid) ||
        ((descriptor.pid !== recorded.pid || descriptor.socketPath !== recorded.socketPath) &&
          isDaemonAlive(recorded.pid) &&
          (await daemonControlMatches({
            ...recorded,
            daemonId,
            endpointFingerprint: fingerprint,
          }))));
    let runtime = useRecorded ? recorded : (descriptor ?? recorded);
    if (runtime && isDaemonAlive(runtime.pid)) {
      const sid =
        recorded?.pid === runtime.pid && recorded.socketPath === runtime.socketPath
          ? recorded.cdpSessionId
          : undefined;
      const sharedAttachment = daemonId && sid && (await countSessionReferences(daemonId, sid)) > 1;
      try {
        control = await reserveDaemonClose(
          {
            socketPath: runtime.socketPath,
            pid: runtime.pid,
            daemonId,
            endpointFingerprint: useRecorded
              ? fingerprint
              : (descriptor?.endpointFingerprint ?? fingerprint),
          },
          sharedAttachment ? undefined : sid
        );
      } catch (error) {
        if (error instanceof DaemonControlUnavailable && error.socketGone) {
          if (daemonId) await removeDaemonDescriptor(daemonId, runtime.pid);
          runtime = undefined;
        } else if (isDaemonAlive(runtime.pid)) {
          if (!(error instanceof DaemonControlUnavailable)) throw error;
          if (!force)
            throw new Error(`${error.message}. Use --force to remove only the local record.`, {
              cause: error,
            });
        }
      }
    }
    return await run({ current, runtime, shared, control });
  } finally {
    await control?.close().catch(() => {});
    await unlock?.();
  }
}
