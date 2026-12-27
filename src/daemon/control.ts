import { type CDPClient, CDPError, createCDPClientFromTransport } from '../cdp/client.ts';
import { getDaemonTimeoutMs } from '../runtime/env.ts';
import { isDaemonAlive } from './lifecycle.ts';
import { createDaemonTransport } from './transport.ts';
import { DAEMON_PING_TIMEOUT_MS } from './types.ts';

export interface DaemonControlExpectation {
  socketPath: string;
  pid?: number;
  daemonId?: string;
  endpointFingerprint?: string;
}
type DaemonProcess = DaemonControlExpectation & { pid: number };
type ShutdownReason = 'recovery' | undefined;
interface DaemonPing {
  ok?: boolean;
  pid?: number;
  daemonId?: string;
  endpointFingerprint?: string;
  browserConnected?: boolean;
  closeSession?: boolean;
}

const SHUTDOWN_TIMEOUT_MS = 2000;

export class DaemonControlUnavailable extends Error {}

async function openControl(
  expected: DaemonControlExpectation,
  timeout: number,
  signal?: AbortSignal,
  allowLegacyIdentity = false
): Promise<{ cdp: CDPClient; ping: DaemonPing }> {
  let cdp: CDPClient | undefined;
  try {
    cdp = createCDPClientFromTransport(
      await createDaemonTransport(expected.socketPath, { signal })
    );
    const ping = await cdp.send<DaemonPing>('daemon.ping', undefined, null, { timeout, signal });
    if (
      ping.ok !== true ||
      (expected.pid !== undefined && ping.pid !== undefined && ping.pid !== expected.pid) ||
      (expected.daemonId !== undefined && ping.daemonId !== expected.daemonId) ||
      (expected.endpointFingerprint !== undefined &&
        ping.endpointFingerprint !== expected.endpointFingerprint &&
        !(allowLegacyIdentity && ping.endpointFingerprint === undefined))
    )
      throw new Error('the daemon control socket did not prove ownership');
    return { cdp, ping };
  } catch (error) {
    await cdp?.close().catch(() => {});
    throw new DaemonControlUnavailable(
      `Daemon control unavailable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

export async function probeDaemon(
  expected: DaemonControlExpectation,
  options: { signal?: AbortSignal; allowLegacyIdentity?: boolean } = {}
): Promise<DaemonPing | undefined> {
  const timeout = getDaemonTimeoutMs(DAEMON_PING_TIMEOUT_MS);
  try {
    const { cdp, ping } = await openControl(
      expected,
      timeout,
      options.signal,
      options.allowLegacyIdentity
    );
    await cdp.close().catch(() => {});
    return ping;
  } catch {
    return undefined;
  }
}

/** Prove that a live control socket belongs to the expected daemon/browser. */
export async function daemonControlMatches(expected: DaemonControlExpectation): Promise<boolean> {
  return (await probeDaemon(expected)) !== undefined;
}

async function shutdown(cdp: CDPClient, pid: number, reason?: ShutdownReason): Promise<void> {
  let failure: unknown;
  try {
    await cdp.send('daemon.shutdown', reason ? { reason } : undefined, null, {
      timeout: SHUTDOWN_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof CDPError) throw error;
    // Older daemons may close IPC before the acknowledgement arrives.
    failure = error;
  }
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
  while (isDaemonAlive(pid) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (isDaemonAlive(pid))
    throw new Error('Daemon did not stop after the shutdown request', { cause: failure });
}

export async function stopDaemonIfIdle(
  expected: DaemonProcess,
  reason?: ShutdownReason
): Promise<boolean> {
  if (!isDaemonAlive(expected.pid)) return false;
  let cdp: CDPClient | undefined;
  try {
    ({ cdp } = await openControl(expected, getDaemonTimeoutMs(SHUTDOWN_TIMEOUT_MS)));
    await shutdown(cdp, expected.pid, reason);
    return true;
  } catch (error) {
    if (isDaemonAlive(expected.pid)) throw error;
    return true;
  } finally {
    await cdp?.close().catch(() => {});
  }
}

/** Replace an owner without releasing the browser allocation it will resume. */
export async function stopDaemonForRecovery(expected: DaemonProcess): Promise<void> {
  await stopDaemonIfIdle(expected, 'recovery');
}

export async function reserveDaemonClose(expected: DaemonProcess, sessionId?: string) {
  const timeout = getDaemonTimeoutMs(SHUTDOWN_TIMEOUT_MS);
  const { cdp, ping } = await openControl(expected, timeout);
  try {
    if (ping.closeSession === true) {
      await cdp.send('daemon.closeSession', { sessionId }, null, { timeout });
    } else {
      const status = await cdp.send<{ commandLeaseActive?: boolean }>(
        'daemon.status',
        undefined,
        null,
        { timeout }
      );
      if (status.commandLeaseActive !== false)
        throw new CDPError({
          code: -32005,
          message: 'session_busy: daemon lease is active or unknown',
        });
      if (sessionId)
        await cdp.send('daemon.detach', { sessionId }, null, { timeout }).catch(() => {});
    }
    return {
      shutdown: (reason?: ShutdownReason) => shutdown(cdp, expected.pid, reason),
      close: () => cdp.close(),
    };
  } catch (error) {
    await cdp.close().catch(() => {});
    if (error instanceof CDPError) throw error;
    throw new DaemonControlUnavailable('Daemon did not respond to close', { cause: error });
  }
}
