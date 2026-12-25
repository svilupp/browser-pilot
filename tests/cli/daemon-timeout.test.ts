import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachSession } from '../../src/cli/attach.ts';
import type { SessionData } from '../../src/cli/session.ts';
import { withEnv } from '../../src/runtime/env.ts';

const LEASE_DELAY_MS = 1300;
let server: Server | undefined;
let directory: string | undefined;

afterEach(() => {
  server?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

/** Answers health checks at once and lease requests after the default limit. */
async function startSlowDaemon(): Promise<SessionData> {
  directory = mkdtempSync(join(tmpdir(), 'bp-slow-'));
  const socketPath = join(directory, 'd.sock');
  server = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const { id, method } = JSON.parse(line) as { id: number; method: string };
        const lease = method === 'daemon.acquireLease';
        // Protocol 99 makes attach stop right after it reads the lease reply.
        const result = lease ? { protocolVersion: 99 } : { ok: true };
        setTimeout(
          () => socket.writable && socket.write(`${JSON.stringify({ id, result })}\n`),
          lease ? LEASE_DELAY_MS : 0
        );
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  const now = new Date().toISOString();
  return {
    id: 'slow-daemon',
    provider: 'generic',
    wsUrl: 'ws://127.0.0.1:1/devtools/browser/x',
    createdAt: now,
    lastActivity: now,
    currentUrl: '',
    daemon: { pid: process.pid, socketPath, startedAt: now },
  };
}

const attach = (session: SessionData, timeout?: string) =>
  withEnv({ BROWSER_PILOT_DAEMON_TIMEOUT_MS: timeout, BROWSER_PILOT_NO_DAEMON: undefined }, () =>
    attachSession(session)
  );

test('a slow lease reply times out by default and arrives with a longer limit', async () => {
  const session = await startSlowDaemon();
  await expect(attach(session)).rejects.toThrow('timed out after 1000ms');
  await expect(attach(session, '5000')).rejects.toThrow('protocol version 2 is required');
});
