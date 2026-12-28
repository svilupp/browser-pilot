import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CDPClient } from '../../src/cdp/client.ts';
import { createCDPClientFromTransport } from '../../src/cdp/client.ts';
import { CDPError } from '../../src/cdp/protocol.ts';
import { type DaemonIdentity, startDaemonServer } from '../../src/daemon/server.ts';
import { createDaemonTransport } from '../../src/daemon/transport.ts';
import { withOwnerOperations } from '../../src/owner/page-operations.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function fixture(send: CDPClient['send']) {
  const directory = mkdtempSync(join(tmpdir(), 'bp-owner-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const cdp = {
    send,
    onAny() {},
    offAny() {},
    onTargetAttached: () => () => {},
    hasSession: () => false,
  } as unknown as CDPClient;
  return { path: join(directory, 'daemon.sock'), cdp };
}
async function open(path: string, cdp: CDPClient, options: Partial<DaemonIdentity> = {}) {
  const server = await startDaemonServer(path, cdp, () => {}, undefined, {
    requireLease: true,
    ...options,
  });
  cleanups.push(() => server.close());
  return server;
}
async function client(path: string) {
  const result = createCDPClientFromTransport(await createDaemonTransport(path));
  cleanups.push(() => result.close());
  return result;
}

test('all providers require an owner grant, same-grant reacquisition preserves request sequence', async () => {
  let calls = 0;
  const f = fixture((async () => {
    calls++;
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await expect(a.send('Runtime.evaluate', { expression: '1' })).rejects.toThrow('owner fence');
  const grant = await a.send('daemon.acquireLease');
  await a.send('Target.getTargets');
  expect(await a.send<unknown>('daemon.acquireLease')).toEqual(grant);
  await a.send('Target.getTargets');
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  expect(calls).toBe(2);
});

test('failed observations and domain enables leave the owner able to release', async () => {
  const f = fixture((async () => {
    throw Object.assign(new Error('remote outcome unknown'), { dispatchState: 'unknown' });
  }) as CDPClient['send']);
  await open(f.path, f.cdp);
  const owner = await client(f.path);
  const next = await client(f.path);
  await owner.send('daemon.acquireLease');
  for (const method of [
    'Page.getFrameTree',
    'Browser.getVersion',
    'Target.getTargets',
    'DOM.enable',
    'Runtime.runIfWaitingForDebugger',
    'Target.setDiscoverTargets',
  ])
    await expect(owner.send(method)).rejects.toThrow('remote outcome unknown');
  await owner.send('daemon.releaseLease');
  expect(existsSync(`${f.path}.owner-pending`)).toBe(false);
  await expect(next.send('daemon.acquireLease')).resolves.toMatchObject({ ok: true });
  await expect(next.send('Runtime.evaluate')).rejects.toThrow('remote outcome unknown');
  await expect(next.send('daemon.releaseLease')).rejects.toThrow('session_busy');
  expect(existsSync(`${f.path}.owner-pending`)).toBe(true);
});

test('disconnect abandons an in-flight frame read without leaving the journal pinned', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const f = fixture((async () => {
    entered.resolve();
    await finish.promise;
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp);
  const owner = await client(f.path);
  const next = await client(f.path);
  await owner.send('daemon.acquireLease');
  const pending = owner.send('Page.getFrameTree').catch(() => {});
  try {
    await entered.promise;
    await owner.close();
    await expect(next.send('daemon.acquireLease')).resolves.toMatchObject({ ok: true });
    await next.send('daemon.releaseLease');
    expect(existsSync(`${f.path}.owner-pending`)).toBe(false);
  } finally {
    finish.resolve();
    await pending;
  }
});

test('handback drains complete logical operation, freezes new work, and commits once', async () => {
  let writes = 0;
  const f = fixture((async () => ({
    targetInfos: [{ targetId: 'page', type: 'page', url: 'https://fixture.test' }],
  })) as CDPClient['send']);
  await open(f.path, f.cdp, { handback: async () => ++writes });
  const a = await client(f.path);
  await a.send('daemon.acquireLease', { session: 'example' });
  const { operationId } = await a.send<{ operationId: string }>('daemon.beginOperation');
  const handing = a.send('daemon.handback', { targetId: 'page' });
  const duplicate = a.send('daemon.handback', { targetId: 'page' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await expect(a.send('daemon.beginOperation')).rejects.toThrow('owner fence');
  // Continuation of the admitted logical action remains legal while draining.
  await a.send('Input.dispatchMouseEvent', { type: 'mouseReleased' });
  await a.send('daemon.endOperation', { operationId });
  const receipt = await handing;
  expect(await duplicate).toEqual(receipt);
  expect(await a.send<unknown>('daemon.handback', { targetId: 'page' })).toEqual(receipt);
  expect(writes).toBe(1);
  await expect(a.send('Runtime.evaluate')).rejects.toThrow('owner fence');
  await a.send('daemon.releaseLease');
});

test('unknown remote result survives daemon restart and cannot silently reacquire', async () => {
  const f = fixture((async () => {
    throw Object.assign(new Error('remote outcome unknown'), { dispatchState: 'unknown' });
  }) as CDPClient['send']);
  const first = await open(f.path, f.cdp);
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  await expect(a.send('Input.insertText')).rejects.toThrow('unknown');
  await a.close();
  await first.close();
  await open(f.path, f.cdp);
  const b = await client(f.path);
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('reconciliation');
});

test('unfinished owner work blocks a daemon on a replacement socket', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  const ownerJournalPath = `${f.path}.owner-pending`;
  writeFileSync(ownerJournalPath, JSON.stringify({ pid: process.pid, socketPath: f.path }), {
    mode: 0o600,
  });
  const replacement = join(dirname(f.path), 'replacement.sock');
  await open(replacement, f.cdp, { ownerJournalPath });
  const next = await client(replacement);
  await expect(next.send('daemon.acquireLease')).rejects.toThrow('reconciliation');
});

test('a legacy marker without runtime identity blocks acquisition without being copied', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  const legacy = join(dirname(f.path), 'legacy.sock.owner-pending');
  writeFileSync(legacy, JSON.stringify({ ownerEpoch: 'legacy', grantId: 'legacy-grant' }));
  await open(f.path, f.cdp, { legacyOwnerJournals: [{ path: legacy }] });
  const next = await client(f.path);
  const error = await next.send('daemon.acquireLease').catch((failure: unknown) => failure);
  expect((error as Error).message).toMatch(/^session_busy: browser owner is busy/);
  expect(existsSync(legacy)).toBe(true);
  expect(existsSync(`${f.path}.owner-pending`)).toBe(false);
});

test('a competing daemon cannot clear another grant’s journal', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  const ownerJournalPath = `${f.path}.owner-pending`;
  const replacement = join(dirname(f.path), 'replacement.sock');
  await open(f.path, f.cdp, { ownerJournalPath });
  const second = await open(replacement, f.cdp, { ownerJournalPath });
  const a = await client(f.path);
  const b = await client(replacement);
  await a.send('daemon.acquireLease');
  const error = await b.send('daemon.acquireLease').catch((failure: unknown) => failure);
  await b.close();
  while (second.clientCount > 0) await Bun.sleep(5);
  expect(existsSync(ownerJournalPath)).toBe(true);
  const message = (error as Error).message;
  expect(message).toContain(ownerJournalPath);
  expect(message).toMatch(/^session_busy:/);
  expect(message).not.toContain('unfinished prior owner');
  await a.send('daemon.releaseLease');
  expect(existsSync(ownerJournalPath)).toBe(false);
  await (await client(replacement)).send('daemon.acquireLease');
});

test('close reserves the daemon during detach and allows quarantined work to retain its journal', async () => {
  const detached = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = fixture((async (method) => {
    if (method === 'Target.detachFromTarget') {
      entered.resolve();
      await detached.promise;
    }
    return {};
  }) as CDPClient['send']);
  const server = await open(f.path, f.cdp);
  const a = await client(f.path);
  const b = await client(f.path);
  await a.send('daemon.acquireLease');
  await expect(b.send('daemon.closeSession', { sessionId: 'page-sid' })).rejects.toThrow(
    'session_busy'
  );
  await a.send('daemon.beginOperation');
  await a.close();
  while (server.clientCount > 1) await Bun.sleep(5);
  const closing = b.send('daemon.closeSession', { sessionId: 'page-sid' });
  const rival = await client(f.path);
  try {
    await Promise.race([entered.promise, closing]);
    await expect(rival.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  } finally {
    detached.resolve();
  }
  await expect(closing).resolves.toEqual({ ok: true });
  expect(existsSync(`${f.path}.owner-pending`)).toBe(true);
  await b.close();
  await expect(rival.send('daemon.acquireLease')).rejects.toThrow('session_busy');
});

test('close can request daemon shutdown while keeping the quarantined journal', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  const shutdown = Promise.withResolvers<string | undefined>();
  const server = await startDaemonServer(f.path, f.cdp, () => {}, shutdown.resolve, {
    requireLease: true,
  });
  cleanups.push(() => server.close());
  const owner = await client(f.path);
  await owner.send('daemon.acquireLease');
  await owner.send('daemon.beginOperation');
  await owner.close();
  const closing = await client(f.path);
  await expect(
    closing.send('daemon.closeSession', {
      sessionId: 'page-sid',
      shutdown: true,
      reason: 'recovery',
    })
  ).resolves.toEqual({ ok: true });
  await expect(shutdown.promise).resolves.toBe('recovery');
  expect(existsSync(`${f.path}.owner-pending`)).toBe(true);
});

test('a failed local handback commit still permits release and another borrow', async () => {
  const f = fixture((async () => ({
    targetInfos: [{ targetId: 'page', type: 'page', url: 'https://fixture.test' }],
  })) as CDPClient['send']);
  await open(f.path, f.cdp, {
    async handback() {
      throw new Error('local binding write failed');
    },
  });
  const a = await client(f.path);
  const b = await client(f.path);
  await a.send('daemon.acquireLease', { session: 'example' });
  await expect(a.send('daemon.handback', { targetId: 'page' })).rejects.toThrow(
    'local binding write failed'
  );
  await expect(a.send('daemon.releaseLease')).resolves.toEqual({ ok: true });
  await b.send('daemon.acquireLease');
});

for (const message of [
  'No session with given id',
  'Session with given id not found',
  'Other detach error',
]) {
  test(`observer cleanup after disconnect: ${message}`, async () => {
    let detachAttempts = 0;
    const f = fixture((async (method) => {
      if (method === 'Target.attachToTarget') return { sessionId: 'observer-sid' };
      if (method === 'Target.detachFromTarget') {
        detachAttempts++;
        throw new CDPError({ code: -32001, message });
      }
      return {};
    }) as CDPClient['send']);
    const server = await open(f.path, f.cdp);
    const observer = await client(f.path);
    await observer.send('daemon.acquireLease');
    await observer.send('daemon.attachObserver', { targetId: 'observer-page' });
    await observer.send('daemon.releaseLease');
    await observer.close();
    while (server.clientCount > 0) await Bun.sleep(5);
    const next = await client(f.path);
    const acquire = next.send('daemon.acquireLease');
    if (message === 'Other detach error') await expect(acquire).rejects.toThrow('reconciliation');
    else await expect(acquire).resolves.toMatchObject({ ok: true });
    expect(detachAttempts).toBe(1);
  });
}

test('disconnect between gesture messages quarantines the whole logical operation', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease');
  await a.send('daemon.beginOperation');
  await a.send('Input.dispatchMouseEvent', { type: 'mousePressed' });
  await a.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
});

test('strict profile rejects raw Runtime/Input before forwarding, typed hook has one fenced scope', async () => {
  let raw = 0,
    actions = 0;
  const f = fixture((async () => {
    raw++;
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async revoke() {},
      async dispatch(_method, _params, context) {
        context.assertCurrent?.();
        actions++;
        await context.send('Target.getTargets');
        return { dispatchState: 'dispatched' };
      },
    },
  });
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  await expect(a.send('Runtime.evaluate', { expression: 'globalThis.mutate()' })).rejects.toThrow(
    'raw CDP'
  );
  await expect(a.send('Input.insertText')).rejects.toThrow('raw CDP');
  await expect(a.send('daemon.attachObserver', { targetId: 'page' })).rejects.toThrow('raw CDP');
  await expect(a.send('daemon.subscribeEvents', { sessionId: 'forged' })).rejects.toThrow(
    'passive raw telemetry'
  );
  expect(raw).toBe(0);
  await a.send('owner.action.dispatch', { approvalId: 'owner-token' });
  expect(actions).toBe(1);
  expect(raw).toBe(1);
});

test('old wire clients cannot dispatch on a new owner even after acquiring without fences', async () => {
  let forwarded = 0;
  const f = fixture((async () => {
    forwarded++;
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp);
  const socket = netConnect(f.path);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  let id = 0;
  const request = (method: string) =>
    new Promise<{ result?: unknown; error?: { message: string } }>((resolve) => {
      socket.once('data', (data) => resolve(JSON.parse(data.toString().trim())));
      socket.write(`${JSON.stringify({ id: ++id, method })}\n`);
    });
  try {
    expect((await request('daemon.acquireLease')).result).toBeDefined();
    expect((await request('Runtime.evaluate')).error?.message).toContain('owner fence');
    expect(forwarded).toBe(0);
  } finally {
    socket.destroy();
  }
});

test('owner private sends recheck deadline after a delayed guard instead of dispatching late', async () => {
  let forwarded = 0;
  const f = fixture((async () => {
    forwarded++;
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async revoke() {},
      async dispatch(_method, _params, context) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return context.send('Input.insertText', { text: 'late' });
      },
    },
  });
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  await expect(a.send('owner.action.dispatch', {}, null, { timeout: 10 })).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(forwarded).toBe(0);
});

test('an expired owner request can only clear the pointer on its admitted session', async () => {
  const sends: unknown[] = [];
  const f = fixture((async (method, params, session, options) => {
    sends.push({ method, params, session, options });
    return {};
  }) as CDPClient['send']);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let late: (() => Promise<void>) | undefined;
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async revoke() {},
      async dispatch(_method, _params, context) {
        entered.resolve();
        await finish.promise;
        late = () => context.cancelPointerPress!('pinned');
        try {
          await context.send('Input.dispatchMouseEvent', { type: 'mouseReleased' }, 'pinned');
        } catch {
          await late();
        }
        return { dispatchState: 'dispatched' };
      },
    },
  });
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  const timed = expect(
    a.send('owner.action.dispatch', {}, null, { timeout: 1000 })
  ).rejects.toThrow();
  await entered.promise;
  await timed;
  finish.resolve();
  await a.send('daemon.ping');
  expect(sends).toEqual([
    {
      method: 'Input.dispatchMouseEvent',
      session: 'pinned',
      options: { timeout: 500 },
      params: { type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0, x: -1, y: -1 },
    },
  ]);
  await expect(late!()).rejects.toThrow('revoked');
  expect(sends).toHaveLength(1);
});

test('a typed gesture that finishes cleanup after disconnect releases the lease journal', async () => {
  const pressed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const cleared = Promise.withResolvers<void>();
  let revoked = 0;
  const events: unknown[] = [];
  const f = fixture((async (_method, params) => {
    events.push(params?.['type']);
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async revoke() {
        revoked++;
      },
      async dispatch(_method, _params, context) {
        await context.send('Input.dispatchMouseEvent', { type: 'mousePressed' }, 'pinned');
        pressed.resolve();
        await finish.promise;
        await context.cancelPointerPress!('pinned');
        cleared.resolve();
        return { dispatchState: 'dispatched', retrySafe: false, reason: 'dispatch_failed' };
      },
    },
  });
  const a = await client(f.path);
  const b = await client(f.path);
  await a.send('daemon.acquireLease');
  const pending = a.send('owner.action.dispatch', {}).catch(() => {});
  await pressed.promise;
  await a.close();
  await pending;
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  finish.resolve();
  await cleared.promise;
  await b.send('daemon.acquireLease');
  expect(events).toEqual(['mousePressed', 'mouseMoved']);
  expect(revoked).toBe(1);
});

test('unconfirmed pointer cleanup quarantines even an acknowledged owner press', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async revoke() {},
      async dispatch() {
        return { dispatchState: 'dispatched', retrySafe: false, reason: 'pointer_cleanup_failed' };
      },
    },
  });
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  await a.send('owner.action.dispatch', {});
  await expect(a.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  await a.close();
  const b = await client(f.path);
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
});

test('strict typed clients do not receive raw browser CDP events', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  let emit: Parameters<CDPClient['onAny']>[0] | undefined;
  f.cdp.onAny = (callback) => {
    emit = callback;
  };
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async revoke() {},
      async dispatch() {
        return {};
      },
    },
  });
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  let leaked = 0;
  a.onAny(() => {
    leaked++;
  });
  emit?.('Network.responseReceived', { secret: 'fixture-private' }, 'unrelated-page');
  await a.send('daemon.ping');
  expect(leaked).toBe(0);
});

test('fresh uncertain Page receipt quarantines partial gestures even when the error has no dispatchState', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease');
  let receipt: { dispatchState: string } | undefined;
  const page = withOwnerOperations(
    {
      getLastActionReceipt: () => receipt,
      async click() {
        await a.send('Input.dispatchMouseEvent', { type: 'mousePressed' });
        receipt = { dispatchState: 'uncertain' };
        throw new Error('partial gesture failed');
      },
    },
    a
  );
  await expect(page.click()).rejects.toThrow('partial gesture failed');
  await a.close();
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
});

test('stale uncertain Page receipt does not taint a later observation failure', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease');
  const stale = { dispatchState: 'uncertain' };
  const page = withOwnerOperations(
    {
      getLastActionReceipt: () => stale,
      async snapshot() {
        throw new Error('observation failed');
      },
    },
    a
  );
  await expect(page.snapshot()).rejects.toThrow('observation failed');
  await a.send('daemon.releaseLease');
  await b.send('daemon.acquireLease');
});

test('fulfilled batch retains an earlier uncertain step even when the final Page receipt is dispatched', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease');
  let receipt = { dispatchState: 'not_dispatched' };
  const page = withOwnerOperations(
    {
      getLastActionReceipt: () => receipt,
      async batch() {
        receipt = { dispatchState: 'dispatched' };
        return {
          success: false,
          steps: [{ receipt: { dispatchState: 'uncertain' } }, { dispatchState: 'dispatched' }],
        };
      },
    },
    a
  );
  expect((await page.batch()).success).toBe(false);
  await a.close();
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
});

test('passive telemetry requires socket-owned session and never grants command authority', async () => {
  let inputCalls = 0;
  const f = fixture((async (method: string) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'trace-session' };
    if (method === 'Input.insertText') inputCalls++;
    return {};
  }) as CDPClient['send']);
  let emit: Parameters<CDPClient['onAny']>[0] | undefined;
  f.cdp.onAny = (callback) => {
    emit = callback;
  };
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease', { session: 'trace' });
  await expect(a.send('daemon.subscribeEvents', { sessionId: 'forged-session' })).rejects.toThrow(
    'attached by this controller'
  );
  await a.send('Target.attachToTarget', { targetId: 'page', flatten: true }, null);
  await expect(a.send('daemon.subscribeEvents', { sessionId: 'trace-session' })).rejects.toThrow(
    'observer session'
  );
  await a.send('daemon.attachObserver', { targetId: 'page' });
  await a.send('daemon.subscribeEvents', { sessionId: 'trace-session' });
  await a.send('daemon.releaseLease');
  await b.send('daemon.acquireLease', { session: 'work' });
  await expect(a.send('Input.insertText', { text: 'forbidden' })).rejects.toThrow('owner fence');
  expect(inputCalls).toBe(0);
  const received: string[] = [];
  a.onAny((method) => {
    received.push(method);
  });
  emit?.('Network.requestWillBeSent', {}, 'trace-session');
  emit?.('Network.requestWillBeSent', {}, 'other-session');
  emit?.('Browser.downloadWillBegin', {}, 'trace-session');
  await a.send('daemon.ping');
  expect(received).toEqual(['Network.requestWillBeSent']);
  emit?.('Target.detachedFromTarget', { sessionId: 'trace-session' });
  emit?.('Network.requestWillBeSent', {}, 'trace-session');
  await a.send('daemon.ping');
  expect(received).toEqual(['Network.requestWillBeSent', 'daemon.subscriptionRevoked']);
});

test('disconnected observer cleanup waits for active controller and detaches only disposable observer SID', async () => {
  const detached: string[] = [];
  const f = fixture((async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.attachToTarget')
      return {
        sessionId: params?.['targetId'] === 'observe-page' ? 'observer-sid' : 'persistent-sid',
      };
    if (method === 'Target.detachFromTarget') detached.push(String(params?.['sessionId']));
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path),
    c = await client(f.path);
  await a.send('daemon.acquireLease', { session: 'trace' });
  await a.send('daemon.attachObserver', { targetId: 'observe-page' });
  await a.send('Target.attachToTarget', { targetId: 'persistent-page', flatten: true }, null);
  await a.send('daemon.subscribeEvents', { sessionId: 'observer-sid' });
  await a.send('daemon.releaseLease');
  await b.send('daemon.acquireLease', { session: 'controller' });
  await a.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(detached).toEqual([]);
  await b.send('Input.insertText', { text: 'still-controller' });
  await b.send('daemon.releaseLease');
  await c.send('daemon.acquireLease', { session: 'next' });
  expect(detached).toEqual(['observer-sid']);
});

test('late observer attachment after client disconnect is detached before another controller enters', async () => {
  let enter!: () => void, settle!: (value: unknown) => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const detached: string[] = [];
  const f = fixture((async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.attachToTarget') {
      enter();
      return await new Promise<unknown>((resolve) => {
        settle = resolve;
      });
    }
    if (method === 'Target.detachFromTarget') detached.push(String(params?.['sessionId']));
    return {};
  }) as CDPClient['send']);
  await open(f.path, f.cdp);
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease', { session: 'trace' });
  const pending = a.send('daemon.attachObserver', { targetId: 'page' }).catch(() => {});
  await entered;
  await a.close();
  await pending;
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  settle({ sessionId: 'late-observer' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await b.send('daemon.acquireLease');
  expect(detached).toEqual(['late-observer']);
});

test('handback owns its commit transaction after the client disconnects', async () => {
  let enter!: () => void, settle!: (value: number) => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let commits = 0;
  const f = fixture((async () => ({
    targetInfos: [{ targetId: 'page', type: 'page', url: 'https://fixture.test' }],
  })) as CDPClient['send']);
  await open(f.path, f.cdp, {
    handback: async () => {
      commits++;
      enter();
      return await new Promise<number>((resolve) => {
        settle = resolve;
      });
    },
  });
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease', { session: 'work' });
  const pending = a.send('daemon.handback', { targetId: 'page' }).catch(() => {});
  await entered;
  await a.close();
  await pending;
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  settle(7);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await b.send('daemon.acquireLease');
  expect(commits).toBe(1);
});

test('release owns its private cleanup transaction after the client disconnects', async () => {
  let enter!: () => void, settle!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let calls = 0;
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async dispatch() {
        return {};
      },
      async revoke() {
        calls++;
        enter();
        await new Promise<void>((resolve) => {
          settle = resolve;
        });
      },
    },
  });
  const a = await client(f.path),
    b = await client(f.path);
  await a.send('daemon.acquireLease');
  const pending = a.send('daemon.releaseLease').catch(() => {});
  await entered;
  await a.close();
  await pending;
  await expect(b.send('daemon.acquireLease')).rejects.toThrow('session_busy');
  settle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await b.send('daemon.acquireLease');
  expect(calls).toBe(1);
});

test('rapid acknowledged disconnect permits next acquisition and runs end/close cleanup once', async () => {
  let revokes = 0;
  const f = fixture((async () => ({})) as CDPClient['send']);
  await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: false,
      async dispatch() {
        return {};
      },
      async revoke() {
        revokes++;
      },
    },
  });
  for (let index = 0; index < 10; index++) {
    const current = await client(f.path);
    await current.send('daemon.acquireLease');
    await current.close();
  }
  const final = await client(f.path);
  await final.send('daemon.acquireLease');
  expect(revokes).toBe(10);
});

test('a client that leaves during cleanup never receives the lease', async () => {
  const f = fixture((async () => ({})) as CDPClient['send']);
  const cleanup = Promise.withResolvers<void>();
  const server = await open(f.path, f.cdp, {
    ownerActions: {
      rawAllowed: true,
      revoke: () => cleanup.promise,
    } as unknown as DaemonIdentity['ownerActions'],
  });
  const a = await client(f.path);
  await a.send('daemon.acquireLease');
  await a.close();

  const b = await client(f.path);
  await expect(b.send('daemon.acquireLease', undefined, null, { timeout: 50 })).rejects.toThrow(
    'timed out'
  );
  await b.close();
  while (server.clientCount > 0) await Bun.sleep(5);
  cleanup.resolve();

  const c = await client(f.path);
  await c.send('daemon.acquireLease');
});
