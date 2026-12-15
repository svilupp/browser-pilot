import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FakeClock } from '../../src/adapters/memory/index.ts';
import { createNodeDownloadAdapter } from '../../src/adapters/node/index.ts';
import type { CDPClient } from '../../src/cdp/client.ts';
import { createSessionScopedCDP } from '../../src/cdp/session-scope.ts';
import { type Browser, CapabilityError, type DownloadAdapter, Page } from '../../src/core/index.ts';
import { waitUntil } from '../utils/retry.ts';

const firstGuid = '00000000-0000-4000-8000-000000000001';
const secondGuid = '00000000-0000-4000-8000-000000000002';
const frame = 'page-frame';

function fixture(
  maxBytes?: number,
  context = randomUUID(),
  targetId = frame,
  wsUrl = 'ws://127.0.0.1:12345/devtools/browser/owned'
) {
  const onAny = new Set<Parameters<CDPClient['onAny']>[0]>();
  const preparing = Promise.withResolvers<void>();
  const cancelling = Promise.withResolvers<void>();
  const calls: Array<{
    method: string;
    params?: Record<string, unknown>;
    session?: string | null;
  }> = [];
  let directory = '';
  let connected = true;
  let configGate: Promise<void> | undefined;
  let deferCancellation = false;
  const denyErrors: Error[] = [];
  const emit = (method: string, params: Record<string, unknown>, session?: string) => {
    for (const handler of onAny) handler(method, params, session);
  };
  const cdp = {
    get isConnected() {
      return connected;
    },
    hasSession: (session: string) => connected && session === 'page-session',
    onAny: onAny.add.bind(onAny),
    offAny: onAny.delete.bind(onAny),
    async send(method: string, params?: Record<string, unknown>, session?: string | null) {
      calls.push({ method, params, session });
      switch (method) {
        case 'Target.getTargetInfo':
          return {
            targetInfo: { type: 'page', targetId, browserContextId: context },
          };
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: targetId } } };
        case 'Target.getBrowserContexts':
          return { defaultBrowserContextId: context };
        case 'Browser.setDownloadBehavior':
          if (params?.['behavior'] === 'allowAndName') {
            directory = String(params['downloadPath']);
            preparing.resolve();
            await configGate;
          }
          if (params?.['behavior'] === 'deny' && denyErrors.length > 0) throw denyErrors.shift();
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
    wsUrl,
  } as unknown as Browser;
  const page = new Page(createSessionScopedCDP(cdp, 'page-session'), targetId);
  const adapter: DownloadAdapter = createNodeDownloadAdapter({ ownedBrowser, maxBytes });
  return {
    adapter,
    page,
    context,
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
    failDenials(...errors: Error[]) {
      denyErrors.push(...errors);
    },
    disconnect() {
      connected = false;
    },
    begin(guid: string, frameId = targetId, session?: string) {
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
  await expect(lstat(dirname(f.directory))).rejects.toMatchObject({ code: 'ENOENT' });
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
  await waitUntil(() => !existsSync(dirname(f.directory)), { interval: 5 });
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
  await waitUntil(() => !existsSync(dirname(f.directory)), { interval: 5 });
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

test('removes staging recreated after Chrome reports a terminal download', async () => {
  const f = fixture(1);
  const result = f.page
    .waitForDownload(
      async () => {
        f.begin(firstGuid);
        f.progress(firstGuid, { state: 'canceled', totalBytes: 2 });
      },
      { adapter: f.adapter, timeout: 3000 }
    )
    .catch((error: unknown) => error);
  await f.preparing;
  await waitUntil(() => !existsSync(f.directory), { interval: 5 });
  try {
    expect((await lstat(dirname(f.directory))).isDirectory()).toBe(true);
    await mkdir(f.directory, { recursive: true, mode: 0o700 });
    await writeFile(join(f.directory, `${firstGuid}.crdownload`), Uint8Array.of(1, 2));
    expect(await result).toMatchObject({
      capability: 'download',
      message: 'Download exceeds the 1-byte limit',
    });
    await expectCleanup(f);
  } finally {
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('retries failed cleanup before another capture can use the context', async () => {
  const f = fixture();
  const denyError = new Error('Chrome deny failed');
  f.failDenials(denyError, denyError);
  let triggers = 0;
  const capture = (guid: string) =>
    f.page.waitForDownload(
      async () => {
        triggers++;
        f.begin(guid);
        await writeFile(join(f.directory, guid), 'exact');
        f.progress(guid);
      },
      { adapter: f.adapter }
    );
  expect(await capture(firstGuid).catch((error: unknown) => error)).toBe(denyError);
  const formerDirectory = f.directory;
  await expect(lstat(formerDirectory)).rejects.toMatchObject({ code: 'ENOENT' });

  const other = fixture(undefined, f.context);
  const blocked = await other.page
    .waitForDownload(
      async () => {
        triggers++;
        throw new Error('Another connection must stay fenced');
      },
      { adapter: other.adapter }
    )
    .catch((error: unknown) => error);
  expect(blocked).toMatchObject({ capability: 'download' });
  expect(other.calls.some((call) => call.method === 'Browser.setDownloadBehavior')).toBe(false);

  expect(await capture(secondGuid).catch((error: unknown) => error)).toBe(denyError);
  expect(triggers).toBe(1);
  const recovered = await capture(secondGuid);
  expect(new TextDecoder().decode(await recovered.content())).toBe('exact');
  expect(triggers).toBe(2);
  expect(
    f.calls
      .filter((call) => call.method === 'Browser.setDownloadBehavior')
      .map((call) => call.params?.['behavior'])
  ).toEqual(['allowAndName', 'deny', 'deny', 'deny', 'allowAndName', 'deny']);
  await expect(lstat(dirname(formerDirectory))).rejects.toMatchObject({ code: 'ENOENT' });
  await expectCleanup(f);
});

test('preserves the trigger error when staging cleanup also fails', async () => {
  const f = fixture();
  const primary = new Error('Trigger failed');
  f.failDenials(new Error('Chrome deny also failed'));
  const rejected = await f.page
    .waitForDownload(
      async () => {
        f.begin(firstGuid);
        f.progress(firstGuid);
        throw primary;
      },
      { adapter: f.adapter }
    )
    .catch((error: unknown) => error);
  expect(rejected).toBe(primary);
  await expect(lstat(f.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  const oldRoot = dirname(f.directory);
  const recovered = await f.page.waitForDownload(
    async () => {
      f.begin(secondGuid);
      await writeFile(join(f.directory, secondGuid), 'recovered');
      f.progress(secondGuid);
    },
    { adapter: f.adapter }
  );
  expect(new TextDecoder().decode(await recovered.content())).toBe('recovered');
  await expect(lstat(oldRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  await expectCleanup(f);
});

test('recovers staging cleanup on a verified reconnect before triggering a fresh tab', async () => {
  const f = fixture();
  const result = await f.page
    .waitForDownload(
      async () => {
        f.begin(firstGuid);
        await writeFile(join(f.directory, firstGuid), 'first');
        f.progress(firstGuid);
        f.disconnect();
      },
      { adapter: f.adapter }
    )
    .catch((error: unknown) => error);
  expect(result).toMatchObject({
    capability: 'download',
    message: 'Chrome disconnected before confirming download cleanup',
  });
  const previousRoot = dirname(f.directory);
  expect((await lstat(previousRoot)).isDirectory()).toBe(true);

  const foreign = fixture(
    undefined,
    f.context,
    'fresh',
    'ws://127.0.0.1:12345/devtools/browser/foreign'
  );
  const trigger = async () => {
    throw new Error('Unexpected trigger');
  };
  const refused = await foreign.page
    .waitForDownload(trigger, { adapter: foreign.adapter })
    .catch((error: unknown) => error);
  expect(refused).toMatchObject({ capability: 'download' });
  expect(foreign.calls.some((call) => call.method === 'Browser.setDownloadBehavior')).toBe(false);

  const reconnected = fixture(undefined, f.context, 'fresh');
  const denied = new Error('Reconnect cleanup failed');
  reconnected.failDenials(denied);
  expect(
    await reconnected.page
      .waitForDownload(trigger, { adapter: reconnected.adapter })
      .catch((error: unknown) => error)
  ).toBe(denied);
  expect((await lstat(previousRoot)).isDirectory()).toBe(true);
  const recovered = await reconnected.page.waitForDownload(
    async () => {
      await expect(lstat(previousRoot)).rejects.toMatchObject({ code: 'ENOENT' });
      reconnected.begin(secondGuid);
      await writeFile(join(reconnected.directory, secondGuid), 'reconnected');
      reconnected.progress(secondGuid);
    },
    { adapter: reconnected.adapter }
  );
  expect(new TextDecoder().decode(await recovered.content())).toBe('reconnected');
  expect(
    reconnected.calls
      .filter((call) => call.method === 'Browser.setDownloadBehavior')
      .map((call) => call.params?.['behavior'])
  ).toEqual(['deny', 'deny', 'allowAndName', 'deny']);
  await expectCleanup(reconnected);
});

test('reconnect cleanup keeps a frame fenced after an inconclusive trigger', async () => {
  const f = fixture();
  const primary = new Error('Inconclusive trigger');
  const original = await f.page
    .waitForDownload(
      async () => {
        f.disconnect();
        throw primary;
      },
      { adapter: f.adapter }
    )
    .catch((error: unknown) => error);
  expect(original).toBe(primary);
  const reconnected = fixture(undefined, f.context);
  const refused = await reconnected.page
    .waitForDownload(
      async () => {
        throw new Error('Unexpected trigger in an uncertain frame');
      },
      { adapter: reconnected.adapter }
    )
    .catch((error: unknown) => error);
  expect(refused).toMatchObject({ capability: 'download' });
  await expect(lstat(dirname(f.directory))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(
    reconnected.calls
      .filter((call) => call.method === 'Browser.setDownloadBehavior')
      .map((call) => call.params?.['behavior'])
  ).toEqual(['deny']);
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
