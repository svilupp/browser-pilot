import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock } from '../../src/adapters/memory/index.ts';
import {
  createNodeDownloadAdapter,
  NodeArtifactSink,
  nodeClock,
} from '../../src/adapters/node/index.ts';
import type { CDPClient } from '../../src/cdp/client.ts';
import { createLeaseCDP } from '../../src/core/sessions/lease-cdp.ts';
import { Browser, type Download, type Page } from '../../src/index.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';
import { waitUntil } from '../utils/retry.ts';

const data = {
  left: Uint8Array.of(0, 10, 255, 128),
  right: Uint8Array.of(42, 0, 200, 14, 99),
  empty: new Uint8Array(),
  limited: Uint8Array.of(1, 2, 3, 4),
  denied: Uint8Array.of(255),
};
type Route = keyof typeof data;
let requests: Partial<Record<Route, number>>;
let stagingPaths: string[];
let harness: TestHarness;
let fixture: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  requests = {};
  stagingPaths = [];
  const profile = await mkdtemp(join(tmpdir(), 'bp-profile-'));
  try {
    harness = await createTestHarness({
      userDataDir: profile,
      cleanupPaths: [profile],
      chromePath: process.env['BROWSER_PILOT_CHROME_PATH'],
    });
  } catch (error) {
    await rm(profile, { force: true, recursive: true });
    throw error;
  }
  fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const [, kind, path] = new URL(request.url).pathname.split('/');
      if (!path || !Object.hasOwn(data, path)) return new Response(null, { status: 404 });
      const route = path as Route;
      if (kind === 'page')
        return new Response(`<a href="/download/${route}">Download</a>`, {
          headers: { 'Content-Type': 'text/html' },
        });
      requests[route] = (requests[route] ?? 0) + 1;
      return new Response(data[route], {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="same.bin"',
          'Content-Length': String(data[route].byteLength),
        },
      });
    },
  });
  const cdp = harness.browser.cdpClient;
  const { product } = await cdp.send<{ product: string }>('Browser.getVersion', undefined, null);
  console.log('Download browser', product);
  const send = cdp.send.bind(cdp);
  cdp.send = (method, params, session, options) => {
    if (method === 'Browser.setDownloadBehavior' && params?.['behavior'] === 'allowAndName') {
      expect(session).toBeNull();
      stagingPaths.push(String(params['downloadPath']));
    }
    return send(method, params, session, options);
  };
}, 30000);

afterEach(async () => {
  fixture?.stop(true);
  if (harness) await destroyHarness(harness);
});

async function openPage(route: Route): Promise<Page> {
  const page = await harness.browser.newPage();
  await page.goto(new URL(`/page/${route}`, fixture.url).href);
  return page;
}

async function assertBytes(route: Route, download: Download) {
  const bytes = new Uint8Array(await download.content());
  expect(download.filename).toBe('same.bin');
  expect(download.path).toBeUndefined();
  expect(bytes).toEqual(data[route]);
  return createHash('sha256').update(bytes).digest('hex');
}

test('each concurrent tab returns its exact bytes, including a later empty file', async () => {
  const left = await openPage('left');
  const right = await openPage('right');
  const adapter = createNodeDownloadAdapter({ ownedBrowser: harness.browser });
  const ready = Promise.withResolvers<void>();
  const completed = { left: Promise.withResolvers<void>(), right: Promise.withResolvers<void>() };
  const byGuid = new Map<string, 'left' | 'right'>();
  const triggers = { left: 0, right: 0, empty: 0 };
  const completedBeforeTriggerReturn: string[] = [];
  let armed = 0;
  const onEvent: Parameters<CDPClient['onAny']>[0] = (method, params, session) => {
    if (session !== undefined || typeof params['guid'] !== 'string') return;
    if (method === 'Browser.downloadWillBegin' && typeof params['url'] === 'string') {
      const route = new URL(params['url']).pathname.split('/').at(-1);
      if (route === 'left' || route === 'right') byGuid.set(params['guid'], route);
    }
    const route = byGuid.get(params['guid']);
    if (route && method === 'Browser.downloadProgress' && params['state'] === 'completed')
      completed[route].resolve();
  };
  const capture = (page: Page, route: 'left' | 'right') =>
    page.waitForDownload(
      async () => {
        triggers[route]++;
        if (++armed === 2) ready.resolve();
        await ready.promise;
        expect(await page.click('a', { timeout: 3000 })).toBe(true);
        await completed[route].promise;
        completedBeforeTriggerReturn.push(route);
      },
      { adapter, timeout: 6000 }
    );
  const cdp = harness.browser.cdpClient;
  cdp.onAny(onEvent);
  try {
    const [a, b] = await Promise.all([capture(left, 'left'), capture(right, 'right')]);
    expect(completedBeforeTriggerReturn.sort()).toEqual(['left', 'right']);
    expect(byGuid.size).toBe(2);
    expect(stagingPaths).toHaveLength(1);
    await expect(lstat(stagingPaths[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    const leftHash = await assertBytes('left', a);
    const rightHash = await assertBytes('right', b);

    const emptyPage = await openPage('empty');
    const empty = await emptyPage.waitForDownload(
      async () => {
        triggers.empty++;
        expect(await emptyPage.click('a', { timeout: 3000 })).toBe(true);
      },
      { adapter, timeout: 6000 }
    );
    const emptyHash = await assertBytes('empty', empty);
    expect(stagingPaths).toHaveLength(2);
    await expect(lstat(stagingPaths[1]!)).rejects.toMatchObject({ code: 'ENOENT' });

    const output = await mkdtemp(join(tmpdir(), 'bp-download-artifact-'));
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const clock = new FakeClock();
    const file = join(output, 'report.bin');
    try {
      const sink = NodeArtifactSink({
        root: output,
        beforeWriteFile: () => {
          writing.resolve();
          return release.promise;
        },
      });
      const exported = sink.put(new Uint8Array(await a.content()), {
        path: 'report.bin',
        type: 'application/octet-stream',
        ctx: { clock, deadline: 1000, signal: new AbortController().signal },
      });
      await writing.promise;
      clock.advance(1000);
      expect(await exported).toMatchObject({
        status: 'write_pending_after_deadline',
        ref: `file://${file}`,
      });
      await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      release.resolve();
      await waitUntil(async () => (await lstat(file)).isFile(), { interval: 5 });
      expect(new Uint8Array(await readFile(file))).toEqual(data.left);
    } finally {
      release.resolve();
      await rm(output, { recursive: true, force: true });
    }
    expect(triggers).toEqual({ left: 1, right: 1, empty: 1 });
    expect(requests).toMatchObject(triggers);
    console.log('Download counters', {
      triggers,
      requests,
      sha256: { left: leftHash, right: rightHash, empty: emptyHash },
      staged: 2,
      removed: 2,
    });
  } finally {
    cdp.offAny(onEvent);
  }
}, 20000);

test('refuses absent capabilities and borrowed sources before configuring Chrome', async () => {
  const page = await openPage('denied');
  const cdp = harness.browser.cdpClient;
  const adapter = createNodeDownloadAdapter({ ownedBrowser: harness.browser });
  let triggers = 0;
  const trigger = async () => {
    triggers++;
    await page.click('a');
  };
  await expect(page.waitForDownload(trigger)).rejects.toMatchObject({ capability: 'download' });
  const lease = createLeaseCDP(cdp, {
    clock: nodeClock,
    generation: 'borrow-test',
    signal: new AbortController().signal,
  });
  const borrowed = Browser.fromCDP(lease, { wsUrl: harness.browser.wsUrl });
  try {
    const borrowedPage = await borrowed.page('borrow', { targetId: page.targetId });
    await expect(borrowedPage.waitForDownload(trigger, { adapter })).rejects.toMatchObject({
      capability: 'download',
    });
  } finally {
    await borrowed.disconnect();
  }
  const { browserContextId } = await cdp.send<{ browserContextId: string }>(
    'Target.createBrowserContext',
    undefined,
    null
  );
  try {
    const { targetId } = await cdp.send<{ targetId: string }>(
      'Target.createTarget',
      { browserContextId, url: 'about:blank', background: true },
      null
    );
    const otherContext = await harness.browser.page('other-context', { targetId });
    await expect(otherContext.waitForDownload(trigger, { adapter })).rejects.toMatchObject({
      capability: 'download',
    });
  } finally {
    await cdp.send('Target.disposeBrowserContext', { browserContextId }, null);
  }
  expect(triggers).toBe(0);
  expect(requests.denied ?? 0).toBe(0);
  expect(stagingPaths).toHaveLength(0);
  console.log('Download denials', {
    triggers,
    requests: requests.denied ?? 0,
    configurations: stagingPaths.length,
  });
}, 10000);

test('rejects oversized Chrome downloads and removes private staging', async () => {
  const page = await openPage('limited');
  const adapter = createNodeDownloadAdapter({ ownedBrowser: harness.browser, maxBytes: 2 });
  let triggers = 0;
  const result = await page
    .waitForDownload(
      async () => {
        triggers++;
        await page.cdpClient.send(
          'Page.navigate',
          { url: new URL('/download/limited', fixture.url).href },
          undefined,
          { timeout: 3000 }
        );
      },
      { adapter, timeout: 6000 }
    )
    .catch((error: unknown) => error);
  expect(result).toMatchObject({
    capability: 'download',
    message: 'Download exceeds the 2-byte limit',
  });
  expect(triggers).toBe(1);
  expect(requests.limited).toBe(1);
  expect(stagingPaths).toHaveLength(1);
  await expect(lstat(stagingPaths[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
  await Bun.sleep(150);
  await expect(lstat(stagingPaths[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
  console.log('Download byte limit', {
    triggers,
    requests: requests.limited,
    staged: 1,
    removed: 1,
  });
}, 10000);
