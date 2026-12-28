import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CDPClient } from '../../src/cdp/client.ts';
import { createCDPClientFromTransport } from '../../src/cdp/client.ts';
import { endpointFingerprint } from '../../src/daemon/registry.ts';
import { startDaemonServer } from '../../src/daemon/server.ts';
import { createDaemonTransport } from '../../src/daemon/transport.ts';
import { parseJson } from '../../src/utils/json.ts';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(
  pause?: 'grant' | 'handback' | 'release' | 'navigation' | 'selector' | 'quiet-cleanup'
) {
  const dir = mkdtempSync(join(tmpdir(), 'bp-borrow-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dirSessions = join(dir, '.browser-pilot', 'sessions');
  mkdirSync(dirSessions, { recursive: true });
  const socketPath = join(dir, 'd.sock');
  const wsUrl = 'ws://127.0.0.1:1/devtools/browser/fixture';
  const target = { targetId: 'tab', type: 'page', url: 'http://fixture.test' };
  writeFileSync(
    join(dirSessions, 'test.json'),
    JSON.stringify({
      id: 'test',
      provider: 'generic',
      wsUrl,
      currentUrl: target.url,
      targetId: target.targetId,
      daemon: { pid: process.pid, socketPath, cdpSessionId: 'page-sid' },
    })
  );
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let paused = false;
  const checkpoint = async (point: typeof pause) => {
    if (pause !== point || paused) return;
    paused = true;
    entered.resolve();
    await finish.promise;
  };
  const send = (async (method, params, _sessionId, options) => {
    if (method === 'Target.getTargets') return { targetInfos: [target] };
    if (method === 'Page.getFrameTree') {
      if (existsSync(join(dir, 'navigation-wait'))) await checkpoint('navigation');
      return { frameTree: { frame: { id: 'main', loaderId: 'loaded' } } };
    }
    if (method === 'Runtime.evaluate') {
      if (String(params?.['expression']).includes('borrow-wait-fixture')) {
        await checkpoint('selector');
        return { result: { type: 'boolean', value: false } };
      }
      if (String(params?.['expression']).includes('delete globalThis[key]')) {
        await checkpoint('quiet-cleanup');
        if ((options?.timeout ?? Infinity) < 300) throw new Error('timed out; outcome unknown');
      }
      if (params?.['expression'] === 'held') {
        entered.resolve();
        await finish.promise;
      }
      return { result: { type: 'string', value: target.url } };
    }
    return {};
  }) as CDPClient['send'];
  const cdp = {
    send,
    onAny() {},
    offAny() {},
    onTargetAttached: () => () => {},
    hasSession: () => false,
    isConnected: true,
  } as unknown as CDPClient;
  const server = await startDaemonServer(socketPath, cdp, () => {}, undefined, {
    requireLease: true,
    endpointFingerprint: endpointFingerprint(wsUrl),
    async resolveBinding() {
      await checkpoint('grant');
      return 0;
    },
    async handback() {
      await checkpoint('handback');
      return 1;
    },
    ownerActions: {
      rawAllowed: true,
      async revoke() {
        await checkpoint('release');
      },
      async dispatch() {
        return { ok: true };
      },
    },
  });
  cleanup.push(
    () => server.close(),
    () => finish.resolve()
  );

  function run(body: string) {
    const proc = Bun.spawn(
      [
        'node',
        '--disable-warning=ExperimentalWarning',
        '--experimental-transform-types',
        '--input-type=module',
        '-e',
        body,
      ],
      {
        env: { ...process.env, HOME: dir, BROWSER_PILOT_NO_DAEMON: undefined },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    cleanup.push(async () => {
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
    });
    const result = Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]).then(([code, stdout, stderr]) => {
      if (code !== 0) throw new Error(stderr || stdout || String(code));
      return parseJson(stdout);
    });
    void result.catch(() => {});
    return { proc, result };
  }

  async function nextBorrow() {
    const client = createCDPClientFromTransport(await createDaemonTransport(socketPath));
    try {
      return await client.send('daemon.acquireLease');
    } finally {
      await client.close();
    }
  }
  return { run, entered: entered.promise, finish: finish.resolve, nextBorrow };
}

const raw = "import { borrowNamedSession } from './src/adapters/node/named-session.ts';";

for (const [kind, checkpoint, wait, end] of [
  ['navigation', 'navigation', 'loan.page.waitForNavigation(options)', 'cancel.abort()'],
  [
    'selector',
    'selector',
    'loan.page.waitFor("#borrow-wait-fixture", { ...options, signal: new AbortController().signal })',
    'loan.detach().catch(() => {})',
  ],
  [
    'readiness',
    'selector',
    'loan.page.waitForReady({ ...options, any: [{ selector: "#borrow-wait-fixture" }] })',
    'cancel.abort()',
  ],
] as const) {
  test(`ending a borrow stops a ${kind} wait while its admitted read drains`, async () => {
    const f = await fixture(checkpoint);
    const child = f.run(`
      ${raw}
      import { writeFileSync } from 'node:fs';
      const cancel = new AbortController();
      const loan = await borrowNamedSession({ session: 'test', targetPolicy: 'selected', signal: cancel.signal });
      process.once('SIGINT', () => { ${end}; });
      writeFileSync(process.env.HOME + '/navigation-wait', '');
      const options = { optional: true, timeout: 4000, pollInterval: 2000 };
      const waited = await ${wait}.then(result => result, () => false);
      const cleaned = await loan.detach().then(() => true, () => false);
      console.log(JSON.stringify({ waited, cleaned }));
    `);
    await f.entered;
    child.proc.kill('SIGINT');
    await Bun.sleep(60);
    f.finish();
    expect(await Promise.race([child.result, Bun.sleep(1800).then(() => 'unsettled')])).toEqual({
      waited: false,
      cleaned: true,
    });
    await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
  }, 10000);
}

test('standalone waits reject once the lease is revoked', async () => {
  const f = await fixture();
  const child = f.run(`
    ${raw}
    const loan = await borrowNamedSession({ session: 'test', targetPolicy: 'selected' });
    const cdp = loan.page.cdpClient;
    const { operationId } = await cdp.send('daemon.beginOperation', undefined, null);
    await cdp.send('daemon.endOperation', { operationId, uncertain: true }, null);
    const errors = [];
    for (const wait of ['waitForNetworkIdle', 'waitForNavigation', 'waitForReady'])
      errors.push(await loan.page[wait]({ timeout: 900, idleTime: 50 }).then(String, e => e.message));
    await loan.detach().catch(() => {});
    console.log(JSON.stringify(errors));
  `);
  const revoked = expect.stringContaining('session_busy');
  expect(await child.result).toEqual([revoked, revoked, revoked]);
}, 10000);

test('a signal shared by the borrow and a wait keeps its abort reason', async () => {
  const f = await fixture('navigation');
  const child = f.run(`
    ${raw}
    import { writeFileSync } from 'node:fs';
    const cancel = new AbortController();
    const loan = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal,
    });
    process.once('SIGINT', () => cancel.abort());
    writeFileSync(process.env.HOME + '/navigation-wait', '');
    const name = await loan.page
      .waitForNavigation({ timeout: 4000, signal: cancel.signal })
      .then(String, error => error.name);
    await loan.detach();
    console.log(JSON.stringify(name));
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  await Bun.sleep(60);
  f.finish();
  expect(await child.result).toBe('AbortError');
}, 10000);

test('DOM-quiet cleanup outlasts a busy page without quarantining the session', async () => {
  const f = await fixture('quiet-cleanup');
  const child = f.run(`
    ${raw}
    const cancel = new AbortController();
    const loan = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal,
    });
    setTimeout(() => cancel.abort(), 100);
    const ready = await loan.page
      .waitForReady({ domQuietForMs: 3000, optional: true, timeout: 4000 })
      .catch(() => false);
    const cleaned = await loan.detach().then(() => true, () => false);
    console.log(JSON.stringify({ ready, cleaned }));
  `);
  await f.entered;
  await Bun.sleep(300);
  f.finish();
  expect(await child.result).toEqual({ ready: false, cleaned: true });
  await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
}, 10000);

test('abort keeps a click with a nested navigation wait fenced', async () => {
  const f = await fixture('navigation');
  const child = f.run(`
    ${raw}
    import { writeFileSync } from 'node:fs';
    import { Page } from './src/browser/page.ts';
    Page.prototype.click = async function () {
      await this.cdpClient.send('Input.dispatchMouseEvent', { type: 'mousePressed' });
      writeFileSync(process.env.HOME + '/navigation-wait', '');
      return this.waitForNavigation({ optional: true, timeout: 900 });
    };
    const cancel = new AbortController();
    const loan = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal, cleanupGraceMs: 150,
    });
    process.once('SIGINT', () => cancel.abort());
    const clicked = await loan.page.click('button').then(result => result, () => false);
    await loan.detach();
    console.log(JSON.stringify({ clicked, disconnected: !loan.browser.isConnected }));
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  f.finish();
  expect(await child.result).toEqual({ clicked: false, disconnected: true });
  await expect(f.nextBorrow()).rejects.toThrow('session_busy');
}, 10000);

test('abort keeps readiness with a JavaScript predicate fenced between polls', async () => {
  const f = await fixture();
  const child = f.run(`
    ${raw}
    const cancel = new AbortController();
    const loan = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal, cleanupGraceMs: 150,
    });
    process.once('SIGINT', () => cancel.abort());
    const ready = await loan.page.waitForReady({
      any: [{ predicate: 'held' }], optional: true, timeout: 4000,
    }).catch(() => false);
    await loan.detach();
    console.log(JSON.stringify({ ready, disconnected: !loan.browser.isConnected }));
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  f.finish();
  expect(await child.result).toEqual({ ready: false, disconnected: true });
  await expect(f.nextBorrow()).rejects.toThrow('session_busy');
}, 20000);

test('signal, handback and detach share cleanup and drain the admitted page operation', async () => {
  const f = await fixture();
  const child = f.run(`
    ${raw}
    const cancel = new AbortController();
    const loan = await borrowNamedSession({ session: 'test', targetPolicy: 'selected', signal: cancel.signal });
    const stop = Promise.withResolvers();
    process.once('SIGINT', () => {
      cancel.abort();
      stop.resolve();
    });
    const action = loan.page.evaluate('held');
    action.catch(() => {});
    await stop.promise;
    const newWork = loan.page.evaluate('new').then(() => 'ran', () => 'refused');
    const handback = loan.handback({ targetId: 'tab' });
    const a = loan.detach();
    const b = loan.detach();
    const [value, refused, receipt] = await Promise.all([action, newWork, handback, a, b]);
    console.log(JSON.stringify({ value, refused, receipt, sameDetach: a === b }));
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  await Bun.sleep(75);
  f.finish();
  expect(await child.result).toMatchObject({
    value: 'http://fixture.test',
    refused: 'refused',
    receipt: { confirmed: true, targetId: 'tab' },
    sameDetach: true,
  });
  await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
}, 10000);

test('voluntary handback allows a daemon reply after 1.5 seconds', async () => {
  const f = await fixture('handback');
  const child = f.run(`
    ${raw}
    const loan = await borrowNamedSession({ session: 'test', targetPolicy: 'selected' });
    try {
      const receipt = await loan.handback({ targetId: 'tab' });
      console.log(JSON.stringify({ confirmed: receipt.confirmed, revision: receipt.bindingRevision }));
    } finally {
      await loan.detach();
    }
  `);
  await f.entered;
  await Bun.sleep(1500);
  f.finish();
  expect(await child.result).toEqual({ confirmed: true, revision: 1 });
  await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
}, 10000);

for (const trigger of ['abort', 'deadline'] as const) {
  test(`${trigger} starts the grace period during a voluntary handback`, async () => {
    const f = await fixture('handback');
    const child = f.run(`
      ${raw}
      const cancel = new AbortController();
      const grace = 100;
      const deadline = ${trigger === 'deadline' ? 'Date.now() + 2000' : 'undefined'};
      let cancelledAt = deadline;
      process.once('SIGINT', () => {
        cancelledAt = Date.now();
        cancel.abort();
      });
      const loan = await borrowNamedSession({
        session: 'test', targetPolicy: 'selected', signal: cancel.signal, deadline, cleanupGraceMs: grace,
      });
      const confirmed = await loan.handback({ targetId: 'tab' }).then(() => true, () => false);
      await loan.detach();
      const elapsed = Date.now() - cancelledAt;
      console.log(JSON.stringify({
        confirmed,
        disconnected: !loan.browser.isConnected,
        withinGrace: elapsed >= grace - 20 && elapsed < grace + 500,
      }));
    `);
    await f.entered;
    await Bun.sleep(250);
    expect(child.proc.exitCode).toBeNull();
    if (trigger === 'abort') child.proc.kill('SIGINT');
    expect(
      await Promise.race([
        child.result,
        Bun.sleep(trigger === 'abort' ? 800 : 2700).then(() => 'unsettled'),
      ])
    ).toEqual({ confirmed: false, disconnected: true, withinGrace: true });
  }, 10000);
}

test('cancelled detach hard-disconnects a hung operation within the cleanup grace period', async () => {
  const f = await fixture();
  const child = f.run(`
    ${raw}
    const cancel = new AbortController();
    const loan = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal, cleanupGraceMs: 100,
    });
    const interrupted = Promise.withResolvers();
    process.once('SIGINT', () => interrupted.resolve());
    loan.page.evaluate('held').catch(() => {});
    await interrupted.promise;
    const started = Date.now();
    const detached = loan.detach();
    cancel.abort();
    const settled = await Promise.race([
      detached.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 500)),
    ]);
    console.log(JSON.stringify({ settled, disconnected: !loan.browser.isConnected, elapsed: Date.now() - started }));
    process.exit(0);
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  expect(await child.result).toMatchObject({
    settled: true,
    disconnected: true,
    elapsed: expect.any(Number),
  });
  f.finish();
  await expect(f.nextBorrow()).rejects.toThrow('session_busy');
}, 10000);

test('abort disconnects before an unacknowledged grant can be used', async () => {
  const f = await fixture('grant');
  const child = f.run(`
    ${raw}
    const cancel = new AbortController();
    process.once('SIGINT', () => cancel.abort());
    const result = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal,
    }).then(() => 'unexpected grant', () => 'cancelled');
    console.log(JSON.stringify({ result }));
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  expect(await Promise.race([child.result, Bun.sleep(500).then(() => 'unsettled')])).toEqual({
    result: 'cancelled',
  });
  f.finish();
  await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
}, 10000);

test('the hard disconnect remains armed while release is pending', async () => {
  const f = await fixture('release');
  const child = f.run(`
    ${raw}
    const cancel = new AbortController();
    process.once('SIGINT', () => cancel.abort());
    const loan = await borrowNamedSession({
      session: 'test', targetPolicy: 'selected', signal: cancel.signal, cleanupGraceMs: 100,
    });
    await loan.detach();
    console.log(JSON.stringify({ disconnected: !loan.browser.isConnected }));
  `);
  await f.entered;
  child.proc.kill('SIGINT');
  expect(await Promise.race([child.result, Bun.sleep(500).then(() => 'unsettled')])).toEqual({
    disconnected: true,
  });
  f.finish();
  await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
}, 10000);

for (const adapter of ['raw', 'typed']) {
  test(`a deadline over 2^31 ms does not cancel a ${adapter} borrow on Node`, async () => {
    const f = await fixture();
    const child = f.run(`
      ${raw}
      import { borrowOwnerActions } from './src/adapters/node/owner-actions.ts';
      const acquire = ${adapter === 'raw' ? 'borrowNamedSession' : 'borrowOwnerActions'};
      const loan = await acquire({ session: 'test', targetPolicy: 'selected', deadline: Date.now() + 2 ** 31 + 60_000 });
      await new Promise(resolve => setTimeout(resolve, 30));
      const result = loan.page ? await loan.page.evaluate('1') : await loan.port.capabilities();
      const receipt = await loan.handback({ targetId: 'tab' });
      await loan.detach();
      console.log(JSON.stringify({ result, confirmed: receipt.confirmed }));
    `);
    expect(await child.result).toMatchObject({ confirmed: true });
    await expect(f.nextBorrow()).resolves.toMatchObject({ ok: true });
  }, 10000);
}
