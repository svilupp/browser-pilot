import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Browser } from '../../browser/browser.ts';
import type { Download, DownloadAdapter, DownloadRequest } from '../../browser/types.ts';
import type { CDPClient } from '../../cdp/client.ts';
import type { TargetInfo } from '../../cdp/protocol.ts';
import { sessionScopeConnection } from '../../cdp/session-scope.ts';
import { withinBudget } from '../../core/budget.ts';
import type { OperationContext } from '../../core/execution.ts';
import { CapabilityError } from '../../core/ports.ts';

export interface NodeDownloadAdapterOptions {
  /** The host must own this direct local Chrome connection and its disposable default context. */
  ownedBrowser: Browser;
  /** Maximum bytes per download. Defaults to 32 MiB. */
  maxBytes?: number;
}

const CLEANUP_TIMEOUT = 1000;
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function budget(ctx: OperationContext) {
  if (ctx.signal.aborted) throw new CapabilityError('cancelled', 'Download cancelled');
  const timeout = ctx.deadline === undefined ? undefined : ctx.deadline - ctx.clock.now();
  if (timeout !== undefined && timeout <= 0)
    throw new CapabilityError('deadline', 'Download deadline exceeded');
  return { timeout, signal: ctx.signal };
}

function isLocalChrome(browser: Browser): boolean {
  try {
    const url = new URL(browser.wsUrl);
    return (
      browser.metadata?.['provider'] === 'generic' &&
      browser.metadata?.['ownership'] !== 'borrowed' &&
      url.protocol === 'ws:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      /^\/devtools\/browser\/[^/]+$/.test(url.pathname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

class DownloadStaging {
  readonly frames = new Set<string>();
  readonly ready: Promise<string>;
  private readonly lifetime = new AbortController();
  private directory?: string;
  private configured = false;

  constructor(readonly cdp: CDPClient) {
    this.ready = this.prepare();
  }

  private async prepare(): Promise<string> {
    const directory = await mkdtemp(resolve(tmpdir(), 'browser-pilot-download-'));
    this.directory = directory;
    if (this.lifetime.signal.aborted)
      throw new CapabilityError('download', 'Download staging released');
    this.configured = true;
    try {
      await this.cdp.send(
        'Browser.setDownloadBehavior',
        { behavior: 'allowAndName', downloadPath: directory, eventsEnabled: true },
        null,
        { signal: this.lifetime.signal }
      );
    } catch (cause) {
      throw Object.assign(
        new CapabilityError('download', 'Chrome could not configure download staging'),
        { cause }
      );
    }
    return directory;
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    await this.ready.catch(() => {});
    try {
      // Keep late in-page downloads out of Chrome's ambient download directory.
      if (this.configured && this.cdp.isConnected)
        await this.cdp.send(
          'Browser.setDownloadBehavior',
          { behavior: 'deny', eventsEnabled: false },
          null,
          { timeout: CLEANUP_TIMEOUT }
        );
    } finally {
      if (this.directory)
        await rm(this.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
    }
  }
}

interface BrowserDownloads {
  staging?: DownloadStaging;
  closing?: Promise<void>;
  seenGuids: Set<string>;
  uncertainFrames: Set<string>;
}

const browsers = new WeakMap<CDPClient, BrowserDownloads>();
const activeContexts = new Map<string, CDPClient>();

async function readGuidFile(
  directory: string,
  guid: string,
  maxBytes: number,
  ctx: OperationContext
): Promise<ArrayBuffer> {
  const options = budget(ctx);
  const file = await withinBudget(
    open(join(directory, guid), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
    options,
    (late) => late.close()
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1)
      throw new CapabilityError('download', 'Download must be a regular staging file');
    if (info.size > maxBytes)
      throw new CapabilityError('download', `Download exceeds the ${maxBytes}-byte limit`);
    budget(ctx);
    const bytes = new Uint8Array(new ArrayBuffer(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      budget(ctx);
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new CapabilityError('download', 'Incomplete download file');
      offset += bytesRead;
    }
    if ((await file.stat()).size !== info.size)
      throw new CapabilityError('download', 'Download file changed while reading');
    return bytes.buffer;
  } finally {
    await file.close();
  }
}

async function captureDownload(
  staging: DownloadStaging,
  frameId: string,
  request: DownloadRequest,
  maxBytes: number,
  ctx: OperationContext,
  browser: BrowserDownloads
): Promise<Download> {
  const directory = await withinBudget(staging.ready, budget(ctx));
  const cdp = staging.cdp;
  let guid: string | undefined;
  let filename = 'unknown';
  let triggered = false;
  let triggerSettled = false;
  let ambiguous = false;
  let listening = true;
  let reading: Promise<ArrayBuffer> | undefined;
  const pendingGuids = new Set<string>();
  let transfersStopped: (() => void) | undefined;
  let complete!: (guid: string) => void;
  let fail!: (error: Error) => void;
  const completed = new Promise<string>((resolve) => {
    complete = resolve;
  });
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });

  const onEvent: Parameters<CDPClient['onAny']>[0] = (method, params, sessionId) => {
    if (sessionId !== undefined || !triggered) return;
    const eventGuid = params['guid'];
    if (listening && method === 'Browser.downloadWillBegin' && params['frameId'] === frameId) {
      if (typeof eventGuid !== 'string' || eventGuid.length !== 36 || !GUID.test(eventGuid)) {
        fail(new CapabilityError('download', 'Invalid download GUID'));
        return;
      }
      if (browser.seenGuids.has(eventGuid)) return;
      browser.seenGuids.add(eventGuid);
      pendingGuids.add(eventGuid);
      if (guid !== undefined) {
        ambiguous = true;
        fail(new CapabilityError('download', 'Multiple downloads started in the initiating frame'));
        return;
      }
      guid = eventGuid;
      const suggested = params['suggestedFilename'];
      if (typeof suggested === 'string') filename = suggested;
    } else if (
      method === 'Browser.downloadProgress' &&
      typeof eventGuid === 'string' &&
      pendingGuids.has(eventGuid)
    ) {
      const state = params['state'];
      if (state === 'completed' || state === 'canceled') {
        pendingGuids.delete(eventGuid);
        if (pendingGuids.size === 0) transfersStopped?.();
      }
      if (!listening || eventGuid !== guid) return;
      const { totalBytes, receivedBytes } = params;
      if (
        (typeof totalBytes === 'number' && totalBytes > maxBytes) ||
        (typeof receivedBytes === 'number' && receivedBytes > maxBytes)
      ) {
        fail(new CapabilityError('download', `Download exceeds the ${maxBytes}-byte limit`));
      } else if (state === 'canceled') {
        fail(new CapabilityError('download', 'Chrome canceled the download'));
      } else if (state === 'completed') {
        complete(eventGuid);
      }
    }
  };

  const options = budget(ctx);
  cdp.onAny(onEvent);
  try {
    const trigger = Promise.resolve()
      .then(() => {
        budget(ctx);
        if (!request.cdp.sessionId || !cdp.hasSession(request.cdp.sessionId))
          throw new CapabilityError('download', 'Download frame detached before the trigger');
        triggered = true;
        return request.trigger();
      })
      .finally(() => {
        triggerSettled = true;
      });
    const result = Promise.all([trigger, completed]).then(async ([, completedGuid]) => {
      if (!listening) throw new CapabilityError('download', 'Download observation ended');
      reading = readGuidFile(directory, completedGuid, maxBytes, ctx);
      const bytes = await reading;
      return { filename, content: async () => bytes.slice(0) };
    });
    return await withinBudget(Promise.race([result, failed]), options);
  } finally {
    listening = false;
    // A late begin from an inconclusive trigger is indistinguishable from the
    // next trigger in the same frame. Require a fresh frame in that case.
    if (triggered && (!guid || !triggerSettled || ambiguous)) browser.uncertainFrames.add(frameId);
    try {
      if (pendingGuids.size > 0 && cdp.isConnected) {
        // The cancel command can reply while the transfer still has staging work pending.
        const stopped = new Promise<void>((resolve) => {
          transfersStopped = resolve;
        });
        const cancel = Array.from(pendingGuids, (guid) =>
          cdp
            .send('Browser.cancelDownload', { guid }, null, { timeout: CLEANUP_TIMEOUT })
            .catch(() => {})
        );
        await withinBudget(Promise.all([stopped, ...cancel]), { timeout: CLEANUP_TIMEOUT }).catch(
          () => {}
        );
      }
      await reading?.catch(() => {});
    } finally {
      cdp.offAny(onEvent);
    }
  }
}

/**
 * Download capability for the host's disposable local Chrome default context.
 * When the last capture finishes, Chrome denies downloads until another capture is armed.
 */
export function createNodeDownloadAdapter(options: NodeDownloadAdapterOptions): DownloadAdapter {
  const { ownedBrowser, maxBytes = 32 * 1024 * 1024 } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError('maxBytes must be a non-negative safe integer');

  return {
    async capture(request, ctx) {
      const cdp = ownedBrowser?.cdpClient;
      if (
        !cdp ||
        !isLocalChrome(ownedBrowser) ||
        sessionScopeConnection(request.cdp) !== cdp ||
        !request.cdp.sessionId ||
        !cdp.hasSession(request.cdp.sessionId) ||
        typeof constants.O_NOFOLLOW !== 'number'
      )
        throw new CapabilityError(
          'download',
          'Downloads require the explicitly owned local Chrome connection'
        );

      const sendOptions = budget(ctx);
      const [{ targetInfo }, { defaultBrowserContextId }, { frameTree }] = await Promise.all([
        request.cdp.send<{ targetInfo?: TargetInfo }>(
          'Target.getTargetInfo',
          undefined,
          undefined,
          sendOptions
        ),
        cdp.send<{ defaultBrowserContextId?: string }>(
          'Target.getBrowserContexts',
          undefined,
          null,
          sendOptions
        ),
        request.cdp.send<{ frameTree?: { frame?: { id?: string } } }>(
          'Page.getFrameTree',
          undefined,
          undefined,
          sendOptions
        ),
      ]).catch(() => {
        budget(ctx);
        throw new CapabilityError(
          'download',
          'Could not verify the owned Chrome context and frame'
        );
      });
      const frameId = frameTree?.frame?.id;
      if (
        targetInfo?.type !== 'page' ||
        targetInfo.targetId !== request.targetId ||
        typeof defaultBrowserContextId !== 'string' ||
        !defaultBrowserContextId ||
        targetInfo.browserContextId !== defaultBrowserContextId ||
        typeof frameId !== 'string' ||
        !frameId
      )
        throw new CapabilityError(
          'download',
          'Download source is outside the owned default context'
        );

      let state = browsers.get(cdp);
      if (!state) {
        state = { seenGuids: new Set(), uncertainFrames: new Set() };
        browsers.set(cdp, state);
      }
      if (state.closing) await withinBudget(state.closing, budget(ctx));
      budget(ctx);
      const owner = activeContexts.get(defaultBrowserContextId);
      if (
        (owner && owner !== cdp) ||
        state.staging?.frames.has(frameId) ||
        state.uncertainFrames.has(frameId)
      )
        throw new CapabilityError(
          'download',
          'Another download may belong to this frame or context'
        );

      state.staging ??= new DownloadStaging(cdp);
      const staging = state.staging;
      activeContexts.set(defaultBrowserContextId, cdp);
      staging.frames.add(frameId);
      try {
        return await captureDownload(staging, frameId, request, maxBytes, ctx, state);
      } finally {
        staging.frames.delete(frameId);
        if (staging.frames.size === 0) {
          state.staging = undefined;
          const closing = staging
            .close()
            .finally(() => {
              activeContexts.delete(defaultBrowserContextId);
            })
            .then(() => {
              state.closing = undefined;
            });
          state.closing = closing;
          await closing;
        }
      }
    },
  };
}
