import { describe, expect, mock, test } from 'bun:test';
import { Page } from '../../src/browser/page.ts';
import type { CDPClient, CDPSendOptions } from '../../src/cdp/client.ts';

function navigationFixture(
  navigate: (emit: (method: string, params: Record<string, unknown>) => void) => unknown,
  frameTree?: Promise<unknown>
) {
  type Handler = (params: Record<string, unknown>) => void;
  const handlers = new Map<string, Handler>();
  const emit = (method: string, params: Record<string, unknown>) => handlers.get(method)?.(params);
  const send = mock(
    async (
      method: string,
      _params?: Record<string, unknown>,
      _sessionId?: string,
      _options?: CDPSendOptions
    ) => {
      if (method === 'Page.getFrameTree') {
        return frameTree ?? { frameTree: { frame: { id: 'main', loaderId: 'old-loader' } } };
      }
      if (method === 'Page.navigate' || method === 'Page.reload') return navigate(emit);
      throw new Error(`Unexpected command ${method}`);
    }
  );
  const cdp = {
    send,
    on: (method: string, handler: Handler) => handlers.set(method, handler),
    off: (method: string) => handlers.delete(method),
  } as unknown as CDPClient;
  return { page: new Page(cdp, 'target-1'), handlers, emit, send };
}

const destination = 'http://example.test/start';
const result = { frameId: 'main', loaderId: 'new-loader' };
const commit = {
  frame: { id: 'main', loaderId: 'new-loader', url: 'http://example.test/redirected' },
};
const load = { frameId: 'main', loaderId: 'new-loader', name: 'load' };
const redirectRequest = {
  frameId: 'main',
  url: 'http://example.test/client-redirect',
  reason: 'scriptInitiated',
  disposition: 'currentTab',
};
const redirectStart = {
  frameId: redirectRequest.frameId,
  url: redirectRequest.url,
  loaderId: 'client-redirect-loader',
  navigationType: 'differentDocument',
};

describe('Page navigation', () => {
  test('reload ignores a stale same-document event and waits for the new loader', async () => {
    const { page, handlers, emit } = navigationFixture((notify) => {
      notify('Page.navigatedWithinDocument', { frameId: 'main', url: `${destination}#old` });
      notify('Page.frameStartedNavigating', {
        ...result,
        url: destination,
        navigationType: 'reload',
      });
    });
    const pending = page.reload({ timeout: 1000, waitUntil: 'load' });
    await Bun.sleep(10);
    expect(page.getLastNavigationMilestone()).toBeUndefined();
    emit('Page.frameNavigated', commit);
    emit('Page.lifecycleEvent', load);
    await pending;
    expect(page.getLastNavigationMilestone()).toBe('load');
    expect(handlers.size).toBe(0);
  });

  test.each([
    'before calling',
    'before dispatch',
  ] as const)('canceling goto %s sends no navigation command', async (when) => {
    const { page, handlers, send } = navigationFixture(() => result);
    const controller = new AbortController();
    const reason = new Error('caller canceled navigation');
    if (when === 'before calling') controller.abort(reason);
    const pending = page.goto(destination, { signal: controller.signal });
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(
      send.mock.calls.some(
        ([method]) => method === 'Page.navigate' || method === 'Page.stopLoading'
      )
    ).toBe(false);
    if (when === 'before calling') expect(send).not.toHaveBeenCalled();
    expect(handlers.size).toBe(0);
  });

  test('canceling a direct navigation wait releases its handlers without stopping the browser', async () => {
    const { page, handlers, send } = navigationFixture(() => result);
    const controller = new AbortController();
    const reason = new Error('caller canceled the wait');
    const pending = page.waitForNavigation({ signal: controller.signal, timeout: 5000 });
    expect(handlers.size).toBeGreaterThan(0);
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(handlers.size).toBe(0);
    expect(send.mock.calls.map(([method]) => method)).toEqual(['Page.getFrameTree']);
    expect(send.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
  });

  test('canceling an older goto leaves the newer navigation in flight', async () => {
    const bothDispatched = Promise.withResolvers<void>();
    let dispatched = 0;
    const { page, send } = navigationFixture(() => {
      if (++dispatched === 2) bothDispatched.resolve();
      return result;
    });
    const older = new AbortController();
    const newer = new AbortController();
    const first = page.goto(destination, { signal: older.signal });
    const second = page.goto(`${destination}/newer`, { signal: newer.signal });
    await bothDispatched.promise;

    older.abort(new Error('older navigation canceled'));
    await expect(first).rejects.toThrow('older navigation canceled');
    expect(send.mock.calls.filter(([method]) => method === 'Page.stopLoading')).toHaveLength(0);

    newer.abort(new Error('newer navigation canceled'));
    await expect(second).rejects.toThrow('newer navigation canceled');
    expect(send.mock.calls.filter(([method]) => method === 'Page.stopLoading')).toHaveLength(1);
  });

  test('batch cancellation reaches an armed navigation wait and stops later steps', async () => {
    const { page, handlers, send } = navigationFixture(() => result);
    const controller = new AbortController();
    const pending = page.batch(
      [
        { action: 'wait', waitFor: 'navigation', timeout: 1000 },
        { action: 'goto', url: destination },
      ],
      { signal: controller.signal, onFail: 'continue' }
    );
    await Bun.sleep(10);
    expect(handlers.size).toBeGreaterThan(0);
    controller.abort(new Error('batch wait canceled'));

    expect(await pending).toMatchObject({
      success: false,
      stoppedAtIndex: 0,
      steps: [{ success: false, error: 'batch wait canceled', retryDecisionReason: 'cancelled' }],
    });
    expect(handlers.size).toBe(0);
    expect(send.mock.calls.map(([method]) => method)).toEqual(['Page.getFrameTree']);
  });

  test('binds an early redirected commit to the command reply even with pending frame metadata', async () => {
    const { page, handlers, send } = navigationFixture(
      (emit) => {
        emit('Page.frameStartedNavigating', {
          frameId: 'main',
          loaderId: 'new-loader',
          url: destination,
          navigationType: 'differentDocument',
        });
        emit('Page.frameNavigated', {
          frame: {
            id: 'main',
            loaderId: 'superseded-loader',
            url: 'chrome-error://chromewebdata/',
            unreachableUrl: 'http://example.test/old',
          },
        });
        emit('Page.frameNavigated', commit);
        return result;
      },
      new Promise(() => {})
    );

    await page.goto(destination, { timeout: 120_000, waitUntil: 'commit' });

    const call = send.mock.calls.find(([method]) => method === 'Page.navigate')!;
    expect(call.slice(0, 3)).toEqual(['Page.navigate', { url: destination }, undefined]);
    expect(call[3]?.timeout).toBeGreaterThan(119_000);
    expect(call[3]?.timeout).toBeLessThanOrEqual(120_000);
    expect(call[3]?.signal?.aborted).toBe(true);
    expect(page.getLastNavigationMilestone()).toBe('commit');
    expect(handlers.size).toBe(0);
  });

  test('ignores lifecycle events for other loaders or frames', async () => {
    const { page, emit } = navigationFixture((emit) => {
      emit('Page.frameNavigated', commit);
      emit('Page.lifecycleEvent', { ...load, loaderId: 'old-loader' });
      emit('Page.lifecycleEvent', { ...load, frameId: 'child' });
      return result;
    });
    let settled = false;
    const pending = page.goto(destination, { timeout: 500 }).then(() => {
      settled = true;
    });
    await Bun.sleep(10);
    expect(settled).toBe(false);
    emit('Page.lifecycleEvent', load);
    await pending;
    expect(page.getLastNavigationMilestone()).toBe('load');
  });

  test('waits for an immediate client redirect to load and ignores the original loader', async () => {
    const { page, emit, handlers } = navigationFixture((emit) => {
      emit('Page.frameNavigated', commit);
      emit('Page.frameRequestedNavigation', redirectRequest);
      emit('Page.frameStartedNavigating', redirectStart);
      emit('Page.frameClearedScheduledNavigation', { frameId: 'main' });
      emit('Page.lifecycleEvent', load);
      return result;
    });
    let settled = false;
    const pending = page.goto(destination, { timeout: 500 }).finally(() => {
      settled = true;
    });
    void pending.catch(() => {});

    await Bun.sleep(10);
    expect(settled).toBe(false);
    emit('Page.frameNavigated', { frame: { ...commit.frame, loaderId: redirectStart.loaderId } });
    emit('Page.lifecycleEvent', { ...load, loaderId: redirectStart.loaderId });
    await pending;
    expect(page.getLastNavigationMilestone()).toBe('load');
    expect(handlers.size).toBe(0);
  });

  test('rejects a replacement after its redirect request was canceled', async () => {
    const { page } = navigationFixture((emit) => {
      emit('Page.frameNavigated', commit);
      emit('Page.frameRequestedNavigation', redirectRequest);
      emit('Page.frameClearedScheduledNavigation', { frameId: 'main' });
      emit('Page.frameStartedNavigating', redirectStart);
      return result;
    });
    await expect(page.goto(destination, { timeout: 200 })).rejects.toThrow('superseded');
  });

  test('times out when the redirect never reaches the awaited milestone', async () => {
    const { page, handlers } = navigationFixture((emit) => {
      emit('Page.frameNavigated', commit);
      emit('Page.frameRequestedNavigation', redirectRequest);
      emit('Page.frameStartedNavigating', redirectStart);
      emit('Page.lifecycleEvent', load);
      return result;
    });
    await expect(page.goto(destination, { timeout: 40 })).rejects.toThrow('timed out after 40ms');
    expect(handlers.size).toBe(0);
  });

  test('rejects a loader replaced before the command reply even after its early load', async () => {
    const { page, handlers } = navigationFixture((emit) => {
      emit('Page.frameNavigated', commit);
      emit('Page.lifecycleEvent', load);
      emit('Page.frameStartedNavigating', {
        frameId: 'main',
        loaderId: 'replacement-loader',
        url: destination,
        navigationType: 'differentDocument',
      });
      return result;
    });
    await expect(page.goto(destination, { timeout: 200 })).rejects.toThrow('superseded');
    expect(page.getLastNavigationMilestone()).toBeUndefined();
    expect(handlers.size).toBe(0);
  });

  test('uses the command network error before accepting any buffered load', async () => {
    const { page, handlers } = navigationFixture((emit) => {
      emit('Page.frameNavigated', commit);
      emit('Page.lifecycleEvent', load);
      return { ...result, errorText: 'net::ERR_CONNECTION_REFUSED' };
    });
    await expect(page.goto(destination, { timeout: 200 })).rejects.toThrow(
      'net::ERR_CONNECTION_REFUSED'
    );
    expect(handlers.size).toBe(0);
  });

  test.each([
    'timeout',
    'send rejection',
  ] as const)('clears listeners and old frame state on %s', async (failure) => {
    const mockPage = navigationFixture(() => {
      if (failure === 'send rejection') throw new Error('send rejected');
      return result;
    });
    const { page, handlers, send } = mockPage;
    const state = page as unknown as { currentFrame: string | null; rootNodeId: number | null };
    state.currentFrame = '#old';
    state.rootNodeId = 41;

    await expect(page.goto(destination, { timeout: 40 })).rejects.toThrow(
      failure === 'timeout' ? 'timed out' : 'send rejected'
    );
    expect(handlers.size).toBe(0);
    const metadata = send.mock.calls.find(([method]) => method === 'Page.getFrameTree');
    expect(metadata?.[3]?.signal?.aborted).toBe(true);
    expect(state.rootNodeId).toBeNull();
    expect(page.getCurrentFrame()).toBeNull();
  });
});
