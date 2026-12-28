/**
 * BatchExecutor step dispatch and failure policy:
 * - Step forwarding, stop/continue, optional steps
 * - Simple timeout wait
 * - Page-level scroll
 * - Ref-based selectors
 */

import { describe, expect, jest, test } from 'bun:test';
import { BatchExecutor } from '../../src/actions/executor.ts';
import type { ActionType, Step } from '../../src/actions/types.ts';
import type { Page } from '../../src/browser/page.ts';

// Create a mock page for testing
function createMockPage() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const refMap = new Map<string, number>();
  let evaluateResult: unknown;
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let lastActionCoordinates: { x: number; y: number } | null = null;
  let lastActionBoundingBox: { x: number; y: number; width: number; height: number } | null = null;
  let lastActionTargetMetadata: {
    tagName?: string;
    inputType?: string;
    autocomplete?: string;
    sensitiveValue?: boolean;
  } | null = null;

  const page = {
    calls,
    refMap,
    targetId: 'page-target-1',
    cdpClient: {
      async send(method: string, params?: Record<string, unknown>) {
        cdpCalls.push({ method, params });
        if (method === 'Target.createTarget') {
          return { targetId: 'new-target-123' };
        }
        return {};
      },
    },
    get cdpCalls() {
      return cdpCalls;
    },

    setEvaluateResult(result: unknown) {
      evaluateResult = result;
    },

    async goto(url: string, options?: unknown) {
      calls.push({ method: 'goto', args: [url, options] });
    },

    async click(selector: string | string[], options?: unknown) {
      calls.push({ method: 'click', args: [selector, options] });
      return true;
    },

    async fill(selector: string | string[], value: string, options?: unknown) {
      calls.push({ method: 'fill', args: [selector, value, options] });
      return true;
    },

    async type(selector: string | string[], text: string, options?: unknown) {
      calls.push({ method: 'type', args: [selector, text, options] });
      return true;
    },

    async select(selectorOrConfig: unknown, valueOrOptions?: unknown, maybeOptions?: unknown) {
      calls.push({ method: 'select', args: [selectorOrConfig, valueOrOptions, maybeOptions] });
      return true;
    },

    async check(selector: string | string[], options?: unknown) {
      calls.push({ method: 'check', args: [selector, options] });
      return true;
    },

    async uncheck(selector: string | string[], options?: unknown) {
      calls.push({ method: 'uncheck', args: [selector, options] });
      return true;
    },

    async submit(selector: string | string[], options?: unknown) {
      calls.push({ method: 'submit', args: [selector, options] });
      return true;
    },

    async press(key: string) {
      calls.push({ method: 'press', args: [key] });
    },

    async focus(selector: string | string[], options?: unknown) {
      calls.push({ method: 'focus', args: [selector, options] });
      return true;
    },

    async hover(selector: string | string[], options?: unknown) {
      calls.push({ method: 'hover', args: [selector, options] });
      return true;
    },

    async scroll(selector: string | string[], options?: unknown) {
      calls.push({ method: 'scroll', args: [selector, options] });
      return true;
    },

    async waitFor(selector: string | string[], options?: unknown) {
      calls.push({ method: 'waitFor', args: [selector, options] });
      return true;
    },

    async waitForNavigation(options?: unknown) {
      calls.push({ method: 'waitForNavigation', args: [options] });
      return true;
    },

    async waitForNetworkIdle(options?: unknown) {
      calls.push({ method: 'waitForNetworkIdle', args: [options] });
      return true;
    },

    async snapshot() {
      calls.push({ method: 'snapshot', args: [] });
      return {
        url: 'https://example.com',
        title: 'Example',
        timestamp: new Date().toISOString(),
        accessibilityTree: [],
        interactiveElements: [],
        text: '',
      };
    },

    async forms() {
      calls.push({ method: 'forms', args: [] });
      return [
        {
          tag: 'input',
          type: 'text',
          id: 'name',
          name: 'name',
          value: '',
          required: true,
          disabled: false,
          label: 'Name',
        },
      ];
    },

    async screenshot(options?: unknown) {
      calls.push({ method: 'screenshot', args: [options] });
      return 'base64data';
    },

    async evaluate(expression: string) {
      calls.push({ method: 'evaluate', args: [expression] });
      return evaluateResult ?? { result: 'eval result' };
    },

    async switchToFrame(selector: string | string[], options?: unknown) {
      calls.push({ method: 'switchToFrame', args: [selector, options] });
      return true;
    },

    async switchToMain() {
      calls.push({ method: 'switchToMain', args: [] });
    },

    getLastMatchedSelector() {
      return undefined; // Mock returns undefined since we don't track actual matches
    },

    getLastActionCoordinates() {
      return lastActionCoordinates;
    },

    getLastActionBoundingBox() {
      return lastActionBoundingBox;
    },

    getLastActionTargetMetadata() {
      return lastActionTargetMetadata;
    },

    resetLastActionPosition() {
      lastActionCoordinates = null;
      lastActionBoundingBox = null;
      lastActionTargetMetadata = null;
    },

    reset() {
      calls.length = 0;
      refMap.clear();
      evaluateResult = undefined;
      cdpCalls.length = 0;
      lastActionCoordinates = null;
      lastActionBoundingBox = null;
      lastActionTargetMetadata = null;
    },
  };

  return page;
}

describe('Step forwarding', () => {
  test('calls the matching Page method with the step arguments, in order', async () => {
    const page = createMockPage();
    const result = await new BatchExecutor(page as unknown as Page).execute([
      { action: 'goto', url: 'https://example.com' },
      { action: 'click', selector: ['#primary', '.fallback'] },
      { action: 'fill', selector: '#input', value: 'text' },
      { action: 'type', selector: '#search', value: 'query', delay: 7 },
      { action: 'select', selector: '#dropdown', value: 'option1' },
      { action: 'check', selector: '#on' },
      { action: 'uncheck', selector: '#off' },
      { action: 'submit', selector: '#form', waitForNavigation: 'auto' },
      { action: 'press', key: 'Enter' },
      { action: 'snapshot' },
      { action: 'screenshot', format: 'png', fullPage: true },
      { action: 'evaluate', value: 'document.title' },
    ]);

    expect(result.success).toBe(true);
    const options = expect.any(Object);
    expect(page.calls.map(({ method, args }) => [method, ...args])).toEqual([
      ['goto', 'https://example.com', options],
      ['click', ['#primary', '.fallback'], options],
      ['fill', '#input', 'text', options],
      ['type', '#search', 'query', expect.objectContaining({ delay: 7 })],
      ['select', '#dropdown', 'option1', options],
      ['check', '#on', options],
      ['uncheck', '#off', options],
      ['submit', '#form', expect.objectContaining({ waitForNavigation: 'auto' })],
      ['press', 'Enter'],
      ['snapshot'],
      ['screenshot', expect.objectContaining({ format: 'png', fullPage: true })],
      ['evaluate', 'document.title'],
    ]);
  });

  test('gives each step its own timeout, or the batch timeout', async () => {
    jest.useFakeTimers(); // The clock stands still, so no time is spent before dispatch.
    try {
      const page = createMockPage();
      await new BatchExecutor(page as unknown as Page).execute(
        [
          { action: 'click', selector: '#a', timeout: 1234 },
          { action: 'click', selector: '#b' },
        ],
        { timeout: 5000 }
      );
      expect(page.calls.map(({ args }) => args[1])).toMatchObject([
        { timeout: 1234 },
        { timeout: 5000 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Failure policy', () => {
  test.each([
    ['stops at a failed step by default', {}, undefined, ['goto'], 1],
    ['stops when an optional step throws', { optional: true }, undefined, ['goto'], 1],
    ['runs later steps with onFail: continue', {}, 'continue', ['goto', 'fill'], undefined],
  ] as const)('%s', async (_name, step, onFail, methods, stoppedAtIndex) => {
    const page = createMockPage();
    page.click = async () => {
      throw new Error('Click failed');
    };
    const result = await new BatchExecutor(page as unknown as Page).execute(
      [
        { action: 'goto', url: 'https://example.com' },
        { action: 'click', selector: '#button', ...step },
        { action: 'fill', selector: '#input', value: 'hello' },
      ],
      { onFail }
    );
    expect(result.success).toBe(false);
    expect(result.stoppedAtIndex).toBe(stoppedAtIndex);
    expect(page.calls.map(({ method }) => method)).toEqual([...methods]);
    expect(result.steps.map(({ success }) => success)).toEqual(
      onFail === 'continue' ? [true, false, true] : [true, false]
    );
  });

  test('an optional step that finds nothing is skipped and the batch succeeds', async () => {
    const page = createMockPage();
    page.click = async (_selector, options) => {
      if (!(options as { optional?: boolean }).optional) throw new Error('Element not found');
      return false;
    };
    const result = await new BatchExecutor(page as unknown as Page).execute([
      { action: 'click', selector: '#banner', optional: true },
      { action: 'fill', selector: '#input', value: 'hello' },
    ]);
    expect(result.success).toBe(true);
    expect(result.stoppedAtIndex).toBeUndefined();
    expect(page.calls.map(({ method }) => method)).toEqual(['fill']);

    // Nothing was clicked, so the page state must not count as this step's outcome.
    const expected = await new BatchExecutor(page as unknown as Page).execute([
      {
        action: 'click',
        selector: '#banner',
        optional: true,
        observeTimeoutMs: 0,
        expectAny: [{ kind: 'elementVisible', selector: '#saved' }],
      },
    ]);
    expect(expected.steps[0]!.observation?.samples).toBe(0);
  });
});

describe('Simple Timeout Wait', () => {
  test.each([
    ['the given timeout', { action: 'wait', timeout: 100 }, 100],
    ['1000ms by default', { action: 'wait' }, 1000],
  ] satisfies Array<[string, Step, number]>)('waits for %s', async (_name, step, delay) => {
    jest.useFakeTimers();
    try {
      const page = createMockPage();
      let settled = false;
      const pending = new BatchExecutor(page as unknown as Page).execute([step]).finally(() => {
        settled = true;
      });
      for (let tick = 0; tick < 80 && jest.getTimerCount() === 0; tick++) await Promise.resolve();
      jest.advanceTimersByTime(delay - 1);
      for (let tick = 0; tick < 80; tick++) await Promise.resolve();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
      const result = await pending;
      expect(result.success).toBe(true);
      expect(result.steps).toHaveLength(1);
      expect(page.calls).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('should still support navigation wait', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'wait', waitFor: 'navigation' }]);

    expect(result.success).toBe(true);
    expect(page.calls).toHaveLength(1);
    expect(page.calls[0]?.method).toBe('waitForNavigation');
  });

  test('should still support networkIdle wait', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'wait', waitFor: 'networkIdle' }]);

    expect(result.success).toBe(true);
    expect(page.calls).toHaveLength(1);
    expect(page.calls[0]?.method).toBe('waitForNetworkIdle');
  });

  test('should still support selector wait', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([
      { action: 'wait', selector: '.loaded', waitFor: 'visible' },
    ]);

    expect(result.success).toBe(true);
    expect(page.calls).toHaveLength(1);
    expect(page.calls[0]?.method).toBe('waitFor');
    expect(page.calls[0]?.args[0]).toBe('.loaded');
  });
});

describe('Page-Level Scroll', () => {
  test.each([
    [{ direction: 'down', amount: 300 }, 'window.scrollBy(0, 300)'],
    [{ direction: 'up', amount: 300 }, 'window.scrollBy(0, -300)'],
    [{ direction: 'left', amount: 200 }, 'window.scrollBy(-200, 0)'],
    [{ direction: 'right', amount: 200 }, 'window.scrollBy(200, 0)'],
    [{ direction: 'down' }, 'window.scrollBy(0, 500)'],
    [{ amount: 1000 }, 'window.scrollBy(0, 1000)'],
  ] satisfies Array<[Partial<Step>, string]>)('scrolls the page for %j', async (step, script) => {
    const page = createMockPage();
    const result = await new BatchExecutor(page as unknown as Page).execute([
      { action: 'scroll', ...step },
    ]);
    expect(result.success).toBe(true);
    expect(page.calls).toEqual([{ method: 'evaluate', args: [script] }]);
  });

  test('should still support scroll to element', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    await executor.execute([{ action: 'scroll', selector: '#footer' }]);

    expect(page.calls[0]?.method).toBe('scroll');
    expect(page.calls[0]?.args[0]).toBe('#footer');
  });

  test('should still support scroll to coordinates', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    await executor.execute([{ action: 'scroll', x: 0, y: 1000 }]);

    expect(page.calls[0]?.method).toBe('scroll');
    expect(page.calls[0]?.args).toEqual([
      'body',
      { x: 0, y: 1000, timeout: expect.any(Number), optional: false },
    ]);
    expect((page.calls[0]?.args[1] as { timeout: number }).timeout).toBeLessThanOrEqual(30000);
  });
});

describe('Iframe Actions', () => {
  test('should execute switchFrame action', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'switchFrame', selector: 'iframe#checkout' }]);

    expect(result.success).toBe(true);
    expect(page.calls).toHaveLength(1);
    expect(page.calls[0]?.method).toBe('switchToFrame');
    expect(page.calls[0]?.args[0]).toBe('iframe#checkout');
  });

  test('should execute switchToMain action', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'switchToMain' }]);

    expect(result.success).toBe(true);
    expect(page.calls).toHaveLength(1);
    expect(page.calls[0]?.method).toBe('switchToMain');
  });

  test('should support iframe workflow', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([
      { action: 'switchFrame', selector: 'iframe#payment' },
      { action: 'fill', selector: '#card-number', value: '4242424242424242' },
      { action: 'switchToMain' },
      { action: 'click', selector: '#submit-order' },
    ]);

    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(4);
    expect(page.calls[0]?.method).toBe('switchToFrame');
    expect(page.calls[1]?.method).toBe('fill');
    expect(page.calls[2]?.method).toBe('switchToMain');
    expect(page.calls[3]?.method).toBe('click');
  });

  test('should pass through fill verify option', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([
      { action: 'fill', selector: '#card-number', value: '4242424242424242', verify: 'normalized' },
      { action: 'fill', selector: '#name', value: 'Jane' },
    ] satisfies Step[]);

    expect(result.success).toBe(true);
    expect(page.calls[0]?.method).toBe('fill');
    expect((page.calls[0]?.args[2] as { verify?: unknown })?.verify).toBe('normalized');
    // Default (no verify set) should pass through as undefined, leaving Page.fill's own default.
    expect((page.calls[1]?.args[2] as { verify?: unknown })?.verify).toBeUndefined();
  });

  test('should require selector for switchFrame', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'switchFrame' } satisfies Step]); // Missing selector

    expect(result.success).toBe(false);
    expect(result.steps[0]?.error).toContain('selector');
  });
});

describe('Error Messages', () => {
  test('should reference valid actions on unknown action', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'unknownAction' as ActionType }]);

    expect(result.success).toBe(false);
    expect(result.steps[0]?.error).toContain('Valid actions:');
  });
});

describe('Forms and Tabs', () => {
  test('should execute forms action', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'forms' }]);

    expect(result.success).toBe(true);
    expect(page.calls[0]?.method).toBe('forms');
    expect(result.steps[0]?.result).toEqual([
      expect.objectContaining({
        id: 'name',
        label: 'Name',
        type: 'text',
      }),
    ]);
  });

  test('should create a new tab without switching page context', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'newTab', url: 'https://example.com' }]);

    expect(result.success).toBe(true);
    expect(page.cdpCalls[0]).toEqual({
      method: 'Target.createTarget',
      params: { url: 'https://example.com', background: true },
    });
    expect(result.steps[0]?.result).toEqual({ targetId: 'new-target-123' });
    expect(page.targetId).toBe('page-target-1');
  });

  test('can foreground a new tab when explicitly requested', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([
      { action: 'newTab', url: 'https://example.com', background: false },
    ]);

    expect(result.success).toBe(true);
    expect(page.cdpCalls[0]).toEqual({
      method: 'Target.createTarget',
      params: { url: 'https://example.com', background: false },
    });
  });

  test('should close the current tab by default', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'closeTab' }]);

    expect(result.success).toBe(true);
    expect(page.cdpCalls[0]).toEqual({
      method: 'Target.closeTarget',
      params: { targetId: 'page-target-1' },
    });
    expect(result.steps[0]?.result).toEqual({
      targetId: 'page-target-1',
      closedCurrent: true,
    });
  });

  test('should close a provided target ID', async () => {
    const page = createMockPage();
    const executor = new BatchExecutor(page as unknown as Page);

    const result = await executor.execute([{ action: 'closeTab', targetId: 'other-target' }]);

    expect(result.success).toBe(true);
    expect(page.cdpCalls[0]).toEqual({
      method: 'Target.closeTarget',
      params: { targetId: 'other-target' },
    });
    expect(result.steps[0]?.result).toEqual({
      targetId: 'other-target',
      closedCurrent: false,
    });
  });
});
