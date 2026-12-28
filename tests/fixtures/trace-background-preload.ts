import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as files from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as attach from '../../src/cli/attach.ts';
import { parseJsonRecord } from '../../src/utils/json.ts';

const actor = process.env['TRACE_FIXTURE_ACTOR'];
const home = process.env['TRACE_FIXTURE_HOME'];
assert.ok(actor && home && homedir() === home);
const marker = (name: string) => join(home, `${actor}.${name}`);
const lockDir = join(home, '.browser-pilot', 'trace-locks');
const isTraceLock = (path: unknown, suffix: string): path is string =>
  typeof path === 'string' && dirname(path) === lockDir && path.endsWith(suffix);
const worker = process.argv.includes('--background-worker');
const hold = process.env['TRACE_FIXTURE_HOLD'];
const sessionDir = join(home, '.browser-pilot', 'sessions');
const registryDir = join(home, '.browser-pilot', 'daemons');
const sessionLock = join(sessionDir, 'work.json.lock');
const blockedRollback = hold === 'rollback' && process.argv.includes('connect');
const holdSocketClose = hold === 'legacy-shutdown' && process.argv[1]?.endsWith('/daemon/index.ts');
const startupTimeoutMs = 1800;

function holdFilesystem(name: string, value = ''): void {
  fs.writeFileSync(marker(name), value);
  const deadline = Date.now() + 60_000;
  while (!fs.existsSync(marker('resume'))) {
    assert.ok(Date.now() < deadline, `Timed out holding ${name}`);
    Bun.sleepSync(10);
  }
}

if (!worker) {
  const rename = fs.renameSync;
  const read = fs.readFileSync;
  if (hold === 'publish' || hold === 'register' || hold === 'read-stop' || hold === 'reservation') {
    await mock.module('node:fs', () => ({
      ...fs,
      readFileSync(...args: Parameters<typeof read>) {
        const content = read(...args);
        if (
          hold === 'read-stop' &&
          typeof args[0] === 'string' &&
          args[0].endsWith('/trace-capture.json') &&
          typeof content === 'string' &&
          parseJsonRecord(content)['status'] === 'stopping'
        ) {
          holdFilesystem('reading-stop');
        }
        return content;
      },
      renameSync(from: string, to: string) {
        if (to.endsWith('/trace-capture.json')) {
          const next = parseJsonRecord(fs.readFileSync(from, 'utf8'));
          if (next['status'] === 'starting') {
            if (hold === 'publish' && next['pid'] === 0) holdFilesystem('publishing');
            const pid = next['pid'];
            if (hold === 'register' && typeof pid === 'number' && pid > 0) {
              holdFilesystem('registering', String(pid));
            }
            if (hold === 'reservation' && pid === 0) {
              rename(from, to);
              holdFilesystem('reserved');
              return;
            }
          }
        }
        rename(from, to);
      },
    }));
  }
  const open = files.open;
  const link = files.link;
  const unlink = files.unlink;
  const readdir = files.readdir;
  const readFile = files.readFile;
  let snapshotTaken = false;
  await mock.module('node:fs/promises', () => ({
    ...files,
    async open(...args: Parameters<typeof open>) {
      const handle = await open(...args);
      const [path, flags] = args;
      if (hold === 'owner-file' && flags === 'wx' && isTraceLock(path, '.tmp')) {
        fs.utimesSync(path, 0, 0);
        holdFilesystem('writing-owner');
      }
      return handle;
    },
    async link(...args: Parameters<typeof link>) {
      const [, destination] = args;
      if (destination === sessionLock) {
        if (hold === 'session-delete') holdFilesystem('before-session-delete');
        if (blockedRollback && fs.existsSync(marker('attach-failed'))) holdFilesystem('rollback');
      }
      try {
        await link(...args);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          if (isTraceLock(destination, '.lock')) {
            fs.writeFileSync(marker('contended'), '');
          }
          if (isTraceLock(destination, '.lock.reclaim')) {
            fs.writeFileSync(marker('reclaim-contended'), '');
          }
          if (
            hold === 'registry-contended' &&
            typeof destination === 'string' &&
            dirname(destination) === registryDir &&
            destination.endsWith('.lock')
          ) {
            fs.writeFileSync(marker('registry-contended'), '');
          }
        }
        throw error;
      }
    },
    async unlink(path: Parameters<typeof unlink>[0]) {
      if (hold === 'reclaim' && isTraceLock(path, '.lock')) {
        holdFilesystem('reclaiming');
      }
      if (holdSocketClose && typeof path === 'string' && path.endsWith('.sock')) {
        holdFilesystem('socket-unlink', path);
        try {
          return await unlink(path);
        } finally {
          fs.writeFileSync(marker('socket-unlinked'), '');
        }
      }
      return unlink(path);
    },
    async readdir(...args: Parameters<typeof readdir>) {
      const entries = await readdir(...args);
      if (hold === 'registry-snapshot' && !snapshotTaken && args[0] === sessionDir) {
        snapshotTaken = true;
        holdFilesystem('registry-snapshot');
      }
      return entries;
    },
    async readFile(...args: Parameters<typeof readFile>) {
      const content = await readFile(...args);
      if (
        hold === 'sweep-owner' &&
        args[0] === join(registryDir, 'race.lock') &&
        typeof content === 'string' &&
        parseJsonRecord(content)['token'] === 'abandoned'
      ) {
        holdFilesystem('stale-owner-read');
      }
      return content;
    },
  }));
  if (hold === 'stop-wait') {
    const control = await import('../../src/daemon/control.ts');
    const reserve = control.reserveDaemonClose;
    await mock.module('../../src/daemon/control.ts', () => ({
      ...control,
      async reserveDaemonClose(...args: Parameters<typeof reserve>) {
        const reservation = await reserve(...args);
        return {
          ...reservation,
          shutdown(...request: Parameters<typeof reservation.shutdown>) {
            const stopped = reservation.shutdown(...request);
            holdFilesystem('stop-wait');
            return stopped;
          },
        };
      },
    }));
  }
  if (hold === 'stop-refused') {
    const control = await import('../../src/daemon/control.ts');
    await mock.module('../../src/daemon/control.ts', () => ({
      ...control,
      reserveDaemonClose: async () => ({
        shutdown: async () => {
          throw new Error('Daemon did not stop');
        },
        close: async () => {},
      }),
    }));
  }
  if (hold === 'legacy-endpoint' || hold === 'legacy-shutdown') {
    const webSocketDebuggerUrl = fs.readFileSync(marker('legacy-endpoint'), 'utf8');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, options?: RequestInit) =>
      input === 'http://localhost:9222/json/version'
        ? Promise.resolve(Response.json({ webSocketDebuggerUrl }))
        : originalFetch(input, options)) as typeof fetch;
  }
  if (hold === 'cookie-rollback' && process.argv.includes('connect')) {
    const cookieState = await import('../../src/auth/cookie-state.ts');
    const restore = cookieState.restoreCookieState;
    await mock.module('../../src/auth/cookie-state.ts', () => ({
      ...cookieState,
      async restoreCookieState(...args: Parameters<typeof restore>) {
        try {
          return await restore(...args);
        } catch (error) {
          holdFilesystem('cookie-rollback');
          throw error;
        }
      },
    }));
  }
  if (hold === 'provider-release') {
    process.env['BROWSERBASE_API_KEY'] = 'fixture-key';
    globalThis.fetch = ((input: string | URL | Request, options?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, 'https://api.browserbase.com/v1/sessions/remote');
      if (options?.method === 'POST') {
        const state = parseJsonRecord(
          fs.readFileSync(join(sessionDir, 'work', 'trace-capture.json'), 'utf8')
        );
        fs.writeFileSync(
          marker('provider-release'),
          JSON.stringify({
            status: state['status'],
            drained: fs.existsSync(join(home, 'first.disconnected')),
          })
        );
      }
      return Promise.resolve(
        Response.json({ id: 'remote', projectId: 'project', status: 'COMPLETED' })
      );
    }) as typeof fetch;
  }
} else {
  fs.writeFileSync(marker('worker-pid'), String(process.pid));
  process.once('exit', () => fs.writeFileSync(marker('worker-exited'), ''));
  if (hold === 'startup-timeout') {
    const link = files.link;
    await mock.module('node:fs/promises', () => ({
      ...files,
      async link(...args: Parameters<typeof link>) {
        try {
          await link(...args);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST' && isTraceLock(args[1], '.lock')) {
            fs.writeFileSync(marker('publication-blocked'), '');
          }
          throw error;
        }
      },
    }));
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay !== startupTimeoutMs) return schedule(callback, delay, ...args);
      const timer = setInterval(() => {
        if (!fs.existsSync(marker('fire-timeout'))) return;
        clearInterval(timer);
        callback();
        fs.writeFileSync(marker('timeout-fired'), '');
      }, 10);
      return timer;
    }) as typeof setTimeout;
  }
  if (hold === 'append' || hold === 'pending') {
    const append = fs.appendFileSync;
    const rename = fs.renameSync;
    await mock.module('node:fs', () => ({
      ...fs,
      appendFileSync(...args: Parameters<typeof append>) {
        if (hold === 'append' && typeof args[0] === 'string' && args[0].endsWith('/trace.jsonl'))
          holdFilesystem('appending');
        append(...args);
      },
      renameSync(from: string, to: string) {
        if (hold === 'pending' && to.endsWith('/trace-capture.json')) {
          const next = parseJsonRecord(fs.readFileSync(from, 'utf8'));
          if (typeof next['error'] === 'string' && next['error'].startsWith('cleanup_pending')) {
            fs.writeFileSync(marker('pending-write-failed'), '');
            throw new Error('Fixture blocked cleanup status publication');
          }
        }
        rename(from, to);
      },
    }));
  }
  if (hold === 'pending') {
    const passive = await import('../../src/trace/passive-connection.ts');
    const createConnection = passive.createPassiveTraceConnection;
    await mock.module('../../src/trace/passive-connection.ts', () => ({
      ...passive,
      async createPassiveTraceConnection(options: Parameters<typeof createConnection>[0]) {
        const connection = await createConnection(options);
        let pending = true;
        return {
          ...connection,
          async cleanup(stop: Parameters<typeof connection.cleanup>[0]) {
            if (pending) {
              pending = false;
              throw new passive.TraceCleanupPendingError();
            }
            await connection.cleanup(stop);
          },
        };
      },
    }));
  }
}

// The fixture controls filesystem interleavings and supplies the collector's CDP attachment.
const realAttach = { ...attach };
await mock.module('../../src/cli/attach.ts', () => ({
  ...realAttach,
  attachSession(...[session, ...options]: Parameters<typeof realAttach.attachSession>) {
    if (blockedRollback) {
      fs.writeFileSync(marker('attach-failed'), '');
      throw new Error('Fixture attachment failed after bootstrap');
    }
    if (!worker) return realAttach.attachSession(session, ...options);
    fs.writeFileSync(marker('attached'), '');
    const calls = new Set([
      'Runtime.enable',
      'Page.enable',
      'Network.enable',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Runtime.evaluate',
      'Page.removeScriptToEvaluateOnNewDocument',
      'Runtime.removeBinding',
    ]);
    const cdp = Object.assign(new EventEmitter(), {
      async send(method: string) {
        assert.ok(calls.has(method), `Unexpected CDP method ${method}`);
        const installing =
          (hold === 'install' || hold === 'startup-timeout') && method === 'Runtime.addBinding';
        const cleaning =
          (hold === 'publish' || hold === 'startup-timeout') &&
          method === 'Page.removeScriptToEvaluateOnNewDocument';
        if (hold === 'late-event' && method === 'Page.removeScriptToEvaluateOnNewDocument') {
          cdp.emit('Runtime.consoleAPICalled', {
            type: 'error',
            args: [{ type: 'string', value: 'sent before cleanup' }],
          });
        }
        if (hold === 'fail-drain' && method === 'Page.removeScriptToEvaluateOnNewDocument') {
          throw new Error('Fixture target closed during trace cleanup');
        }
        if (installing || cleaning) {
          fs.writeFileSync(marker(installing ? 'installing' : 'cleaning'), '');
          const resumePath = marker(installing ? 'resume' : 'resume-cleanup');
          const deadline = Date.now() + 60_000;
          while (!fs.existsSync(resumePath)) {
            assert.ok(Date.now() < deadline, `Timed out holding ${method}`);
            await Bun.sleep(10);
          }
        }
        return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: actor } : {};
      },
    });
    let delivered = '';
    const timer = setInterval(() => {
      const path = marker('emit');
      if (!fs.existsSync(path)) return;
      const next = fs.readFileSync(path, 'utf8');
      if (!next || next === delivered) return;
      delivered = next;
      const replacementPath = marker('replacement');
      if (hold === 'replace' && fs.existsSync(replacementPath)) {
        const dir = join(home, '.browser-pilot', 'sessions', session.id);
        const replacement = parseJsonRecord(fs.readFileSync(replacementPath, 'utf8'));
        const captureId = replacement['captureId'];
        assert.ok(typeof captureId === 'string');
        fs.writeFileSync(join(dir, 'trace-capture.stop'), `${captureId}\n`);
        fs.renameSync(replacementPath, join(dir, 'trace-capture.json'));
      }
      cdp.emit('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: next }],
      });
      fs.writeFileSync(marker('delivered'), next);
    }, 10);
    return Promise.resolve({
      viaDaemon: false,
      page: { cdpClient: cdp, targetId: 'page' },
      browser: {
        disconnect() {
          clearInterval(timer);
          assert.deepEqual(cdp.eventNames(), []);
          fs.writeFileSync(marker('disconnected'), '');
          return Promise.resolve();
        },
      },
    });
  },
}));
