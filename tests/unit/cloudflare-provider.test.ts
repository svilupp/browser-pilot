import { describe, expect, test } from 'bun:test';
import { CloudflareProvider } from '../../src/providers/cloudflare.ts';
import { createProvider } from '../../src/providers/factory.ts';
import {
  assertProviderConstraint,
  normalizeProviderSelector,
} from '../../src/providers/selector.ts';

const base = 'https://api.cloudflare.com/client/v4/accounts/account/browser-run/devtools/browser';
const ws = `${base}/allocation`.replace('https:', 'wss:');
function provider(responses: Array<Response | Error>, extra = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const p = new CloudflareProvider({
    accountId: 'account',
    apiKey: 'secret',
    ...extra,
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (!response) throw new Error('Unexpected request');
      return response;
    }) as typeof fetch,
  });
  return { p, calls };
}

describe('Cloudflare provider contract', () => {
  test('browser-specific credentials work as a pair and never complete a partial pair', async () => {
    const values: Record<string, string> = {
      CLOUDFLARE_BROWSER_ACCOUNT_ID: 'account',
      CLOUDFLARE_BROWSER_API_TOKEN: 'browser-token',
    };
    const ports = { secrets: { get: (name: string) => values[name] } };
    const p = createProvider({ provider: 'cloudflare' }, ports);
    expect((await p.resumeSession!('allocation')).connection).toEqual({
      kind: 'url',
      url: ws,
      headers: { Authorization: 'Bearer browser-token' },
    });
    values['CLOUDFLARE_ACCOUNT_ID'] = 'another';
    expect(() => createProvider({ provider: 'cloudflare' }, ports)).toThrow('CLOUDFLARE_API_TOKEN');
  });

  test('selector normalization distinguishes defaults from explicit constraints', () => {
    expect(normalizeProviderSelector('cloudflare')).toEqual({
      provider: 'cloudflare',
      engine: 'chromium',
      explicitEngine: false,
    });
    expect(normalizeProviderSelector('cloudflare:kitesurf').explicitEngine).toBe(true);
    for (const value of [
      '',
      'cloudflare:',
      'cloudflare:unknown',
      'cloudflare:kitesurf:extra',
      'browserbase:kitesurf',
    ])
      expect(() => normalizeProviderSelector(value)).toThrow('Invalid provider selector');
    expect(() => assertProviderConstraint('cloudflare', 'cloudflare', 'kitesurf')).not.toThrow();
    expect(() =>
      assertProviderConstraint('cloudflare:chromium', 'cloudflare', 'kitesurf')
    ).toThrow();
  });
  test('bad selectors and Kitesurf options fail before credential access/I/O', () => {
    let reads = 0;
    expect(() =>
      createProvider({ provider: 'cloudflare:bad' } as never, {
        secrets: {
          get: () => {
            reads++;
            return undefined;
          },
        },
      })
    ).toThrow();
    expect(reads).toBe(0);
    expect(
      () =>
        new CloudflareProvider({
          accountId: 'account',
          apiKey: 'secret',
          engine: 'kitesurf',
          lab: false,
        })
    ).toThrow('Kitesurf');
    for (const keepAliveMs of [9999, 1200001, NaN, 10000.5])
      expect(
        () => new CloudflareProvider({ accountId: 'account', apiKey: 'secret', keepAliveMs })
      ).toThrow('keepAliveMs');
  });
  test('bare allocation shape, exact authenticated socket and pending release retry', async () => {
    const { p, calls } = provider(
      [
        Response.json({ sessionId: 'allocation', webSocketDebuggerUrl: ws }),
        Response.json({ status: 'closing' }),
        Response.json({ status: 'closed' }),
      ],
      { keepAliveMs: 10000 }
    );
    const session = await p.createSession();
    expect(calls[0]?.url).toBe(`${base}?keep_alive=10000`);
    expect(session.connection).toEqual({
      kind: 'url',
      url: ws,
      headers: { Authorization: 'Bearer secret' },
    });
    expect(JSON.stringify(session.metadata)).not.toContain('secret');
    expect(await session.close()).toMatchObject({ status: 'cleanup_pending' });
    expect(await session.close()).toMatchObject({ status: 'released', allocationId: 'allocation' });
    await session.close();
    expect(calls).toHaveLength(3);
  });
  test('malicious endpoint is rejected and provisional allocation released', async () => {
    const { p, calls } = provider([
      Response.json({ sessionId: 'allocation', webSocketDebuggerUrl: 'wss://evil.test/token' }),
      new Response(null, { status: 404 }),
    ]);
    await expect(p.createSession()).rejects.toThrow('invalid authenticated endpoint');
    expect(calls.map((c) => c.url)).toEqual([base, `${base}/allocation`]);
    expect(calls[1]?.init?.method).toBe('DELETE');
  });
  test('live legacy Browser Rendering endpoint retains exact account and allocation checks', async () => {
    const legacy = ws.replace('/browser-run/', '/browser-rendering/');
    const { p } = provider([
      Response.json({ sessionId: 'allocation', webSocketDebuggerUrl: legacy }),
      Response.json({ status: 'closed' }),
    ]);
    const session = await p.createSession();
    expect(session.connection).toEqual({
      kind: 'url',
      url: legacy,
      headers: { Authorization: 'Bearer secret' },
    });
    expect(await session.close()).toMatchObject({ status: 'released' });
    for (const invalid of [`${legacy}?token=secret`, legacy.replace('/allocation', '/other')]) {
      const { p: rejected } = provider([
        Response.json({ sessionId: 'allocation', webSocketDebuggerUrl: invalid }),
        new Response(null, { status: 404 }),
      ]);
      await expect(rejected.createSession()).rejects.toThrow('invalid authenticated endpoint');
    }
  });
  test('attach borrows, never allocates or deletes external resources', async () => {
    const { p, calls } = provider([]);
    const session = await p.resumeSession('allocation');
    expect(session.wsUrl).toBe(ws);
    expect(session.metadata?.['requestedEngine']).toBeUndefined();
    expect(session.lifecycle?.ownership).toBe('borrowed');
    await session.close();
    expect(calls).toHaveLength(0);
  });
  test('Kitesurf uses one launch URL, fresh identity and no HTTP', async () => {
    const { p, calls } = provider([], { engine: 'kitesurf' });
    const a = await p.createSession();
    const b = await p.createSession();
    expect(a.wsUrl).toBe(`${base.replace('https:', 'wss:')}?browser=kitesurf`);
    expect(a.metadata?.['browserGeneration']).not.toBe(b.metadata?.['browserGeneration']);
    expect(a.lifecycle?.reconnectable).toBe(false);
    await expect(p.resumeSession('anything')).rejects.toThrow('Kitesurf');
    expect(calls).toHaveLength(0);
  });
  test('ambiguous POST is not retried and errors redact the token', async () => {
    const { p, calls } = provider([new Error('secret')]);
    await expect(p.createSession()).rejects.toMatchObject({ capability: 'allocation_unknown' });
    expect(calls).toHaveLength(1);
  });
  test('release HTTP failures stay pending and simultaneous closes share one DELETE', async () => {
    const { p, calls } = provider(
      [new Response(null, { status: 503 }), new Response(null, { status: 410 })],
      { takeOwnership: true }
    );
    const session = await p.resumeSession('allocation');
    const [a, b] = await Promise.all([session.close(), session.close()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'cleanup_pending' });
    expect(calls).toHaveLength(1);
    expect(await session.close()).toMatchObject({ status: 'already_released' });
  });
});

describe('Cloudflare live view', () => {
  const url = 'https://live.browser.run/ui/view?mode=tab&wss=signed';
  const reply = {
    id: 'tab-2',
    options: { mode: 'tab', guardrails: { mode: 'readonly' } },
    devtoolsFrontendUrl: url,
    webSocketDebuggerUrl: 'wss://sensitive',
  };

  test('requests a short-lived read-only link for the exact target without allocating', async () => {
    const { p, calls } = provider([Response.json(reply)]);
    expect(await p.getLiveView('a/b', { targetId: 'tab-2' })).toEqual({
      url,
      mode: 'tab',
      access: 'readonly',
      expiresInSeconds: 300,
      targetId: 'tab-2',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: `${base}/a%2Fb/live_view`,
      init: {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      },
    });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      targetId: 'tab-2',
      mode: 'tab',
      expiresInMs: 300000,
      guardrails: { mode: 'readonly' },
    });
  });

  test('reports a shorter confirmed admission window and rejects invalid confirmations', async () => {
    const response = (expiresInMs: unknown) =>
      Response.json({ ...reply, options: { ...reply.options, expiresInMs } });
    const { p } = provider([response(60000)]);
    expect((await p.getLiveView('id', { targetId: 'tab-2' })).expiresInSeconds).toBe(60);
    for (const value of [null, '60000', 0, 59999, 60500, 301000]) {
      const { p: invalid } = provider([response(value)]);
      await expect(invalid.getLiveView('id', { targetId: 'tab-2' })).rejects.toThrow('expiry');
    }
  });

  test('only explicit interactive requests omit the guardrail', async () => {
    const { p, calls } = provider([
      Response.json({
        ...reply,
        options: { mode: 'full' },
        devtoolsFrontendUrl: url.replace('mode=tab', 'mode=full'),
      }),
    ]);
    const view = await p.getLiveView('id', {
      targetId: 'tab-2',
      mode: 'full',
      interactive: true,
      expiresInSeconds: 60,
    });
    expect(view.access).toBe('interactive');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      targetId: 'tab-2',
      mode: 'full',
      expiresInMs: 60000,
    });
  });

  test('rejects unsupported options before any request', async () => {
    const { p, calls } = provider([]);
    await expect(p.getLiveView(' ', { targetId: 'tab' })).rejects.toThrow('session ID');
    await expect(p.getLiveView('id', {})).rejects.toThrow('target');
    for (const expiresInSeconds of [59, 3601, 60.1]) {
      await expect(p.getLiveView('id', { targetId: 'tab', expiresInSeconds })).rejects.toThrow(
        'expiry'
      );
    }
    expect(calls).toHaveLength(0);
    const kite = provider([], { engine: 'kitesurf' });
    await expect(kite.p.getLiveView('id', { targetId: 'tab' })).rejects.toThrow('Chromium');
    expect(kite.calls).toHaveLength(0);
  });

  test('fails closed on mismatched target, mode, access, or an unsafe URL', async () => {
    const { p: restricted } = provider([Response.json(reply)]);
    await expect(
      restricted.getLiveView('id', { targetId: 'tab-2', interactive: true })
    ).rejects.toThrow('access');
    for (const changes of [
      { id: 'other' },
      { options: { ...reply.options, mode: 'full' } },
      { options: { mode: 'tab' } },
      { devtoolsFrontendUrl: 'https://other.example/?jwt=signed' },
      { devtoolsFrontendUrl: 'https://live.browser.run/?key=secret' },
      { devtoolsFrontendUrl: 'wss://live.browser.run/' },
    ]) {
      const { p } = provider([Response.json({ ...reply, ...changes })]);
      await expect(p.getLiveView('id', { targetId: 'tab-2' })).rejects.toThrow(/confirm|invalid/);
    }
  });

  test('provider failures never echo the response, credentials or signed links', async () => {
    for (const failure of [
      new Error('secret'),
      new Response('secret', { status: 403 }),
      new Response('secret'),
    ]) {
      const { p, calls } = provider([failure]);
      const error = await p.getLiveView('id', { targetId: 'tab-2' }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain('secret');
      expect(calls).toHaveLength(1);
    }
  });
});

test('HTTP allocation failures are single attempts with redacted, explicit ambiguity', async () => {
  for (const status of [401, 403, 429, 500, 503]) {
    const { p, calls } = provider([new Response('secret reflected body', { status })]);
    let error: unknown;
    try {
      await p.createSession();
    } catch (caught) {
      error = caught;
    }
    expect(calls).toHaveLength(1);
    expect(String(error)).not.toContain('secret');
    expect(error).toMatchObject({
      capability: status >= 500 ? 'allocation_unknown' : 'provider-http',
    });
  }
});
