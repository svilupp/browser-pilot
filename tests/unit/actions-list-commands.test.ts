import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSteps } from '../../src/actions/validate.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bp-list-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const bp = (...args: string[]) => run('src/cli/index.ts', ...args);

async function run(...args: string[]): Promise<string> {
  const proc = Bun.spawn(['bun', ...args], {
    env: { ...process.env, HOME: home, BROWSER_PILOT_NO_DOTENV: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ stderr, exitCode }).toEqual({ stderr: '', exitCode: 0 });
  return stdout;
}

test('bp actions documents exactly the actions the validator accepts', async () => {
  const { errors } = validateSteps([{ action: 'not-a-real-action' }]);
  const valid = errors[0]!.suggestion!.replace('Valid actions: ', '').split(', ');
  const help = await bp('actions');
  const documented = Array.from(help.matchAll(/"action":\s*"(\w+)"/g), (match) => match[1]!);

  expect(valid).toContain('click');
  expect([...new Set(documented)].sort()).toEqual(valid.sort());

  const examples = help.split('\n').filter((line) => /^ *\{"action":.*\}$/.test(line));
  expect(examples.length).toBeGreaterThan(valid.length);
  for (const example of examples) {
    expect({ example, errors: validateSteps([JSON.parse(example)]).errors }).toEqual({
      example,
      errors: [],
    });
  }
});

describe('bp list cleanup', () => {
  const HOUR = 60 * 60 * 1000;
  const DEAD = 'ws://127.0.0.1:1/devtools/browser/gone';

  async function save(id: string, idleHours: number, fields: Record<string, unknown> = {}) {
    const time = new Date(Date.now() - idleHours * HOUR).toISOString();
    const directory = join(home, '.browser-pilot', 'sessions');
    mkdirSync(join(directory, id), { recursive: true });
    await Bun.write(join(directory, id, 'log.jsonl'), '');
    await Bun.write(
      join(directory, `${id}.json`),
      JSON.stringify({
        id,
        provider: 'generic',
        wsUrl: DEAD,
        createdAt: time,
        lastActivity: time,
        currentUrl: 'about:blank',
        ...fields,
      })
    );
  }

  const listed = async () =>
    (JSON.parse(await bp('list', '--json')) as Array<{ id: string }>).map(({ id }) => id).sort();
  const onDisk = (id: string) =>
    ['.json', '/log.jsonl'].map((suffix) =>
      existsSync(join(home, '.browser-pilot', 'sessions', `${id}${suffix}`))
    );

  test('removes records and logs only after two idle days', async () => {
    await save('older', 49);
    await save('newer', 47);

    expect(await listed()).toEqual(['newer']);
    expect(onDisk('older')).toEqual([false, false]);
    expect(onDisk('newer')).toEqual([true, true]);
  });

  test('keeps idle sessions whose browser is still running', async () => {
    const chrome = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      // The whole address: a local probe must not carry the session's token.
      fetch: (request) =>
        request.url.endsWith('/json/version')
          ? Response.json({
              webSocketDebuggerUrl: `ws://${request.headers.get('host')}/devtools/browser/current`,
            })
          : new Response(null, { status: 500 }),
    });
    const chromeWithoutDiscovery = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(null, { status: 404 }),
    });
    try {
      await save('same-browser', 72, {
        wsUrl: `ws://127.0.0.1:${chrome.port}/devtools/browser/current`,
      });
      await save('restarted-browser', 72, {
        wsUrl: `ws://127.0.0.1:${chrome.port}/devtools/browser/previous?token=secret`,
      });
      await save('no-discovery', 72, {
        wsUrl: `ws://127.0.0.1:${chromeWithoutDiscovery.port}/devtools/browser/any`,
      });

      expect(await listed()).toEqual(['no-discovery', 'same-browser']);
      expect(onDisk('restarted-browser')).toEqual([false, false]);
    } finally {
      await Promise.all([chrome.stop(true), chromeWithoutDiscovery.stop(true)]);
    }
  });

  test('keeps idle sessions when the probe is inconclusive', async () => {
    const slow = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Promise<Response>(() => {}),
    });
    const notJson = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('?') });
    const noId = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/tab' }),
    });
    const reset = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => reset.listen(0, '127.0.0.1', resolve));
    const { port } = reset.address() as { port: number };
    try {
      await save('slow', 72, { wsUrl: `ws://127.0.0.1:${slow.port}/devtools/browser/a` });
      await save('not-json', 72, { wsUrl: `ws://127.0.0.1:${notJson.port}/devtools/browser/a` });
      await save('reset', 72, { wsUrl: `ws://127.0.0.1:${port}/devtools/browser/a` });
      await save('local-path', 72, { wsUrl: `ws://127.0.0.1:${notJson.port}/custom` });
      await save('dead-local-path', 72, { wsUrl: 'ws://127.0.0.1:1/custom' });
      await save('no-browser-id', 72, { wsUrl: `ws://127.0.0.1:${noId.port}/devtools/browser/a` });
      await save('offline', 72, { wsUrl: 'ws://browser.invalid/devtools/browser/a' });

      expect(await listed()).toEqual([
        'local-path',
        'no-browser-id',
        'not-json',
        'offline',
        'reset',
        'slow',
      ]);
    } finally {
      await Promise.all([slow.stop(true), notJson.stop(true), noId.stop(true)]);
      await new Promise((resolve) => reset.close(resolve));
    }
  });

  test('keeps a session that another command uses while the list runs', async () => {
    let wsUrl = '';
    const trace = join(home, '.browser-pilot', 'sessions', 'in-use', 'trace-capture.json');
    const running = {
      schemaVersion: 1,
      captureId: 'capture',
      sessionId: 'in-use',
      pid: process.pid,
      status: 'running',
      stopPath: join(home, 'trace-capture.stop'),
    };
    const chrome = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async () => {
        await save('in-use', 0, { wsUrl, createdAt: '2026-01-01T00:00:00.000Z' });
        await Bun.write(trace, JSON.stringify(running));
        return Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/other' });
      },
    });
    try {
      wsUrl = `ws://127.0.0.1:${chrome.port}/devtools/browser/mine`;
      await save('in-use', 72, { wsUrl, createdAt: '2026-01-01T00:00:00.000Z' });

      expect(await listed()).toEqual(['in-use']);
      expect(onDisk('in-use')).toEqual([true, true]);
      expect(await Bun.file(trace).json()).toEqual(running);
    } finally {
      await chrome.stop(true);
    }
  });

  test.each([
    ['used', { lastActivity: new Date().toISOString() }],
    ['pinned to another tab', { targetId: 'tab' }],
  ])('keeps a session that is %s while cleanup waits for its record lock', async (_name, change) => {
    await save('raced', 72);
    const record = join(home, '.browser-pilot', 'sessions', 'raced.json');
    // Update the record at the last moment before cleanup gets the lock.
    const output = await run(
      '-e',
      `const { mock } = await import('bun:test');
      const { readFileSync, writeFileSync } = await import('node:fs');
      const files = { ...(await import('node:fs/promises')) };
      const record = ${JSON.stringify(record)};
      await mock.module('node:fs/promises', () => ({
        ...files,
        link: (from, to) => {
          if (to === record + '.lock') {
            const session = JSON.parse(readFileSync(record, 'utf8'));
            writeFileSync(record, JSON.stringify({ ...session, ...${JSON.stringify(change)} }));
          }
          return files.link(from, to);
        },
      }));
      const { listCommand } = await import('./src/cli/commands/list.ts');
      await listCommand([], { format: 'json' });`
    );

    expect(JSON.parse(output)).toMatchObject([{ id: 'raced' }]);
    expect(await Bun.file(record).json()).toMatchObject(change);
    expect(onDisk('raced')).toEqual([true, true]);
  });

  test('keeps idle sessions whose daemon still has a control socket', async () => {
    const socketPath = join(home, 'daemon.sock');
    // It accepts and drops connections, like a daemon that cannot confirm it is idle.
    const daemon = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
    const startedAt = new Date().toISOString();
    try {
      await save('daemon', 72, { daemon: { pid: process.pid, socketPath, startedAt } });
      await save('registered', 72, { transport: { mode: 'daemon', daemonId: 'shared' } });
      await Bun.write(
        join(home, '.browser-pilot', 'daemons', 'shared.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'shared',
          connectionKey: 'generic:test',
          endpointFingerprint: 'test',
          pid: process.pid,
          socketPath,
          startedAt,
        })
      );
      // The pid was reused by a process that is not a daemon.
      await save('reused-pid', 72, {
        daemon: { pid: process.pid, socketPath: join(home, 'gone.sock'), startedAt },
      });

      expect(await listed()).toEqual(['daemon', 'registered']);
    } finally {
      await new Promise((resolve) => daemon.close(resolve));
    }
  });

  test('help mentions the cleanup', async () => {
    expect(await bp('list', '--help')).toContain('more than 2\ndays');
  });
});
