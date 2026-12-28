/**
 * Unit tests for element, readiness and navigation waits.
 *
 * waitForElement is a thin wrapper over waitForAnyElement, so element-wait
 * behavior is tested on waitForAnyElement and only forwarding on the wrapper.
 */

import { describe, expect, mock, test } from 'bun:test';
import {
  type WaitOptions,
  type WaitState,
  waitForAnyElement,
  waitForElement,
  waitForNavigation,
  waitForReady,
} from '../../src/wait/strategies.ts';

type ElementState = 'visible' | 'css-hidden' | 'absent';

/**
 * Mock CDP client answering the visibility, attachment and static-page probes.
 *
 * @param element - element state for the nth check (1-based) of a selector
 * @param pageStatic - static-page probe result; 'error' makes the probe fail
 */
function createMockCDP(
  element: (check: number, expression: string) => ElementState,
  pageStatic: boolean | 'error' = false
) {
  const calls = { checks: 0, staticProbes: 0, contextIds: [] as unknown[] };
  const send = async (_method: string, params: Record<string, unknown>) => {
    const expression = String(params['expression']);
    calls.contextIds.push(params['contextId']);
    if (expression.includes('MutationObserver')) {
      calls.staticProbes++;
      if (pageStatic === 'error') throw new Error('CDP connection lost');
      return { result: { value: pageStatic } };
    }
    const state = element(++calls.checks, expression);
    const value = expression.includes('bpElementVisible')
      ? state === 'visible'
      : state !== 'absent';
    return { result: { value } };
  };
  return { calls, cdp: { send } as never };
}

describe('waitForAnyElement', () => {
  test.each<[WaitState, ElementState[]]>([
    ['visible', ['visible']],
    ['attached', ['visible', 'css-hidden']],
    ['hidden', ['css-hidden', 'absent']],
    ['detached', ['absent']],
  ])('state %s is satisfied only by %p', async (state, satisfiedBy) => {
    for (const element of ['visible', 'css-hidden', 'absent'] as const) {
      const { cdp } = createMockCDP(() => element);
      const result = await waitForAnyElement(cdp, ['#el'], { state, timeout: 0 });
      expect({ element, success: result.success }).toEqual({
        element,
        success: satisfiedBy.includes(element),
      });
    }
  });

  test('checks selectors in order and stops at the first match, with default options', async () => {
    const { calls, cdp } = createMockCDP((_check, expression) =>
      expression.includes('#first') ? 'absent' : 'visible'
    );

    const result = await waitForAnyElement(cdp, ['#first', '#second', '#third']);

    expect(result).toMatchObject({ success: true, selector: '#second' });
    expect(calls).toMatchObject({ checks: 2, staticProbes: 0 });
  });

  test('times out when nothing matches', async () => {
    const { cdp } = createMockCDP(() => 'absent');
    const result = await waitForAnyElement(cdp, ['#a', '#b'], { timeout: 30, pollInterval: 1 });
    expect(result.success).toBe(false);
    expect(result.waitedMs).toBeGreaterThanOrEqual(30);
    expect(result.selector).toBeUndefined();
  });

  test('rejects an unknown state', async () => {
    const { cdp } = createMockCDP(() => 'absent');
    await expect(
      waitForAnyElement(cdp, ['#el'], { state: 'invalid-state' as never })
    ).rejects.toThrow('Unhandled wait state');
  });

  test.each<WaitState>([
    'visible',
    'attached',
  ])('fast-fail on a static page rechecks once and gives up for %s', async (state) => {
    const { calls, cdp } = createMockCDP(() => 'absent', true);

    const result = await waitForAnyElement(cdp, ['#a', '#b'], {
      fastFail: true,
      state,
      contextId: 42,
      timeout: 4000,
      pollInterval: 1,
    });

    expect(result.success).toBe(false);
    expect(result.selector).toBeUndefined();
    expect(calls).toEqual({ checks: 4, staticProbes: 1, contextIds: [42, 42, 42, 42, 42] });
  });

  test('fast-fail accepts an element that appears during the static-page probe', async () => {
    const { cdp } = createMockCDP((check) => (check >= 2 ? 'visible' : 'absent'), true);
    const result = await waitForAnyElement(cdp, ['#appears'], { fastFail: true, timeout: 4000 });
    expect(result).toMatchObject({ success: true, selector: '#appears' });
  });

  // Each case matches only on the fourth check, so giving up after the probe fails it.
  test.each<
    [string, { pageStatic?: boolean | 'error'; probes?: number; wait?: Partial<WaitOptions> }]
  >([
    ['the page is dynamic', { pageStatic: false, probes: 1 }],
    ['the static-page probe fails', { pageStatic: 'error', probes: 1 }],
    ['fast-fail was not requested', { wait: { fastFail: false } }],
    ['the timeout is below 300ms', { wait: { timeout: 299 } }],
    ['waiting for hidden', { wait: { state: 'hidden' } }],
    ['waiting for detached', { wait: { state: 'detached' } }],
  ])('keeps polling when %s', async (_reason, { pageStatic = true, probes = 0, wait = {} }) => {
    const waitsForAbsence = wait.state !== undefined;
    const { calls, cdp } = createMockCDP(
      (check) => (check >= 4 !== waitsForAbsence ? 'visible' : 'absent'),
      pageStatic
    );

    const result = await waitForAnyElement(cdp, ['#el'], {
      fastFail: true,
      timeout: 4000,
      pollInterval: 1,
      ...wait,
    });

    expect(result).toMatchObject({ success: true, selector: '#el' });
    expect(result.waitedMs).toBeGreaterThan(0);
    expect(calls).toMatchObject({ checks: 4, staticProbes: probes });
  });
});

test('waitForElement forwards its selector and options', async () => {
  const { calls, cdp } = createMockCDP((_check, expression) =>
    expression.includes('"#el"') ? 'css-hidden' : 'absent'
  );
  const options = { state: 'attached', contextId: 42, fastFail: true, timeout: 4000 } as const;

  expect(await waitForElement(cdp, '#el', options)).toEqual({
    success: true,
    waitedMs: expect.any(Number),
  });
  expect(calls).toEqual({ checks: 1, staticProbes: 0, contextIds: [42] });

  const missing = createMockCDP(() => 'absent', true);
  expect((await waitForElement(missing.cdp, '#el', options)).success).toBe(false);
  expect(missing.calls).toMatchObject({ checks: 2, staticProbes: 1 });

  // Without the caller's timeout this would poll for the 30s default.
  const absent = createMockCDP(() => 'absent');
  expect((await waitForElement(absent.cdp, '#el', { timeout: 0 })).success).toBe(false);
});

describe('semantic readiness and correlated navigation', () => {
  function createReadinessCDP() {
    const handlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();
    let hydrationChecks = 0;
    let quietChecks = 0;
    const cdp = {
      send: mock((method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') {
          return Promise.resolve({ frameTree: { frame: { id: 'main', loaderId: 'old-loader' } } });
        }
        if (method === 'Runtime.evaluate') {
          const expression = String(params?.['expression'] ?? '');
          if (expression === 'location.href') {
            return Promise.resolve({ result: { value: 'https://example.test/start' } });
          }
          if (expression.includes('__browserPilotReadinessState')) {
            quietChecks++;
            return Promise.resolve({ result: { value: quietChecks > 3 ? 50 : 0 } });
          }
          if (expression.includes('deepQuery')) {
            hydrationChecks++;
            return Promise.resolve({ result: { value: hydrationChecks >= 3 } });
          }
          return Promise.resolve({ result: { value: true } });
        }
        return Promise.resolve({});
      }),
      on: mock((event: string, handler: (params: Record<string, unknown>) => void) => {
        let bucket = handlers.get(event);
        if (!bucket) {
          bucket = new Set();
          handlers.set(event, bucket);
        }
        bucket.add(handler);
      }),
      off: mock((event: string, handler: (params: Record<string, unknown>) => void) => {
        handlers.get(event)?.delete(handler);
      }),
      emit(event: string, params: Record<string, unknown>) {
        for (const handler of handlers.get(event) ?? []) handler(params);
      },
    };
    return cdp;
  }

  test('keeps polling through an empty initial snapshot until delayed hydration is visible', async () => {
    const cdp = createReadinessCDP();
    const result = await waitForReady(cdp as never, {
      any: ['#hydrated-control'],
      timeout: 200,
      pollInterval: 5,
    });

    expect(result.success).toBe(true);
    expect(result.waitedMs).toBeGreaterThanOrEqual(5);
  });

  test('requires a DOM quiet period while the page continues polling', async () => {
    const cdp = createReadinessCDP();
    const result = await waitForReady(cdp as never, {
      any: ['#hydrated-control'],
      stableForMs: 20,
      timeout: 200,
      pollInterval: 5,
    });

    expect(result.success).toBe(true);
    expect(result.waitedMs).toBeGreaterThanOrEqual(15);
  });

  test('ignores child-frame lifecycle events when waiting for the main page load', async () => {
    const cdp = createReadinessCDP();
    const navigation = waitForNavigation(cdp as never, {
      timeout: 200,
      waitUntil: 'load',
    });
    await Promise.resolve();
    await Promise.resolve();

    cdp.emit('Page.frameNavigated', {
      frame: { id: 'child', parentId: 'main', url: 'https://child.test', loaderId: 'child-loader' },
    });
    cdp.emit('Page.lifecycleEvent', {
      frameId: 'child',
      loaderId: 'child-loader',
      name: 'load',
    });
    let settled = false;
    void navigation.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    cdp.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://example.test/next', loaderId: 'main-loader' },
    });
    cdp.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'main-loader',
      name: 'load',
    });
    await expect(navigation).resolves.toMatchObject({ success: true, milestone: 'load' });
  });
});

describe('navigation metadata races', () => {
  type EventHandler = (params: Record<string, unknown>) => void;

  function createDelayedNavigationCDP() {
    const handlers = new Map<string, Set<EventHandler>>();
    let releaseFrame!: (value: unknown) => void;
    const frameResponse = new Promise<unknown>((resolve) => {
      releaseFrame = resolve;
    });
    const cdp = {
      send: mock((method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') return frameResponse;
        if (method === 'Runtime.evaluate' && params?.['expression'] === 'location.href') {
          return Promise.resolve({ result: { value: 'https://example.test/start' } });
        }
        return Promise.resolve({});
      }),
      on: mock((event: string, handler: EventHandler) => {
        const bucket = handlers.get(event) ?? new Set<EventHandler>();
        bucket.add(handler);
        handlers.set(event, bucket);
      }),
      off: mock((event: string, handler: EventHandler) => {
        handlers.get(event)?.delete(handler);
      }),
      emit(event: string, params: Record<string, unknown>) {
        for (const handler of handlers.get(event) ?? []) handler(params);
      },
      releaseMetadata() {
        releaseFrame({ frameTree: { frame: { id: 'main', loaderId: 'old-loader' } } });
      },
    };
    return cdp;
  }

  async function flushMetadataRequest(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  test('replays a main-frame commit and load seen before metadata is ready', async () => {
    const cdp = createDelayedNavigationCDP();
    const navigation = waitForNavigation(cdp as never, { timeout: 200, waitUntil: 'load' });
    await flushMetadataRequest();

    cdp.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://example.test/next', loaderId: 'new-loader' },
    });
    cdp.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'new-loader',
      name: 'load',
    });
    cdp.releaseMetadata();

    await expect(navigation).resolves.toMatchObject({ success: true, milestone: 'load' });
  });

  test('history BFCache restore and frame navigation satisfy the load milestone', async () => {
    const cdp = createDelayedNavigationCDP();
    const navigation = waitForNavigation(cdp as never, {
      timeout: 200,
      waitUntil: 'load',
      expectedUrl: 'https://example.test/previous',
    });
    await flushMetadataRequest();

    cdp.emit('Page.frameNavigated', {
      frame: {
        id: 'main',
        url: 'https://example.test/previous',
        loaderId: 'old-loader',
      },
    });
    cdp.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'old-loader',
      name: 'BackForwardCacheRestore',
    });
    cdp.releaseMetadata();

    await expect(navigation).resolves.toMatchObject({ success: true, milestone: 'load' });
  });

  test('history BFCache frameNavigated can satisfy load when no lifecycle pair fires', async () => {
    const cdp = createDelayedNavigationCDP();
    const navigation = waitForNavigation(cdp as never, {
      timeout: 200,
      waitUntil: 'load',
      expectedUrl: 'https://example.test/previous',
    });
    await flushMetadataRequest();
    cdp.releaseMetadata();
    await flushMetadataRequest();

    cdp.emit('Page.frameNavigated', {
      frame: {
        id: 'main',
        url: 'https://example.test/previous',
        loaderId: 'old-loader',
      },
    });

    await expect(navigation).resolves.toMatchObject({ success: true, milestone: 'load' });
  });

  test('a load event without a loader cannot satisfy a document load', async () => {
    const cdp = createDelayedNavigationCDP();
    const navigation = waitForNavigation(cdp as never, { timeout: 200, waitUntil: 'load' });
    await flushMetadataRequest();

    cdp.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://example.test/next', loaderId: 'new-loader' },
    });
    cdp.emit('Page.loadEventFired', {});
    cdp.releaseMetadata();

    let settled = false;
    void navigation.then(() => {
      settled = true;
    });
    await flushMetadataRequest();
    expect(settled).toBe(false);

    cdp.emit('Page.lifecycleEvent', { frameId: 'main', loaderId: 'new-loader', name: 'load' });
    await expect(navigation).resolves.toMatchObject({ success: true, milestone: 'load' });
  });

  test('delayed metadata buffers child milestones without satisfying the main-frame wait', async () => {
    const cdp = createDelayedNavigationCDP();
    const navigation = waitForNavigation(cdp as never, { timeout: 200, waitUntil: 'load' });
    await flushMetadataRequest();

    cdp.emit('Page.lifecycleEvent', {
      frameId: 'child',
      loaderId: 'child-loader',
      name: 'load',
    });
    cdp.releaseMetadata();

    let settled = false;
    void navigation.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    cdp.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://example.test/next', loaderId: 'new-loader' },
    });
    cdp.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'new-loader',
      name: 'load',
    });
    await expect(navigation).resolves.toMatchObject({ success: true, milestone: 'load' });
  });
});
