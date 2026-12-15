import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock } from '../../src/adapters/memory/index.ts';
import { createNodeDownloadAdapter } from '../../src/adapters/node/index.ts';
import type { CDPClient } from '../../src/cdp/client.ts';
import { createSessionScopedCDP } from '../../src/cdp/session-scope.ts';
import { type Browser, CapabilityError, type DownloadAdapter, Page } from '../../src/core/index.ts';
import { waitUntil } from '../utils/retry.ts';

const firstGuid = '00000000-0000-4000-8000-000000000001';
const secondGuid = '00000000-0000-4000-8000-000000000002';
const frame = 'page-frame';

function fixture(maxBytes?: number) {
  const context = randomUUID();
  const onAny = new Set<Parameters<CDPClient['onAny']>[0]>();
  const preparing = Promise.withResolvers<void>();
  const cancelling = Promise.withResolvers<void>();
  const calls: Array<{
    method: string;
    params?: Record<string, unknown>;
    session?: string | null;
  }> = [];
  let directory = '';
  let configGate: Promise<void> | undefined;
  let deferCancellation = false;
  const emit = (method: string, params: Record<string, unknown>, session?: string) => {
    for (const handler of onAny) handler(method, params, session);
  };
  const cdp = {
    isConnected: true,
    hasSession: (session: string) => session === 'page-session',
    onAny: onAny.add.bind(onAny),
    offAny: onAny.delete.bind(onAny),
    async send(method: string, params?: Record<string, unknown>, session?: string | null) {
      calls.push({ method, params, session });
      switch (method) {
        case 'Target.getTargetInfo':
          return {
            targetInfo: { type: 'page', targetId: frame, browserContextId: context },
          };
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: frame } } };
        case 'Target.getBrowserContexts':
          return { defaultBrowserContextId: context };
        case 'Browser.setDownloadBehavior':
          if (params?.['behavior'] === 'allowAndName') {
            directory = String(params['downloadPath']);
            preparing.resolve();
            await configGate;
          }
          return {};
        case 'Browser.cancelDownload':
          if (!deferCancellation)
            emit('Browser.downloadProgress', { guid: params?.['guid'], state: 'canceled' });
          cancelling.resolve();
          return {};
        default:
          throw new Error(`Unexpected CDP command ${method}`);
      }
    },
  } as unknown as CDPClient;
  const ownedBrowser = {
    cdpClient: cdp,
    metadata: { provider: 'generic' },
    wsUrl: 'ws://127.0.0.1:12345/devtools/browser/owned',
  } as unknown as Browser;
  const page = new Page(createSessionScopedCDP(cdp, 'page-session'), frame);
  const adapter: DownloadAdapter = createNodeDownloadAdapter({ ownedBrowser, maxBytes });
  return {
    adapter,
    page,
    calls,
    onAny,
    get directory() {
      return directory;
    },
    get preparing() {
      return preparing.promise;
    },
    delayCancellation() {
      deferCancellation = true;
      return cancelling.promise;
    },
    stallConfiguration(gate: Promise<void>) {
      configGate = gate;
    },
    begin(guid: string, frameId = frame, session?: string) {
      emit(
        'Browser.downloadWillBegin',
        { guid, frameId, suggestedFilename: '../display.bin' },
        session
      );
    },
    progress(guid: string, params: Record<string, unknown> = {}) {
      emit('Browser.downloadProgress', { state: 'completed', guid, ...params });
    },
  };
}

async function expectCleanup(f: ReturnType<typeof fixture>) {
  expect(f.onAny.size).toBe(0);
  await expect(lstat(f.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.calls.at(-1)).toEqual({
    method: 'Browser.setDownloadBehavior',
    params: { behavior: 'deny', eventsEnabled: false },
    session: null,
  });
}

test('claims the frame GUID once and keeps early completion through the trigger', async () => {
  const f = fixture();
  const early = Promise.withResolvers<void>();
  const finishTrigger = Promise.withResolvers<void>();
  const body = Uint8Array.of(0, 255, 33);
  let triggers = 0;
  const download = f.page.waitForDownload(
    async () => {
      triggers++;
      expect((await lstat(f.directory)).mode & 0o077).toBe(0);
      f.begin(secondGuid, 'different-tab');
      f.begin(secondGuid, frame, 'page-session');
      f.progress(secondGuid);
      f.begin(firstGuid);
      f.begin(firstGuid);
      await writeFile(join(f.directory, firstGuid), body);
      f.progress(firstGuid, { filePath: '/ignored/chrome/path' });
      f.progress(firstGuid, { state: 'canceled' });
      early.resolve();
      await finishTrigger.promise;
    },
    { adapter: f.adapter, timeout: 3000 }
  );
  await early.promise;
  await expect(
    f.page.waitForDownload(
      async () => {
        triggers++;
      },
      { adapter: f.adapter }
    )
  ).rejects.toMatchObject({ capability: 'download' });
  finishTrigger.resolve();
  const result = await download;
  expect(triggers).toBe(1);
  expect(result.filename).toBe('../display.bin');
  expect(result.path).toBeUndefined();
  await expectCleanup(f);
  expect(new Uint8Array(await result.content())).toEqual(body);
  const paths = f.calls.filter((call) => call.params?.['behavior'] === 'allowAndName');
  expect(paths).toEqual([
    {
      method: 'Browser.setDownloadBehavior',
      params: { behavior: 'allowAndName', downloadPath: f.directory, eventsEnabled: true },
      session: null,
    },
  ]);
});

test('refuses two distinct begins in one frame and cancels their transfers', async () => {
  const f = fixture();
  await expect(
    f.page.waitForDownload(
      async () => {
        f.begin(firstGuid);
        f.begin(secondGuid);
      },
      { adapter: f.adapter }
    )
  ).rejects.toThrow('Multiple downloads');
  expect(
    f.calls
      .filter((call) => call.method === 'Browser.cancelDownload')
      .map((call) => call.params?.['guid'])
  ).toEqual([firstGuid, secondGuid]);
  await expectCleanup(f);
});

test('host deadline beats delayed setup and releases staging when Chrome replies late', async () => {
  const f = fixture();
  const clock = new FakeClock();
  const setup = Promise.withResolvers<void>();
  f.stallConfiguration(setup.promise);
  let triggers = 0;
  const download = f.page.waitForDownload(
    async () => {
      triggers++;
    },
    {
      adapter: f.adapter,
      ctx: { clock, signal: new AbortController().signal, deadline: 1000 },
    }
  );
  await f.preparing;
  clock.advance(1000);
  await expect(download).rejects.toMatchObject({ capability: 'deadline' });
  expect(triggers).toBe(0);
  setup.resolve();
  await waitUntil(() => !existsSync(f.directory), { interval: 5 });
  await expectCleanup(f);
  expect(clock.pendingSleeps).toBe(0);
  expect(triggers).toBe(0);
});

test.each([
  'cancelled',
  'deadline',
] as const)('%s stops observation and fences late trigger activity', async (reason) => {
  const f = fixture();
  const cancelling = f.delayCancellation();
  const controller = new AbortController();
  const clock = new FakeClock();
  const begun = Promise.withResolvers<void>();
  const finishTrigger = Promise.withResolvers<void>();
  let triggers = 0;
  const download = f.page.waitForDownload(
    async () => {
      triggers++;
      f.begin(firstGuid);
      begun.resolve();
      await finishTrigger.promise;
    },
    { adapter: f.adapter, ctx: { clock, signal: controller.signal, deadline: 1000 } }
  );
  await begun.promise;
  if (reason === 'cancelled') controller.abort();
  else clock.advance(1000);
  await expect(download).rejects.toMatchObject({ capability: reason });
  await cancelling;
  expect(existsSync(f.directory)).toBe(true);
  f.progress(firstGuid, { state: 'canceled' });
  await waitUntil(() => !existsSync(f.directory), { interval: 5 });
  await expectCleanup(f);
  expect(f.calls).toContainEqual({
    method: 'Browser.cancelDownload',
    params: { guid: firstGuid },
    session: null,
  });
  finishTrigger.resolve();
  f.progress(firstGuid);
  await expect(
    f.page.waitForDownload(
      async () => {
        triggers++;
      },
      { adapter: f.adapter }
    )
  ).rejects.toBeInstanceOf(CapabilityError);
  expect(triggers).toBe(1);
  expect(clock.pendingSleeps).toBe(0);
});

test('checks the actual file size when CDP byte counts understate the limit', async () => {
  const f = fixture(1);
  await expect(
    f.page.waitForDownload(
      async () => {
        f.begin(firstGuid);
        await writeFile(join(f.directory, firstGuid), Uint8Array.of(1, 2));
        f.progress(firstGuid, { receivedBytes: 1, totalBytes: 1 });
      },
      { adapter: f.adapter }
    )
  ).rejects.toThrow('1-byte limit');
  await expectCleanup(f);
});

test('keeps staging until a canceled oversized transfer stops writing', async () => {
  const f = fixture(1);
  const cancelling = f.delayCancellation();
  const result = f.page
    .waitForDownload(
      async () => {
        f.begin(firstGuid);
        f.progress(firstGuid, { state: 'inProgress', totalBytes: 2, receivedBytes: 0 });
      },
      { adapter: f.adapter, timeout: 3000 }
    )
    .catch((error: unknown) => error);
  await cancelling;
  try {
    const early = await Promise.race([
      result.then(() => 'rejected'),
      Bun.sleep(30).then(() => 'waiting'),
    ]);
    expect(early).toBe('waiting');
    await writeFile(join(f.directory, `${firstGuid}.crdownload`), Uint8Array.of(1, 2));
  } finally {
    f.progress(firstGuid, { state: 'canceled' });
  }
  expect(await result).toMatchObject({
    capability: 'download',
    message: 'Download exceeds the 1-byte limit',
  });
  await expectCleanup(f);
});

test('refuses path-shaped GUIDs and symlink staging entries', async () => {
  const invalid = fixture();
  await expect(
    invalid.page.waitForDownload(
      async () => {
        invalid.begin('../outside.bin');
      },
      { adapter: invalid.adapter }
    )
  ).rejects.toThrow('Invalid download GUID');
  await expectCleanup(invalid);

  const outside = await mkdtemp(join(tmpdir(), 'browser-pilot-download-control-'));
  const marker = join(outside, 'unowned.bin');
  const f = fixture();
  try {
    await writeFile(marker, 'outside');
    await expect(
      f.page.waitForDownload(
        async () => {
          f.begin(firstGuid);
          await symlink(marker, join(f.directory, firstGuid));
          f.progress(firstGuid, { filePath: marker });
        },
        { adapter: f.adapter }
      )
    ).rejects.toMatchObject({ code: 'ELOOP' });
    expect(await readFile(marker, 'utf8')).toBe('outside');
    await expectCleanup(f);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
