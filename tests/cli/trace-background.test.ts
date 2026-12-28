import { expect, test } from 'bun:test';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { CookieState } from '../../src/auth/types.ts';
import type { SessionData } from '../../src/cli/session.ts';
import { resolveChromeUserDataDirs } from '../../src/providers/local-discovery.ts';
import { acquireFileLock } from '../../src/runtime/file-lock.ts';
import { isRecord, parseJsonRecord } from '../../src/utils/json.ts';
import { createTestHarness, destroyHarness } from '../utils/harness.ts';

const checkout = join(import.meta.dir, '../..');

function traceFixture(home: string) {
  const children: Array<{ kill: () => void; exited: Promise<number> }> = [];
  const stateDir = join(home, '.browser-pilot');
  const sessionDir = join(stateDir, 'sessions');
  const path = (file: string, session = 'work') => join(sessionDir, session, file);
  const sessionPath = (id = 'work') => join(sessionDir, `${id}.json`);
  const lockPath = (id = 'work') => join(stateDir, 'trace-locks', `${id}.lock`);
  const registryPath = (file: string) => join(stateDir, 'daemons', file);
  const sessionRecord = (id = 'work') => parseJsonRecord(readFileSync(sessionPath(id), 'utf8'));
  function daemonRecord(id = 'work') {
    const { daemon, transport } = sessionRecord(id);
    if (
      !isRecord(daemon) ||
      typeof daemon['pid'] !== 'number' ||
      typeof daemon['socketPath'] !== 'string' ||
      typeof daemon['heartbeatPath'] !== 'string' ||
      !isRecord(transport) ||
      typeof transport['daemonId'] !== 'string'
    ) {
      throw new Error(`Expected a registered daemon for ${id}`);
    }
    return {
      id: transport['daemonId'],
      pid: daemon['pid'],
      socketPath: daemon['socketPath'],
      heartbeatPath: daemon['heartbeatPath'],
    };
  }
  function saveSession(id = 'work', overrides: Partial<SessionData> = {}) {
    mkdirSync(sessionDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        id,
        incarnation: crypto.randomUUID(),
        provider: 'generic',
        wsUrl: 'ws://127.0.0.1:1',
        transport: { mode: 'direct', reason: 'flag' },
        createdAt: now,
        lastActivity: now,
        currentUrl: 'about:blank',
        ...overrides,
      })
    );
  }
  function registerOrphanedRuntime() {
    const registry = join(stateDir, 'daemons');
    mkdirSync(registry, { recursive: true });
    writeFileSync(
      join(registry, 'fixture.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'fixture',
        connectionKey: 'fixture',
        endpointFingerprint: 'fixture',
        pid: 2147483647,
        socketPath: path('daemon.sock'),
        startedAt: new Date().toISOString(),
      })
    );
  }
  saveSession();
  const sidecar = (session?: string) =>
    parseJsonRecord(readFileSync(path('trace-capture.json', session), 'utf8'));
  const marker = (actor: string, name: string) => join(home, `${actor}.${name}`);
  const resume = (actor: string) => writeFileSync(marker(actor, 'resume'), '');
  async function waitFor(check: () => boolean, description: string) {
    const deadline = Date.now() + 30_000;
    while (!check()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
      await Bun.sleep(10);
    }
  }
  const waitForMarker = (actor: string, name: string) =>
    waitFor(() => existsSync(marker(actor, name)), `${actor} ${name}`);

  function cli(
    actor: string,
    command: 'start' | 'stop' | 'status',
    session = 'work',
    hold?: string
  ) {
    const args = ['trace', command, '-s', session, '--json'];
    if (command === 'start') args.push('--background', '--timeout', '12000');
    return run(actor, args, hold);
  }

  function run(actor: string, args: string[], hold?: string) {
    const proc = Bun.spawn([process.execPath, '--no-env-file', 'src/cli/index.ts', ...args], {
      cwd: checkout,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CHROME_CONFIG_HOME: join(home, '.config'),
        BUN_OPTIONS: '--preload=./tests/fixtures/trace-background-preload.ts',
        BROWSER_PILOT_NO_DOTENV: '1',
        BROWSER_PILOT_NO_DAEMON: undefined,
        TRACE_FIXTURE_HOME: home,
        TRACE_FIXTURE_ACTOR: actor,
        TRACE_FIXTURE_HOLD: hold,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    children.push({
      kill: () => {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      },
      exited: proc.exited,
    });
    const result = Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]).then(([code, stdout, stderr]) => ({ code, stdout, stderr }));
    return { result, kill: () => proc.kill('SIGKILL') };
  }

  async function close() {
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exited));
    for (const file of readdirSync(home)) {
      if (!file.endsWith('.worker-pid')) continue;
      const actor = file.slice(0, -'.worker-pid'.length);
      if (existsSync(marker(actor, 'worker-exited'))) continue;
      const pid = Number(readFileSync(join(home, file), 'utf8'));
      if (!pid) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The detached worker may already have exited.
      }
    }
    rmSync(home, { recursive: true, force: true });
  }
  return {
    home,
    cli,
    run,
    close,
    path,
    sessionPath,
    lockPath,
    registryPath,
    sessionRecord,
    daemonRecord,
    saveSession,
    registerOrphanedRuntime,
    marker,
    sidecar,
    resume,
    waitFor,
    waitForMarker,
  };
}

async function withFixture(
  run: (fixture: ReturnType<typeof traceFixture>) => Promise<void>,
  homeRoot = tmpdir()
) {
  const fixture = traceFixture(mkdtempSync(join(homeRoot, 'bt-')));
  try {
    await run(fixture);
  } finally {
    await fixture.close();
  }
}

function json(result: { code: number; stdout: string; stderr: string }) {
  expect(result.code, result.stderr).toBe(0);
  return parseJsonRecord(result.stdout);
}

test('a delayed registry sweep preserves a replacement lock', async () => {
  await withFixture(async (fixture) => {
    const lock = fixture.registryPath('race.lock');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: 99_999_999, token: 'abandoned' }));
    const sweep = fixture.run('sweep', ['clean', '--json'], 'sweep-owner');
    await fixture.waitForMarker('sweep', 'stale-owner-read');

    const release = await acquireFileLock(lock);
    try {
      const replacement = readFileSync(lock, 'utf8');
      fixture.resume('sweep');
      json(await sweep.result);
      expect(existsSync(lock) && readFileSync(lock, 'utf8')).toBe(replacement);
    } finally {
      await release();
    }
  });
}, 90000);

test('clean holds the registry lock until the session record and runtime are deleted', async () => {
  const harness = await createTestHarness();
  try {
    await withFixture(async (fixture) => {
      rmSync(fixture.sessionPath());
      json(
        await fixture.run('connect', [
          'connect',
          '--name',
          'work',
          '--browser-url',
          harness.browser.wsUrl,
          '--json',
        ]).result
      );
      const { id } = fixture.daemonRecord();
      const clean = fixture.run('clean', ['clean', '--all', '--force', '--json'], 'session-delete');
      await fixture.waitForMarker('clean', 'before-session-delete');

      const resume = fixture.run(
        'resume',
        ['connect', '--resume', 'work', '--json'],
        'registry-contended'
      );
      await Promise.race([
        fixture.waitForMarker('resume', 'registry-contended'),
        resume.result.then(({ code, stderr }) => {
          throw new Error(`Resume completed before deletion with code ${code}: ${stderr}`);
        }),
      ]);
      expect(existsSync(fixture.registryPath(`${id}.lock`))).toBe(true);
      fixture.resume('clean');
      expect(json(await clean.result)).toMatchObject({ cleaned: 1, sessions: ['work'] });
      const refused = await resume.result;
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('Session not found: work');
      expect(existsSync(fixture.sessionPath())).toBe(false);
    });
  } finally {
    await destroyHarness(harness);
  }
}, 180000);

async function checkCleanupDuringRebind(pauseShutdown: boolean): Promise<void> {
  const original = await createTestHarness();
  try {
    const replacement = await createTestHarness();
    try {
      await withFixture(async (fixture) => {
        rmSync(fixture.sessionPath());
        writeFileSync(fixture.marker('original', 'legacy-endpoint'), original.browser.wsUrl);
        expect(
          json(
            await fixture.run(
              'original',
              ['connect', '--name', 'work', '--json'],
              pauseShutdown ? 'legacy-shutdown' : 'legacy-endpoint'
            ).result
          )
        ).toMatchObject({
          connectionSource: 'json-version',
        });
        const oldDaemon = fixture.daemonRecord();
        expect(dirname(oldDaemon.socketPath)).toBe(dirname(fixture.path('daemon.sock')));
        const oldIncarnation = fixture.sessionRecord()['incarnation'];
        const diagnostic = fixture.path('cleanup-evidence');
        writeFileSync(diagnostic, 'retain the original data');

        const clean = fixture.run(
          'clean',
          ['clean', '--all', '--force', '--json'],
          pauseShutdown ? 'stop-wait' : 'session-delete'
        );
        if (pauseShutdown) {
          await fixture.waitForMarker('clean', 'stop-wait');
          await fixture.waitForMarker('original', 'socket-unlink');
          expect(readFileSync(fixture.marker('original', 'socket-unlink'), 'utf8')).toBe(
            oldDaemon.socketPath
          );
        } else {
          await fixture.waitForMarker('clean', 'before-session-delete');
        }
        expect(existsSync(fixture.registryPath(`${oldDaemon.id}.lock`))).toBe(true);

        const { stable: profile } = resolveChromeUserDataDirs({
          homeDir: fixture.home,
          env: { CHROME_CONFIG_HOME: join(fixture.home, '.config') },
        });
        mkdirSync(profile, { recursive: true });
        const endpoint = new URL(replacement.browser.wsUrl);
        writeFileSync(
          join(profile, 'DevToolsActivePort'),
          `${endpoint.port}\n${endpoint.pathname}\n`
        );
        // Recovery publishes the daemon before trying the original Chrome's pinned page target.
        const recovery = await fixture.run('resume', ['connect', '--resume', 'work', '--json'])
          .result;
        if (recovery.code !== 0) {
          expect(recovery.stderr).toContain('The persisted session target is no longer attached');
        }
        const rebound = fixture.daemonRecord();
        expect(rebound.id).not.toBe(oldDaemon.id);
        expect(fixture.sessionRecord()['incarnation']).toBe(oldIncarnation);
        json(await fixture.run('alias', ['connect', '--name', 'alias', '--json']).result);
        expect(fixture.daemonRecord('alias').pid).toBe(rebound.pid);
        const trace = json(await fixture.cli('trace', 'start', 'alias').result);

        if (pauseShutdown) {
          expect(existsSync(rebound.socketPath)).toBe(true);
          fixture.resume('original');
          await fixture.waitForMarker('original', 'socket-unlinked');
          expect(existsSync(rebound.socketPath)).toBe(true);
          expect(rebound.socketPath).not.toBe(oldDaemon.socketPath);
          expect(existsSync(oldDaemon.socketPath)).toBe(false);
        }
        fixture.resume('clean');
        const deferred = await clean.result;
        expect(existsSync(rebound.socketPath)).toBe(true);
        expect(existsSync(rebound.heartbeatPath)).toBe(true);
        expect(readFileSync(diagnostic, 'utf8')).toBe('retain the original data');
        expect(fixture.daemonRecord()).toEqual(rebound);
        expect(deferred.code).toBe(1);
        expect(parseJsonRecord(deferred.stdout)).toMatchObject({
          cleaned: 0,
          retained: [
            {
              sessionId: 'work',
              error: pauseShutdown
                ? expect.stringMatching(/runtime changed during cleanup|did not stop/)
                : 'Session "work" runtime changed during cleanup',
            },
          ],
        });
        expect(
          json(await fixture.run('alias-resume', ['connect', '--resume', 'alias', '--json']).result)
        ).toMatchObject({
          resumed: true,
          daemon: { pid: rebound.pid },
        });
        expect(json(await fixture.cli('stop', 'stop', 'alias').result)).toMatchObject({
          status: 'stopped',
          captureId: trace['captureId'],
        });
        json(await fixture.run('teardown', ['clean', '--all', '--force', '--json']).result);
      }, '/tmp'); // A longer HOME moves the socket out of the session directory.
    } finally {
      await destroyHarness(replacement);
    }
  } finally {
    await destroyHarness(original);
  }
}

test(
  'clean retains a daemon rebound under a different registry lock before file deletion',
  () => checkCleanupDuringRebind(false),
  30000
);

test(
  'old socket shutdown preserves a live replacement daemon',
  () => checkCleanupDuringRebind(true),
  30000
);

test('clean removes a dead unreferenced daemon’s socket and heartbeat', async () => {
  await withFixture(async (fixture) => {
    const id = 'dead-runtime';
    const instance = 'deadabcdefghijklmnopqr';
    const socketPath = fixture.path(`bp-${instance}.sock`);
    const heartbeatPath = fixture.path(`daemon-${instance}.heartbeat`);
    mkdirSync(dirname(socketPath), { recursive: true });
    mkdirSync(dirname(fixture.registryPath(`${id}.json`)), { recursive: true });
    writeFileSync(socketPath, 'stale socket');
    writeFileSync(heartbeatPath, 'stale heartbeat');
    writeFileSync(
      fixture.registryPath(`${id}.json`),
      JSON.stringify({
        schemaVersion: 1,
        id,
        connectionKey: id,
        endpointFingerprint: id,
        pid: 2_147_483_647,
        socketPath,
        heartbeatPath,
        startedAt: new Date().toISOString(),
      })
    );

    expect(json(await fixture.run('clean', ['clean', '--json']).result)).toMatchObject({
      cleaned: 0,
      daemons: [id],
    });
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(heartbeatPath)).toBe(false);
    expect(existsSync(fixture.registryPath(`${id}.json`))).toBe(false);
  });
});

test('clean removes a dead referenced daemon’s socket outside the session directory', async () => {
  await withFixture(async (fixture) => {
    const id = 'dead-external';
    const instance = crypto.randomUUID().replaceAll('-', '').slice(0, 22);
    const socketPath = join(tmpdir(), `bp-${instance}.sock`);
    const heartbeatPath = fixture.path(`daemon-${instance}.heartbeat`);
    const pid = 2_147_483_647;
    mkdirSync(dirname(heartbeatPath), { recursive: true });
    mkdirSync(dirname(fixture.registryPath(`${id}.json`)), { recursive: true });
    try {
      writeFileSync(socketPath, 'stale socket');
      writeFileSync(heartbeatPath, 'stale heartbeat');
      fixture.saveSession('work', {
        transport: { mode: 'daemon', daemonId: id },
        daemon: { pid, socketPath, heartbeatPath, startedAt: new Date().toISOString() },
      });
      writeFileSync(
        fixture.registryPath(`${id}.json`),
        JSON.stringify({
          schemaVersion: 1,
          id,
          connectionKey: id,
          endpointFingerprint: id,
          pid,
          socketPath,
          heartbeatPath,
          startedAt: new Date().toISOString(),
        })
      );

      expect(
        json(await fixture.run('clean', ['clean', '--all', '--force', '--json']).result)
      ).toMatchObject({
        cleaned: 1,
        sessions: ['work'],
      });
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(heartbeatPath)).toBe(false);
      expect(existsSync(fixture.registryPath(`${id}.json`))).toBe(false);
    } finally {
      rmSync(socketPath, { force: true });
    }
  });
});

test('clean removes a dead session daemon’s external socket without a registry record', async () => {
  await withFixture(async (fixture) => {
    const instance = crypto.randomUUID().replaceAll('-', '').slice(0, 22);
    const socketPath = join(tmpdir(), `bp-${instance}.sock`);
    const heartbeatPath = fixture.path(`daemon-${instance}.heartbeat`);
    mkdirSync(dirname(heartbeatPath), { recursive: true });
    try {
      writeFileSync(socketPath, 'stale socket');
      writeFileSync(heartbeatPath, 'stale heartbeat');
      fixture.saveSession('work', {
        transport: { mode: 'daemon', daemonId: 'missing-descriptor' },
        daemon: {
          pid: 2_147_483_647,
          socketPath,
          heartbeatPath,
          startedAt: new Date().toISOString(),
        },
      });

      expect(
        json(await fixture.run('clean', ['clean', '--all', '--force', '--json']).result)
      ).toMatchObject({ cleaned: 1, sessions: ['work'] });
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(heartbeatPath)).toBe(false);
    } finally {
      rmSync(socketPath, { force: true });
    }
  });
});

test('clean preserves a live alias runtime in a reused session directory', async () => {
  await withFixture(async (fixture) => {
    const instance = 'aliasabcdefghijklmnopq';
    const socketPath = fixture.path(`bp-${instance}.sock`);
    const heartbeatPath = `${fixture.sessionPath()}.heartbeat`;
    mkdirSync(dirname(socketPath), { recursive: true });
    writeFileSync(socketPath, 'live alias socket');
    writeFileSync(heartbeatPath, 'live alias heartbeat');
    const aliasDir = join(fixture.home, 'runtime-alias');
    symlinkSync(relative(dirname(aliasDir), dirname(socketPath)), aliasDir, 'dir');
    fixture.saveSession('alias', {
      transport: { mode: 'daemon', daemonId: 'live-alias' },
      daemon: {
        pid: process.pid,
        socketPath: join(aliasDir, basename(socketPath)),
        heartbeatPath,
        startedAt: new Date().toISOString(),
      },
    });
    fixture.saveSession('work', { lastActivity: new Date(0).toISOString() });

    expect(
      json(await fixture.run('clean', ['clean', '--max-age', '1', '--json']).result)
    ).toMatchObject({
      cleaned: 1,
      sessions: ['work'],
    });
    expect(existsSync(socketPath)).toBe(true);
    expect(existsSync(heartbeatPath)).toBe(true);
    expect(existsSync(fixture.sessionPath('alias'))).toBe(true);
  });
});

test('close retains the session when its daemon does not stop', async () => {
  await withFixture(async (fixture) => {
    fixture.saveSession('work', {
      provider: 'browserbase',
      transport: { mode: 'daemon', daemonId: 'refused' },
      daemon: {
        pid: process.pid,
        socketPath: fixture.path('bp-refused.sock'),
        startedAt: new Date().toISOString(),
      },
    });
    const closed = await fixture.run(
      'close',
      ['close', 'work', '--force', '--json'],
      'stop-refused'
    ).result;
    expect(closed.code).not.toBe(0);
    expect(closed.stderr).toContain('did not stop');
    expect(existsSync(fixture.sessionPath())).toBe(true);
  });
});

test('a dead descriptor cannot remove a replacement daemon’s socket or heartbeat', async () => {
  const original = await createTestHarness();
  try {
    const replacement = await createTestHarness();
    try {
      await withFixture(async (fixture) => {
        rmSync(fixture.sessionPath());
        const connect = (actor: string, url: string) =>
          fixture.run(actor, ['connect', '--name', 'work', '--browser-url', url, '--json']);
        json(await connect('old', original.browser.wsUrl).result);
        const dead = fixture.daemonRecord();
        json(await fixture.run('close', ['close', 'work', '--json']).result);
        process.kill(dead.pid, 'SIGKILL');
        await fixture.waitFor(() => {
          try {
            process.kill(dead.pid, 0);
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH';
          }
        }, 'old daemon exit');
        expect(existsSync(fixture.registryPath(`${dead.id}.json`))).toBe(true);

        json(await connect('new', replacement.browser.wsUrl).result);
        const live = fixture.daemonRecord();
        expect(live.id).not.toBe(dead.id);
        const shadowId = 'stale-shared-paths';
        writeFileSync(
          fixture.registryPath(`${shadowId}.json`),
          JSON.stringify({
            schemaVersion: 1,
            id: shadowId,
            connectionKey: shadowId,
            endpointFingerprint: shadowId,
            pid: 2_147_483_647,
            socketPath: `${dirname(live.socketPath)}/./${basename(live.socketPath)}`,
            heartbeatPath: `${dirname(live.heartbeatPath)}/./${basename(live.heartbeatPath)}`,
            startedAt: new Date().toISOString(),
          })
        );
        const aliasSocketDir = join(fixture.home, 'socket-alias');
        const aliasHeartbeatDir = join(fixture.home, 'heartbeat-alias');
        symlinkSync(dirname(live.socketPath), aliasSocketDir, 'dir');
        symlinkSync(dirname(live.heartbeatPath), aliasHeartbeatDir, 'dir');
        const aliasedId = 'stale-aliased-paths';
        writeFileSync(
          fixture.registryPath(`${aliasedId}.json`),
          JSON.stringify({
            schemaVersion: 1,
            id: aliasedId,
            connectionKey: aliasedId,
            endpointFingerprint: aliasedId,
            pid: 2_147_483_647,
            socketPath: join(aliasSocketDir, basename(live.socketPath)),
            heartbeatPath: join(aliasHeartbeatDir, basename(live.heartbeatPath)),
            startedAt: new Date().toISOString(),
          })
        );
        const trace = json(await fixture.cli('trace', 'start').result);

        expect(json(await fixture.run('clean', ['clean', '--json']).result)).toMatchObject({
          cleaned: 0,
          daemons: expect.arrayContaining([dead.id, shadowId, aliasedId]),
        });
        expect(existsSync(live.socketPath)).toBe(true);
        expect(existsSync(live.heartbeatPath)).toBe(true);
        expect(
          json(await fixture.run('resume', ['connect', '--resume', 'work', '--json']).result)
        ).toMatchObject({
          resumed: true,
          daemon: { pid: live.pid },
        });
        expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
          status: 'stopped',
          captureId: trace['captureId'],
        });
        json(await fixture.run('teardown', ['clean', '--all', '--force', '--json']).result);
      });
    } finally {
      await destroyHarness(replacement);
    }
  } finally {
    await destroyHarness(original);
  }
}, 300000);

test('a failed daemon connect rolls back only its provisional session', async () => {
  const harness = await createTestHarness();
  try {
    await withFixture(async (fixture) => {
      rmSync(fixture.sessionPath());
      const args = ['connect', '--name', 'work', '--browser-url', harness.browser.wsUrl, '--json'];
      const failed = fixture.run('failed', args, 'rollback');
      await fixture.waitForMarker('failed', 'rollback');
      const oldIncarnation = fixture.sessionRecord()['incarnation'];

      json(await fixture.run('close', ['close', 'work', '--json']).result);
      json(await fixture.run('new', [...args, '--no-daemon']).result);
      const newIncarnation = fixture.sessionRecord()['incarnation'];
      expect(newIncarnation).not.toBe(oldIncarnation);
      const trace = json(await fixture.cli('trace', 'start').result);
      fixture.resume('failed');
      const refused = await failed.result;
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('Fixture attachment failed after bootstrap');
      expect(existsSync(fixture.sessionPath())).toBe(true);
      expect(fixture.sessionRecord()['incarnation']).toBe(newIncarnation);
      expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
        captureId: trace['captureId'],
        status: 'stopped',
      });
    });
  } finally {
    await destroyHarness(harness);
  }
}, 180000);

test('failed cookie restore rollback preserves a replacement session and its trace', async () => {
  const harness = await createTestHarness();
  try {
    await withFixture(async (fixture) => {
      rmSync(fixture.sessionPath());
      const ref = fixture.marker('failed', 'expired.json');
      const state: CookieState = {
        format: 'browser-pilot-cookie-auth',
        schemaVersion: 1,
        savedAt: new Date().toISOString(),
        sourceUrl: 'http://127.0.0.1/',
        cookies: [
          {
            name: 'auth',
            value: 'fixture',
            domain: '127.0.0.1',
            hostOnly: true,
            path: '/',
            secure: false,
            httpOnly: false,
            sameSite: null,
            expires: 1,
            priority: 'Medium',
            sourceScheme: 'NonSecure',
            sourcePort: 80,
          },
        ],
      };
      writeFileSync(ref, JSON.stringify(state));
      const args = ['connect', '--name', 'work', '--browser-url', harness.browser.wsUrl, '--json'];
      const failed = fixture.run('failed', [...args, '--auth', ref], 'cookie-rollback');
      await fixture.waitForMarker('failed', 'cookie-rollback');
      const oldIncarnation = fixture.sessionRecord()['incarnation'];

      const blocked = await fixture.run('close', ['close', 'work', '--json']).result;
      expect(blocked.code).not.toBe(0);
      expect(blocked.stderr).toContain('session_busy');
      expect(fixture.sessionRecord()['incarnation']).toBe(oldIncarnation);
      // Insert a replacement record to exercise the rollback's incarnation check.
      rmSync(fixture.sessionPath());
      json(await fixture.run('new', [...args, '--no-daemon']).result);
      const newIncarnation = fixture.sessionRecord()['incarnation'];
      expect(newIncarnation).not.toBe(oldIncarnation);
      const trace = json(await fixture.cli('trace', 'start').result);

      fixture.resume('failed');
      const refused = await failed.result;
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('All cookies in the snapshot have expired');
      expect(existsSync(fixture.sessionPath())).toBe(true);
      expect(fixture.sessionRecord()['incarnation']).toBe(newIncarnation);
      expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
        captureId: trace['captureId'],
        status: 'stopped',
      });
    });
  } finally {
    await destroyHarness(harness);
  }
}, 180000);

test('clean retains a failed requested drain and its Browserbase session', async () => {
  await withFixture(async (fixture) => {
    fixture.saveSession('work', {
      provider: 'browserbase',
      providerSessionId: 'remote',
      metadata: { projectId: 'project' },
    });
    const started = json(await fixture.cli('first', 'start', 'work', 'fail-drain').result);
    writeFileSync(fixture.marker('first', 'emit'), 'retained diagnostic');
    await fixture.waitForMarker('first', 'delivered');

    const result = await fixture.run('clean', ['clean', '--all', '--json'], 'provider-release')
      .result;
    expect(result.code).toBe(1);
    expect(parseJsonRecord(result.stdout)).toMatchObject({
      cleaned: 0,
      retained: [{ sessionId: 'work' }],
    });
    expect(result.stdout).toContain('Trace instrumentation cleanup is incomplete');
    expect(existsSync(fixture.marker('clean', 'provider-release'))).toBe(false);
    expect(existsSync(fixture.sessionPath())).toBe(true);
    expect(fixture.sidecar()).toMatchObject({ status: 'failed', captureId: started['captureId'] });
    expect(readFileSync(fixture.path('trace.jsonl'), 'utf8')).toContain('retained diagnostic');
  });
}, 90000);

test('startup never publishes running after its worker times out behind the trace lock', async () => {
  await withFixture(async (fixture) => {
    const start = fixture.run(
      'short',
      ['trace', 'start', '-s', 'work', '--background', '--timeout', '1800', '--json'],
      'startup-timeout'
    );
    await fixture.waitForMarker('short', 'installing');
    const release = await acquireFileLock(fixture.lockPath());
    try {
      fixture.resume('short');
      await fixture.waitForMarker('short', 'publication-blocked');
      writeFileSync(fixture.marker('short', 'fire-timeout'), '');
      await fixture.waitForMarker('short', 'timeout-fired');
    } finally {
      await release();
    }
    await fixture.waitForMarker('short', 'cleaning');
    try {
      expect(fixture.sidecar()['status']).not.toBe('running');
    } finally {
      writeFileSync(fixture.marker('short', 'resume-cleanup'), '');
    }
    expect((await start.result).code).toBe(1);
    expect(fixture.sidecar()).toMatchObject({ status: 'stopped', stopReason: 'timeout' });
  });
}, 90000);

test('close drains a paused writer before the session name can be reused with different case', async () => {
  await withFixture(async (fixture) => {
    rmSync(fixture.sessionPath());
    fixture.saveSession('Work');
    const original = json(await fixture.cli('old', 'start', 'Work', 'append').result);
    writeFileSync(fixture.marker('old', 'emit'), 'old writer');
    await fixture.waitForMarker('old', 'appending');

    const close = fixture.run('close', ['close', 'Work', '--json']);
    await fixture.waitFor(
      () =>
        !existsSync(fixture.sessionPath('Work')) ||
        fixture.sidecar('Work')['status'] === 'stopping',
      'close to request the old capture stop'
    );
    expect(existsSync(fixture.sessionPath('Work'))).toBe(true);
    expect(fixture.sidecar('Work')['captureId']).toBe(original['captureId']);
    fixture.resume('old');
    expect(json(await close.result)).toMatchObject({ success: true, sessionId: 'Work' });
    expect(existsSync(fixture.marker('old', 'disconnected'))).toBe(true);

    fixture.saveSession('work');
    const next = json(await fixture.cli('new', 'start').result);
    expect(next['captureId']).not.toBe(original['captureId']);
    expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
      captureId: next['captureId'],
      status: 'stopped',
      events: 0,
    });
  });
}, 90000);

test('case variants use the admission rules of their filesystem slot', async () => {
  await withFixture(async (fixture) => {
    rmSync(fixture.sessionPath());
    fixture.saveSession('Work');
    const sharesSlot = existsSync(fixture.sessionPath('work'));
    const old = json(await fixture.cli('old', 'start', 'Work').result);
    if (sharesSlot) rmSync(fixture.sessionPath('Work'));
    fixture.saveSession('work');

    const replacement = await fixture.cli('new', 'start').result;
    if (sharesSlot) {
      expect(replacement.code).toBe(1);
      expect(replacement.stderr).toContain('A background trace is already running');
      expect(json(await fixture.cli('status', 'status').result)['captureId']).toBe(
        old['captureId']
      );
    } else {
      expect(json(replacement)['captureId']).not.toBe(old['captureId']);
      expect(json(await fixture.cli('old-stop', 'stop', 'Work').result)['captureId']).toBe(
        old['captureId']
      );
    }
    expect(json(await fixture.cli('stop', 'stop').result)['status']).toBe('stopped');
  });
}, 90000);

for (const change of ['incarnation', 'endpoint'] as const) {
  test(`a reserved start rejects a changed session ${change} before attachment`, async () => {
    await withFixture(async (fixture) => {
      const start = fixture.cli('old', 'start', 'work', 'reservation');
      await fixture.waitForMarker('old', 'reserved');
      expect(fixture.sidecar()).toMatchObject({ status: 'starting', pid: 0 });
      const session = parseJsonRecord(readFileSync(fixture.sessionPath(), 'utf8'));
      writeFileSync(
        fixture.sessionPath(),
        JSON.stringify({
          ...session,
          ...(change === 'incarnation'
            ? { incarnation: crypto.randomUUID() }
            : { wsUrl: 'ws://127.0.0.1:2' }),
        })
      );
      fixture.resume('old');

      const refused = await start.result;
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('changed before the background trace operation');
      expect(existsSync(fixture.marker('old', 'attached'))).toBe(false);
      expect(fixture.sidecar()['status']).toBe('failed');
      const next = json(await fixture.cli('new', 'start').result);
      expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
        captureId: next['captureId'],
        status: 'stopped',
      });
    });
  }, 90000);
}

test('clean drains the collector before releasing the last Browserbase session', async () => {
  await withFixture(async (fixture) => {
    fixture.saveSession('work', {
      provider: 'browserbase',
      providerSessionId: 'remote',
      metadata: { projectId: 'project' },
    });
    json(await fixture.cli('first', 'start', 'work', 'append').result);
    writeFileSync(fixture.marker('first', 'emit'), 'in flight');
    await fixture.waitForMarker('first', 'appending');

    const clean = fixture.run('clean', ['clean', '--all', '--json'], 'provider-release');
    const requested = fixture.marker('clean', 'provider-release');
    await fixture.waitFor(
      () => existsSync(requested) || fixture.sidecar()['status'] === 'stopping',
      'stop request or provider release'
    );
    expect(existsSync(requested)).toBe(false);
    fixture.resume('first');

    expect(json(await clean.result)).toMatchObject({ cleaned: 1, sessions: ['work'] });
    expect(parseJsonRecord(readFileSync(requested, 'utf8'))).toEqual({
      status: 'stopped',
      drained: true,
    });
  });
}, 90000);

test('registry clean drains a trace before stopping a reused daemon with a temporary socket', async () => {
  const harness = await createTestHarness();
  try {
    await withFixture(async (fixture) => {
      rmSync(fixture.sessionPath());
      const original = `long-${'s'.repeat(100)}`;
      const connect = (id: string) =>
        fixture.run(id, [
          'connect',
          '--name',
          id,
          '--browser-url',
          harness.browser.wsUrl,
          '--json',
        ]);
      const daemon = json(await connect(original).result)['daemon'];
      if (
        !isRecord(daemon) ||
        typeof daemon['pid'] !== 'number' ||
        typeof daemon['socketPath'] !== 'string'
      ) {
        throw new Error('Expected a daemon for the original session');
      }
      expect(dirname(daemon['socketPath'])).toBe(resolve(tmpdir()));
      expect(
        json(await fixture.run('close', ['close', original, '--json']).result)['success']
      ).toBe(true);

      const clean = fixture.run(
        'clean',
        ['clean', '--all', '--force', '--json'],
        'registry-snapshot'
      );
      await fixture.waitForMarker('clean', 'registry-snapshot');
      expect(json(await connect('reused').result)['daemon']).toEqual(daemon);
      json(await fixture.cli('trace', 'start', 'reused', 'append').result);
      writeFileSync(fixture.marker('trace', 'emit'), 'daemon reuse');
      await fixture.waitForMarker('trace', 'appending');

      fixture.resume('clean');
      await fixture.waitFor(
        () => fixture.sidecar('reused')['status'] === 'stopping',
        'trace drain'
      );
      expect(existsSync(daemon['socketPath'])).toBe(true);
      fixture.resume('trace');
      expect(json(await clean.result)).toMatchObject({ cleaned: 1, sessions: ['reused'] });
      expect(existsSync(fixture.marker('trace', 'disconnected'))).toBe(true);
    });
  } finally {
    await destroyHarness(harness);
  }
}, 180000);

test('concurrent starts serialize the empty admission check and stop leaves no writer', async () => {
  await withFixture(async (fixture) => {
    const suspended = fixture.cli('suspended', 'start', 'work', 'owner-file');
    await fixture.waitForMarker('suspended', 'writing-owner');
    const lockPath = fixture.lockPath();
    expect(existsSync(lockPath)).toBe(false);

    const first = fixture.cli('first', 'start', 'work', 'publish');
    await fixture.waitForMarker('first', 'publishing');
    expect(existsSync(fixture.path('trace-capture.json'))).toBe(false);
    const owner = readFileSync(lockPath, 'utf8');
    expect(typeof parseJsonRecord(owner)['token']).toBe('string');
    fixture.resume('suspended');
    await fixture.waitForMarker('suspended', 'contended');
    expect(readFileSync(lockPath, 'utf8')).toBe(owner);

    const peer = fixture.cli('peer', 'start');
    await fixture.waitForMarker('peer', 'contended');
    // Another session can run the entire lifecycle while the first lock is held.
    fixture.saveSession('independent');
    expect(json(await fixture.cli('other', 'start', 'independent').result)).toMatchObject({
      status: 'running',
    });
    expect(json(await fixture.cli('other-stop', 'stop', 'independent').result)).toMatchObject({
      status: 'stopped',
    });

    fixture.resume('first');
    const ready = json(await first.result);
    expect(ready).toMatchObject({ active: true, status: 'running' });
    const resumed = await suspended.result;
    expect(resumed.code).toBe(1);
    expect(resumed.stderr).toContain('already');
    expect(existsSync(fixture.marker('suspended', 'worker-pid'))).toBe(false);
    const refused = await peer.result;
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('already');
    expect(existsSync(fixture.marker('peer', 'worker-pid'))).toBe(false);

    writeFileSync(fixture.marker('first', 'emit'), 'fixture-event');
    await fixture.waitForMarker('first', 'delivered');
    const trace = fixture.path('trace.jsonl');
    const before = readFileSync(trace, 'utf8');
    expect(
      before
        .trim()
        .split('\n')
        .map((line) => parseJsonRecord(line)['summary'])
    ).toEqual(['fixture-event']);
    const stop = fixture.cli('stop', 'stop', 'work', 'read-stop');
    await fixture.waitForMarker('stop', 'reading-stop');
    await fixture.waitForMarker('first', 'cleaning');
    // The waiter has read stopping. Let the worker publish stopped and exit before it checks the PID.
    writeFileSync(fixture.marker('first', 'resume-cleanup'), '');
    await fixture.waitFor(() => {
      try {
        process.kill(Number(ready['pid']), 0);
        return false;
      } catch {
        return true;
      }
    }, 'worker exit');
    fixture.resume('stop');
    expect(json(await stop.result)).toMatchObject({
      captureId: ready['captureId'],
      active: false,
      status: 'stopped',
      stopReason: 'requested',
      events: 1,
    });
    writeFileSync(fixture.marker('first', 'emit'), 'after-stop');
    await fixture.waitForMarker('first', 'worker-exited');
    expect(readFileSync(trace, 'utf8')).toBe(before);
    expect(existsSync(fixture.path('trace-capture.stop'))).toBe(false);

    const restarted = json(await fixture.cli('restart', 'start').result);
    expect(restarted['captureId']).not.toBe(ready['captureId']);
    expect(json(await fixture.cli('restart-stop', 'stop').result)).toMatchObject({
      captureId: restarted['captureId'],
      status: 'stopped',
    });
  });
}, 90000);

test('a parent killed before PID registration cannot strand a collector or admit two successors', async () => {
  await withFixture(async (fixture) => {
    const first = fixture.cli('first', 'start', 'work', 'register');
    await fixture.waitForMarker('first', 'registering');
    await fixture.waitForMarker('first', 'worker-pid');
    expect(fixture.sidecar()).toMatchObject({ pid: 0, status: 'starting' });
    const abandoned = fixture.sidecar()['captureId'];
    first.kill();
    expect((await first.result).code).not.toBe(0);
    writeFileSync(fixture.path('trace-capture.stop'), `${String(abandoned)}\n`);

    const logPath = fixture.path('trace-capture.log');
    const oldLog = openSync(logPath, 'a');
    try {
      const second = fixture.cli('second', 'start', 'work', 'reclaim');
      await fixture.waitForMarker('second', 'reclaiming');
      const third = fixture.cli('third', 'start');
      await fixture.waitForMarker('third', 'reclaim-contended');
      fixture.resume('second');
      const results = await Promise.all([second.result, third.result]);
      expect(results.map((result) => result.code).sort((a, b) => a - b)).toEqual([0, 1]);
      const ready = json(results.find((result) => result.code === 0)!);
      expect(ready).toMatchObject({ status: 'running', active: true });
      expect(ready['captureId']).not.toBe(abandoned);
      expect(results.find((result) => result.code === 1)?.stderr).toContain('already');
      writeSync(oldLog, 'late diagnostic from the abandoned capture');
      expect(readFileSync(logPath, 'utf8')).not.toContain('late diagnostic');
      await fixture.waitForMarker('first', 'worker-exited');
      expect(existsSync(fixture.marker('first', 'attached'))).toBe(false);
      expect(existsSync(fixture.path('trace-capture.stop'))).toBe(false);
      expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
        captureId: ready['captureId'],
        status: 'stopped',
      });
    } finally {
      closeSync(oldLog);
    }
  });
}, 90000);

for (const registered of [false, true]) {
  test(`force-clean waits for the trace writer (${registered ? 'registered runtime' : 'direct'})`, async () => {
    await withFixture(async (fixture) => {
      if (registered) fixture.registerOrphanedRuntime();
      const first = json(await fixture.cli('first', 'start', 'work', 'append').result);
      writeFileSync(fixture.marker('first', 'emit'), 'paused append');
      await fixture.waitForMarker('first', 'appending');

      const suspended = fixture.cli('suspended', 'start', 'work', 'owner-file');
      await fixture.waitForMarker('suspended', 'writing-owner');
      const cleanArgs = ['clean', '--all', '--force', '--json'];
      let cleanup = fixture.run('clean', cleanArgs);
      const statePath = fixture.path('trace-capture.json');
      await fixture.waitFor(
        () => !existsSync(statePath) || fixture.sidecar()['status'] === 'stopping',
        'stop request during cleanup'
      );
      expect(fixture.sidecar()).toMatchObject({
        captureId: first['captureId'],
        status: 'stopping',
      });
      expect(existsSync(fixture.sessionPath())).toBe(true);

      if (registered) {
        const deferred = await cleanup.result;
        expect(deferred.code).toBe(1);
        expect(parseJsonRecord(deferred.stdout)).toMatchObject({
          cleaned: 0,
          retained: [{ sessionId: 'work' }],
        });
        expect(deferred.stdout).toContain('Background trace');
        expect(fixture.sidecar()['captureId']).toBe(first['captureId']);
        expect(existsSync(fixture.sessionPath())).toBe(true);
        cleanup = fixture.run('retry', cleanArgs);
      }
      fixture.resume('first');
      expect(json(await cleanup.result)).toMatchObject({ cleaned: 1, sessions: ['work'] });
      expect(existsSync(fixture.path('trace.jsonl'))).toBe(false);
      expect(existsSync(fixture.sessionPath())).toBe(false);

      fixture.saveSession();
      fixture.resume('suspended');
      const oldStart = await suspended.result;
      expect(oldStart.code).toBe(1);
      expect(oldStart.stderr).toContain('changed before the background trace operation');
      const restarted = json(await fixture.cli('restart', 'start').result);
      expect(restarted['captureId']).not.toBe(first['captureId']);
      expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
        captureId: restarted['captureId'],
        status: 'stopped',
        events: 0,
      });
    });
  }, 90000);
}

test('a failed cleanup status update does not interrupt collector cleanup', async () => {
  await withFixture(async (fixture) => {
    const running = json(await fixture.cli('first', 'start', 'work', 'pending').result);
    expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({
      captureId: running['captureId'],
      status: 'stopped',
      stopReason: 'requested',
    });
    expect(existsSync(fixture.marker('first', 'pending-write-failed'))).toBe(true);
    expect(existsSync(fixture.marker('first', 'disconnected'))).toBe(true);
  });
}, 90000);

test('an event that arrives during cleanup is kept', async () => {
  await withFixture(async (fixture) => {
    json(await fixture.cli('first', 'start', 'work', 'late-event').result);
    expect(json(await fixture.cli('stop', 'stop').result)).toMatchObject({ status: 'stopped' });
    expect(readFileSync(fixture.path('trace.jsonl'), 'utf8')).toContain('sent before cleanup');
  });
}, 90000);

test('stop during collector setup takes precedence over publishing running', async () => {
  await withFixture(async (fixture) => {
    const start = fixture.cli('first', 'start', 'work', 'install');
    await fixture.waitForMarker('first', 'installing');
    const captureId = fixture.sidecar()['captureId'];
    expect(fixture.sidecar()).toMatchObject({ status: 'starting' });
    const stop = fixture.cli('stop', 'stop');
    await fixture.waitFor(() => fixture.sidecar()['status'] === 'stopping', 'stop request');
    expect(json(await fixture.cli('status', 'status').result)).toMatchObject({
      captureId,
      status: 'stopping',
    });
    fixture.resume('first');
    expect(await start.result).toMatchObject({ code: 1 });
    expect(json(await stop.result)).toMatchObject({
      captureId,
      status: 'stopped',
      stopReason: 'requested',
    });
    expect(existsSync(fixture.marker('first', 'disconnected'))).toBe(true);
  });
}, 90000);

test('a displaced worker drops its next event and preserves the replacement stop marker', async () => {
  await withFixture(async (fixture) => {
    json(await fixture.cli('first', 'start', 'work', 'replace').result);
    const emit = fixture.marker('first', 'emit');
    const trace = fixture.path('trace.jsonl');
    writeFileSync(emit, 'owned');
    await fixture.waitForMarker('first', 'delivered');
    const before = readFileSync(trace, 'utf8');

    const replacement = {
      ...fixture.sidecar(),
      captureId: 'replacement',
      pid: 0,
      status: 'starting',
    };
    // Inject state loss immediately before delivering an event, ahead of any ownership poll.
    writeFileSync(fixture.marker('first', 'replacement'), JSON.stringify(replacement));
    writeFileSync(emit, 'obsolete');
    await fixture.waitForMarker('first', 'worker-exited');
    expect(readFileSync(fixture.marker('first', 'delivered'), 'utf8')).toBe('obsolete');
    expect(readFileSync(trace, 'utf8')).toBe(before);
    expect(fixture.sidecar()).toEqual(replacement);
    expect(readFileSync(fixture.path('trace-capture.stop'), 'utf8').trim()).toBe('replacement');
  });
}, 90000);
