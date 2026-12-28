import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachSession } from '../../src/cli/attach.ts';
import type { SessionData } from '../../src/cli/session.ts';
import { withEnv } from '../../src/runtime/env.ts';
import {
  decodeObject,
  jsonNumber,
  jsonString,
  optionalJson,
  parseJson,
} from '../../src/utils/json.ts';
import { runCLI } from './setup.ts';

const LEASE_DELAY_MS = 1300;
let server: Server | undefined;
let directory: string | undefined;

afterEach(() => {
  server?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

/** Answers health checks at once and lease requests after the default limit. */
async function startSlowDaemon(pingDelay = 0, pingBudgets: number[] = []): Promise<SessionData> {
  directory = mkdtempSync(join(tmpdir(), 'bp-slow-'));
  const socketPath = join(directory, 'd.sock');
  server = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const { id, method, ipcBudget } = decodeObject(parseJson(line), {
          id: jsonNumber,
          method: jsonString,
          ipcBudget: optionalJson((value) => decodeObject(value, { timeoutMs: jsonNumber })),
        });
        const lease = method === 'daemon.acquireLease';
        if (method === 'daemon.ping' && ipcBudget) pingBudgets.push(ipcBudget.timeoutMs);
        // Protocol 99 makes attach stop right after it reads the lease reply.
        const result = lease ? { protocolVersion: 99 } : { ok: true };
        setTimeout(
          () => socket.writable && socket.write(`${JSON.stringify({ id, result })}\n`),
          lease ? LEASE_DELAY_MS : pingDelay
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

test('health ping uses the daemon timeout setting and defaults to 30 seconds', async () => {
  const pingBudgets: number[] = [];
  const session = await startSlowDaemon(100, pingBudgets);
  await expect(attach(session, '25')).rejects.toThrow(/unavailable|no longer valid/);
  await expect(attach(session, '5000')).rejects.toThrow('protocol version 2 is required');
  await expect(attach(session)).rejects.toThrow('timed out after 1000ms');
  expect(pingBudgets).toEqual([25, 5000, 30000]);
});

test('invalid daemon timeout is reported before health checking', async () => {
  const pingBudgets: number[] = [];
  const session = await startSlowDaemon(0, pingBudgets);
  await expect(attach({ ...session, transport: { mode: 'daemon' } }, 'bad')).rejects.toThrow(
    'BROWSER_PILOT_DAEMON_TIMEOUT_MS must be a positive integer'
  );
  expect(pingBudgets).toEqual([]);
});

test('a daemon that cannot start reports why', async () => {
  const result = await runCLI(
    [
      'connect',
      '--provider',
      'generic',
      '--browser-url',
      'ws://127.0.0.1:1/devtools/browser/gone',
      '--name',
      'no-browser',
    ],
    { env: { BROWSER_PILOT_NO_DAEMON: undefined } }
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('Daemon exited during startup (1): Failed to connect to Chrome');
});
