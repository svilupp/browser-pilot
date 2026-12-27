import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withinBudget } from '../../src/core/budget.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';

function createNavigationFixture() {
  const requests = new Map<string, number>();
  const handlers = new Map<string, number>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      const route = `${request.method} ${path}`;
      requests.set(route, (requests.get(route) ?? 0) + 1);
      if (request.method === 'POST') {
        const body = new URLSearchParams(await request.text());
        handlers.set(path, Number(body.get('handler')));
      } else if (url.searchParams.has('handler')) {
        handlers.set(path, Number(url.searchParams.get('handler')));
      }
      if (path === '/redirect') return Response.redirect(new URL('/destination', url), 302);
      if (path === '/download') {
        return new Response('headless download fixture', {
          headers: { 'Content-Disposition': 'attachment; filename=fixture.txt' },
        });
      }
      const html =
        path === '/actions'
          ? `
        <form id="form" action="/submit-form" method="post" onsubmit="this.handler.value++">
          <input name="handler" type="hidden" value="0"><button>Submit form</button>
        </form>
        <form action="/submit-button" method="post" onsubmit="this.handler.value++">
          <input name="handler" type="hidden" value="0"><button id="submit">Submit button</button>
        </form>
        <a id="click" href="/clicked" onclick="this.href = '/clicked?handler=' + (Number(this.dataset.count || 0) + 1); this.dataset.count = Number(this.dataset.count || 0) + 1">Click</a>
        <a id="batch" href="/batch-clicked">Batch click</a>`
          : path === '/parent'
            ? `<iframe id="child" src="http://localhost:${url.port}/child"></iframe>`
            : '';
      return new Response(`<title>${path}</title>${html}`, {
        headers: { 'Content-Type': 'text/html' },
      });
    },
  });
  return { server, requests, handlers };
}

let harness: TestHarness;
let profile: string;
let fixture: ReturnType<typeof createNavigationFixture>;

beforeAll(async () => {
  profile = await mkdtemp(join(tmpdir(), 'bp-navigation-'));
  harness = await createTestHarness({ userDataDir: profile });
  fixture = createNavigationFixture();
});

afterAll(async () => {
  try {
    await fixture?.server.stop(true);
    if (harness) await destroyHarness(harness);
  } finally {
    if (profile) await rm(profile, { recursive: true, force: true });
  }
});

const url = (path: string) => new URL(path, fixture.server.url).href;

test('canceling a pending batch goto stops dependent actions even if Chrome later commits', async () => {
  const page = await harness.browser.newPage();
  const controlUrl = url('/cancellation-control');
  await page.goto(controlUrl, { timeout: 2000 });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  const delayed = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/') return new Response(null, { status: 204 });
      requests++;
      started.resolve();
      await release.promise;
      return Response.redirect(url('/late-navigation'));
    },
  });
  try {
    const controller = new AbortController();
    const pending = page.batch(
      [
        { action: 'goto', url: delayed.url.href, timeout: 5000 },
        { action: 'goto', url: url('/after-cancel') },
      ],
      { signal: controller.signal, onFail: 'continue' }
    );
    await withinBudget(started.promise, { timeout: 2000 });
    controller.abort(new Error('batch navigation canceled'));
    expect(await withinBudget(pending, { timeout: 1000 })).toMatchObject({
      success: false,
      stoppedAtIndex: 0,
      steps: [
        {
          success: false,
          attempts: 1,
          error: 'batch navigation canceled',
          retryDecisionReason: 'cancelled',
        },
      ],
    });
    expect(fixture.requests.has('GET /late-navigation')).toBe(false);
    // The pending command has no loader identity. The in-flight load may commit.
    const committed = Promise.withResolvers<void>();
    const observeCommit = (event: Record<string, unknown>) => {
      if ((event['frame'] as { url?: string })?.url === url('/late-navigation'))
        committed.resolve();
    };
    page.cdpClient.on('Page.frameNavigated', observeCommit);
    try {
      release.resolve();
      await withinBudget(committed.promise, { timeout: 2000 });
      expect(await page.url()).toBe(url('/late-navigation'));
    } finally {
      page.cdpClient.off('Page.frameNavigated', observeCommit);
    }
    expect(requests).toBe(1);
    expect(fixture.requests.has('GET /after-cancel')).toBe(false);
  } finally {
    release.resolve();
    await delayed.stop(true);
  }
});

test('canceling a command-bound loader stops its outstanding resource', async () => {
  const page = await harness.browser.newPage();
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delayed = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/image')
        return new Response('<img src="/image">', { headers: { 'Content-Type': 'text/html' } });
      started.resolve();
      await release.promise;
      return new Response(null, { status: 204 });
    },
  });
  const cdp = page.cdpClient;
  let requestId: unknown;
  const sent = (params: Record<string, unknown>) => {
    const request = params['request'] as { url?: string } | undefined;
    if (request?.url === new URL('/image', delayed.url).href) requestId = params['requestId'];
  };
  const failed = (params: Record<string, unknown>) => {
    if (requestId && params['requestId'] === requestId && params['canceled'] === true)
      stopped.resolve();
  };
  cdp.on('Network.requestWillBeSent', sent);
  cdp.on('Network.loadingFailed', failed);
  try {
    const controller = new AbortController();
    const pending = page.goto(delayed.url.href, { timeout: 5000, signal: controller.signal });
    await withinBudget(started.promise, { timeout: 2000 });
    expect(await page.url()).toBe(delayed.url.href);
    controller.abort(new Error('cancel owned load'));
    await expect(pending).rejects.toThrow('cancel owned load');
    await withinBudget(stopped.promise, { timeout: 1500 });
  } finally {
    release.resolve();
    cdp.off('Network.requestWillBeSent', sent);
    cdp.off('Network.loadingFailed', failed);
    await delayed.stop(true);
  }
});

test('goto rejects a refused loopback connection and an attachment download', async () => {
  const page = await harness.browser.newPage();
  await page.goto(url('/start'));
  let closedRequests = 0;
  const closed = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      closedRequests++;
      return new Response('unexpected request');
    },
  });
  const refused = closed.url.href;
  await closed.stop(true);

  await expect(page.goto(refused, { timeout: 2000 })).rejects.toThrow(
    'net::ERR_CONNECTION_REFUSED'
  );
  expect(closedRequests).toBe(0);
  await page.goto(url('/start'));
  await page.cdpClient.send('Browser.setDownloadBehavior', { behavior: 'deny' }, null);
  await expect(page.goto(url('/download'), { timeout: 2000 })).rejects.toThrow(
    'started a download'
  );
  expect(await page.url()).toBe(url('/start'));
  expect(page.getLastNavigationMilestone()).toBeUndefined();
  expect(fixture.requests.get('GET /download')).toBe(1);
});

test('follows a redirect, reloads, and traverses same-document history', async () => {
  const page = await harness.browser.newPage();
  await page.goto(url('/redirect'), { timeout: 2000 });
  expect(await page.url()).toBe(url('/destination'));
  expect(page.getLastNavigationMilestone()).toBe('load');
  expect(fixture.requests.get('GET /redirect')).toBe(1);
  expect(fixture.requests.get('GET /destination')).toBe(1);

  await page.reload({ timeout: 2000 });
  expect(fixture.requests.get('GET /destination')).toBe(2);
  await page.goto(url('/destination#one'), { timeout: 2000 });
  expect(page.getLastNavigationMilestone()).toBe('commit');
  await page.evaluate(() => history.pushState(null, '', '#two'));
  await page.goBack({ timeout: 2000 });
  expect(await page.url()).toBe(url('/destination#one'));
  expect(page.getLastNavigationMilestone()).toBe('commit');
  await page.goForward({ timeout: 2000 });
  expect(await page.url()).toBe(url('/destination#two'));
  expect(page.getLastNavigationMilestone()).toBe('commit');
  expect(fixture.requests.get('GET /destination')).toBe(2);

  await page.goto(url('/elsewhere'), { timeout: 2000 });
  await page.goBack({ timeout: 2000 });
  expect(await page.url()).toBe(url('/destination#two'));
  expect(page.getLastNavigationMilestone()).toBe('load');
  await page.goForward({ timeout: 2000 });
  expect(await page.url()).toBe(url('/elsewhere'));
});

test('submits and clicks once with navigation observed in the caller receipt', async () => {
  const page = await harness.browser.newPage();
  for (const [selector, path] of [
    ['#form', '/submit-form'],
    ['#submit', '/submit-button'],
  ] as const) {
    await page.goto(url('/actions'));
    expect(await page.submit(selector, { waitForNavigation: true, timeout: 2000 })).toBe(true);
    expect(page.getLastActionReceipt()).toMatchObject({
      dispatchState: 'dispatched',
      navigationObserved: true,
    });
    expect(await page.url()).toBe(url(path));
    expect(fixture.requests.get(`POST ${path}`)).toBe(1);
    expect(fixture.handlers.get(path)).toBe(1);
  }

  await page.goto(url('/actions'));
  expect(await page.click('#click', { waitUntil: 'load', timeout: 2000 })).toBe(true);
  expect(page.getLastActionReceipt()).toMatchObject({
    dispatchState: 'dispatched',
    navigationObserved: true,
  });
  expect(await page.url()).toBe(url('/clicked?handler=1'));
  expect(fixture.requests.get('GET /clicked')).toBe(1);
  expect(fixture.handlers.get('/clicked')).toBe(1);

  await page.goto(url('/actions'));
  const batch = await page.batch([
    { action: 'click', selector: '#batch', waitForNavigation: true, timeout: 2000 },
  ]);
  expect(batch.steps[0]).toMatchObject({
    success: true,
    attempts: 1,
    receipt: { navigationObserved: true },
  });
  expect(await page.url()).toBe(url('/batch-clicked'));
  expect(fixture.requests.get('GET /batch-clicked')).toBe(1);
});

test('removing the selected OOPIF fails its pending read and invalidates the frame handle', async () => {
  const page = await harness.browser.newPage();
  const sibling = await harness.browser.newPage();
  await page.goto(url('/parent'));
  await sibling.goto(url('/sibling'));
  await page.switchToFrame('#child');
  expect(await page.evaluate(() => location.hostname)).toBe('localhost');

  const affected = page.evaluate('new Promise(() => {})');
  void affected.catch(() => {});
  await page.cdpClient.send('Runtime.evaluate', {
    expression: 'document.querySelector("#child").remove()',
  });
  await expect(affected).rejects.toThrow(/session detached|target navigated or closed/i);
  expect(page.getCurrentFrame()).toBeNull();
  await expect(page.evaluate('location.href')).rejects.toThrow('Selected child session ended');
  await page.switchToMain();
  expect(await page.url()).toBe(url('/parent'));
  expect(await sibling.title()).toBe('/sibling');
});

test('a crash rejects an outstanding read and navigation wait while a sibling still reads', async () => {
  const page = await harness.browser.newPage();
  const sibling = await harness.browser.newPage();
  await page.goto(url('/disposable'));
  await sibling.goto(url('/sibling').replace('127.0.0.1', 'localhost'));
  const sessionId = page.cdpClient.sessionId!;
  const command = page.evaluate('new Promise(() => {})');
  // Chrome writes a crash report before it announces the crash, which can take seconds
  // under load. The errors below tell a crash from a timeout, so allow it the time.
  const navigation = page.waitForNavigation({ timeout: 20000 });
  const crash = page.cdpClient.send('Page.crash', undefined, undefined, { timeout: 20000 });
  const results = await Promise.allSettled([command, navigation, crash]);
  expect(results).toEqual([
    {
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('CDP session crashed') }),
    },
    {
      status: 'rejected',
      reason: expect.objectContaining({ message: 'Navigation target crashed' }),
    },
    {
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('CDP session crashed') }),
    },
  ]);
  expect(page.cdpClient.hasSession(sessionId)).toBe(false);
  expect(await sibling.title()).toBe('/sibling');
}, 30000);
