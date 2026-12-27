/**
 * Close command - Close a browser session
 *
 * Detaches the logical target and deletes the session. Browser-scoped local
 * daemons remain alive for reuse; provider-owned daemons are stopped when the
 * session owns the last reference.
 */

import { isDaemonAlive } from '../../daemon/lifecycle.ts';
import { removeDaemonDescriptor } from '../../daemon/registry.ts';
import { output } from '../output.ts';
import { releaseBrowserbaseSession } from '../provider-release.ts';
import {
  deleteSession,
  getDefaultSession,
  loadSession,
  type SessionData,
  withStoppedSessionTrace,
} from '../session.ts';
import { withSessionDaemonClose } from '../session-daemon-close.ts';

const CLOSE_HELP = `
bp close - Close a browser session

Usage:
  bp close [session-id]

Local options:
  --force              Skip provider release and delete the local record only
                       (warns that the remote session was not released)

Global options:
  -s, --session <id>   Session to close (default: most recent)
  --json               Output JSON
  --pretty             Output readable text (default)
  --debug              Enable CDP transport debugging
  -h, --help           Show this help

Browserbase and Cloudflare sessions are released through their provider API.
Pending cleanup exits nonzero and keeps the local session for retry.
Use --force to remove the local record without releasing the remote session
(e.g. when BROWSERBASE_API_KEY is unavailable and the record is stuck).

Examples:
  bp close                # Close the most recent session
  bp close dev            # Close session named "dev"
  bp close -s dev --json  # Close session, output as JSON
  bp close dev --force    # Drop the local record without provider release
`.trimEnd();

function parseCloseArgs(args: string[]): { sessionArg?: string; force: boolean } {
  let force = false;
  let sessionArg: string | undefined;
  for (const arg of args) {
    if (arg === '--force') {
      force = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown close argument: ${arg}`);
    } else if (sessionArg === undefined) {
      sessionArg = arg;
    } else {
      throw new Error('close accepts only one session identifier');
    }
  }
  return { sessionArg, force };
}

export async function closeCommand(
  args: string[],
  globalOptions: { session?: string; format?: 'json' | 'pretty'; trace?: boolean; help?: boolean }
): Promise<void> {
  if (globalOptions.help) {
    console.log(CLOSE_HELP);
    return;
  }

  const { sessionArg, force } = parseCloseArgs(args);

  // Get session
  let session: SessionData | null;
  if (globalOptions.session) {
    session = await loadSession(globalOptions.session);
  } else if (sessionArg) {
    session = await loadSession(sessionArg);
  } else {
    session = await getDefaultSession();
    if (!session) {
      throw new Error('No session found. Specify a session ID or run "bp list" to see sessions.');
    }
  }
  await withSessionDaemonClose(session, force, ({ current, shared, descriptor, control }) =>
    withStoppedSessionTrace(
      current.id,
      async () => {
        const providerRelease =
          shared || force ? undefined : await releaseBrowserbaseSession(current);
        if (providerRelease?.status === 'cleanup_pending') {
          output(
            {
              success: false,
              sessionId: current.id,
              providerRelease,
              message: 'Cleanup pending; retry bp close.',
            },
            globalOptions.format
          );
          process.exitCode = 1;
          return;
        }
        const daemonId =
          current.transport?.mode === 'daemon' ? current.transport.daemonId : undefined;
        // A browser-scoped local daemon survives closing a logical session.
        const shouldStop = !shared && !(current.provider === 'generic' && daemonId);
        let daemonStopped = false;
        if (shouldStop && control) {
          try {
            await control.shutdown('recovery');
          } catch (error) {
            if (force) throw error;
            throw new Error(
              `${error instanceof Error ? error.message : String(error)}. Use --force to remove only the local record.`,
              { cause: error }
            );
          }
          daemonStopped = true;
        }
        const owner = descriptor ?? current.daemon;
        const runtimeAlive = owner !== undefined && isDaemonAlive(owner.pid);
        if (shouldStop && owner && !runtimeAlive) {
          await import('node:fs/promises')
            .then((fs) => fs.unlink(owner.socketPath))
            .catch(() => {});
          if (daemonId) await removeDaemonDescriptor(daemonId, owner.pid);
        }
        await deleteSession(current.id, { expected: current, preserveDaemonRuntime: runtimeAlive });

        const forcedSkipRelease =
          force &&
          !shared &&
          (current.provider === 'browserbase' || current.provider === 'cloudflare');
        output(
          {
            success: true,
            sessionId: current.id,
            message: forcedSkipRelease
              ? 'Session closed (local record only; provider session was not released due to --force)'
              : 'Session closed',
            daemonStopped: daemonStopped || undefined,
            ...(providerRelease ? { providerRelease } : {}),
            ...(forcedSkipRelease
              ? {
                  warning: `${current.provider === 'cloudflare' ? 'Cloudflare' : 'Browserbase'} session was not released; only the local record was removed (--force).`,
                }
              : {}),
          },
          globalOptions.format
        );
      },
      current
    )
  );
}
