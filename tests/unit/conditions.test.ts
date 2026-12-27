import { describe, expect, it } from 'bun:test';
import {
  captureBeforeState,
  captureStateSignature,
  evaluateCondition,
  evaluateOutcome,
  NetworkResponseTracker,
} from '../../src/actions/conditions.ts';
import type { Condition } from '../../src/actions/types.ts';
import type { Page } from '../../src/browser/page.ts';
import type { CDPClient } from '../../src/cdp/client.ts';

function createMockPage(options: { url?: string; text?: string; waitForResult?: boolean } = {}) {
  const { url = 'http://example.com', text = 'Hello World', waitForResult = true } = options;
  return {
    url: async () => url,
    text: async (_selector?: string) => text,
    waitFor: async (
      _sel: string,
      _opts?: { timeout?: number; optional?: boolean; state?: string }
    ) => {
      return waitForResult;
    },
    cdpClient: {
      on: (_event: string, _handler: (...args: unknown[]) => void) => {},
      off: (_event: string, _handler: (...args: unknown[]) => void) => {},
    },
  } as unknown as Page;
}

function trackResponses() {
  const tracker = new NetworkResponseTracker();
  const handlers = new Set<Parameters<CDPClient['onAny']>[0]>();
  const cdp = {
    sessionId: 'page',
    onAny: (handler: Parameters<CDPClient['onAny']>[0]) => handlers.add(handler),
    offAny: (handler: Parameters<CDPClient['onAny']>[0]) => handlers.delete(handler),
  } as unknown as CDPClient;
  tracker.start(cdp);
  const emit = (event: string, params: Record<string, unknown>, sessionId = 'page') => {
    for (const fn of handlers) fn(event, params, sessionId);
  };
  const request = (
    requestId: string,
    url: string,
    method = 'GET',
    frameId = 'main',
    sessionId = 'page'
  ) =>
    emit('Network.requestWillBeSent', { requestId, frameId, request: { url, method } }, sessionId);
  const response = (
    requestId: string,
    url: string,
    status: number,
    frameId = 'main',
    sessionId = 'page'
  ) => {
    emit('Network.responseReceived', { requestId, frameId, response: { url, status } }, sessionId);
    emit('Network.loadingFinished', { requestId }, sessionId);
  };
  return { tracker, handlers, cdp, emit, request, response };
}

// ---------------------------------------------------------------------------
// evaluateCondition
// ---------------------------------------------------------------------------

describe('evaluateCondition', () => {
  describe('urlMatches', () => {
    it('matches when URL fits the glob pattern', async () => {
      const page = createMockPage({ url: 'https://example.com/dashboard' });
      const condition: Condition = { kind: 'urlMatches', pattern: '*dashboard*' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
      expect(result.detail).toContain('matches');
    });

    it('does not match when URL does not fit the pattern', async () => {
      const page = createMockPage({ url: 'https://example.com/login' });
      const condition: Condition = { kind: 'urlMatches', pattern: '*dashboard*' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
      expect(result.detail).toContain('does not match');
    });

    it('matches exact URL pattern', async () => {
      const page = createMockPage({ url: 'https://example.com' });
      const condition: Condition = { kind: 'urlMatches', pattern: 'https://example.com' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
    });

    it('supports wildcard at the end', async () => {
      const page = createMockPage({ url: 'https://example.com/foo/bar' });
      const condition: Condition = { kind: 'urlMatches', pattern: 'https://example.com/*' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
    });
  });

  describe('elementVisible', () => {
    it('matches when element is visible', async () => {
      const page = createMockPage({ waitForResult: true });
      const condition: Condition = { kind: 'elementVisible', selector: '#btn' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
      expect(result.detail).toContain('visible');
    });

    it('does not match when element is not visible', async () => {
      const page = createMockPage({ waitForResult: false });
      const condition: Condition = { kind: 'elementVisible', selector: '#btn' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
    });

    it('accepts array of selectors and matches if any is visible', async () => {
      let callCount = 0;
      const page = createMockPage();
      (page as unknown as Record<string, unknown>)['waitFor'] = async () => {
        callCount++;
        return callCount === 2; // second selector succeeds
      };
      const condition: Condition = {
        kind: 'elementVisible',
        selector: ['#first', '#second'],
      };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
    });
  });

  describe('elementHidden', () => {
    it('matches when element is not visible', async () => {
      const page = createMockPage({ waitForResult: false });
      const condition: Condition = { kind: 'elementHidden', selector: '.modal' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
      expect(result.detail).toContain('hidden');
    });

    it('does not match when element is still visible', async () => {
      const page = createMockPage({ waitForResult: true });
      const condition: Condition = { kind: 'elementHidden', selector: '.modal' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
      expect(result.detail).toContain('still visible');
    });
  });

  describe('textAppears', () => {
    it('matches when text is found on the page', async () => {
      const page = createMockPage({ text: 'Welcome to the dashboard' });
      const condition: Condition = { kind: 'textAppears', text: 'Welcome' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(true);
      expect(result.detail).toContain('found');
    });

    it('does not match when text is absent', async () => {
      const page = createMockPage({ text: 'Welcome to the dashboard' });
      const condition: Condition = { kind: 'textAppears', text: 'Goodbye' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
      expect(result.detail).toContain('not found');
    });

    it('reads the whole page for an empty selector list', async () => {
      const condition: Condition = { kind: 'textAppears', selector: [], text: 'Hello' };
      expect((await evaluateCondition(condition, createMockPage())).matched).toBe(true);
    });

    it('reads only the requested selector', async () => {
      const page = createMockPage({ text: 'Order Paid' });
      page.text = async (selector) => (selector === '#status' ? 'Invoice Unpaid' : 'Order Paid');
      const matches = async (text: string) =>
        (await evaluateCondition({ kind: 'textAppears', selector: '#status', text }, page)).matched;
      expect(await matches('Unpaid')).toBe(true);
      expect(await matches('Order')).toBe(false);
    });
  });

  describe('textChanges', () => {
    it('matches when text changes from the captured state to `to`', async () => {
      const page = createMockPage({ text: 'Updated content here' });
      const condition: Condition = { kind: 'textChanges', to: 'Updated' };
      const beforeState = await captureBeforeState(createMockPage({ text: 'Previous' }), [
        condition,
      ]);
      const result = await evaluateCondition(condition, page, { beforeState });
      expect(result.matched).toBe(true);
      expect(result.detail).toContain('changed to');
    });

    it('does not match when `to` text is absent', async () => {
      const page = createMockPage({ text: 'Old content here' });
      const condition: Condition = { kind: 'textChanges', to: 'Updated' };
      const beforeState = await captureBeforeState(createMockPage({ text: 'Other state' }), [
        condition,
      ]);
      const result = await evaluateCondition(condition, page, { beforeState });
      expect(result.matched).toBe(false);
    });

    it('requires captured before text even when no destination text is specified', async () => {
      const page = createMockPage({ text: 'Anything' });
      const condition: Condition = { kind: 'textChanges' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
      expect(result.incomplete).toBe(true);
    });
  });

  describe('networkResponse', () => {
    it('matches when tracker has a matching response', async () => {
      const page = createMockPage();
      const { tracker, request, response } = trackResponses();
      const url = 'https://api.example.com/users';
      request('1', url);
      response('1', url, 200);
      const condition: Condition = {
        kind: 'networkResponse',
        urlPattern: '*api.example.com*',
      };
      const result = await evaluateCondition(condition, page, {
        networkTracker: tracker,
      });
      expect(result.matched).toBe(true);
    });

    it('does not match when no responses match the pattern', async () => {
      const page = createMockPage();
      const { tracker, request, response } = trackResponses();
      const url = 'https://cdn.example.com/image.png';
      request('1', url);
      response('1', url, 200);
      const condition: Condition = {
        kind: 'networkResponse',
        urlPattern: '*api.example.com*',
      };
      const result = await evaluateCondition(condition, page, {
        networkTracker: tracker,
      });
      expect(result.matched).toBe(false);
    });

    it('filters by status code when specified', async () => {
      const page = createMockPage();
      const { tracker, request, response } = trackResponses();
      const url = 'https://api.example.com/save';
      request('1', url);
      response('1', url, 500);
      const condition: Condition = {
        kind: 'networkResponse',
        urlPattern: '*api.example.com*',
        status: 200,
      };
      const result = await evaluateCondition(condition, page, {
        networkTracker: tracker,
      });
      expect(result.matched).toBe(false);
    });

    it('returns not matched when no tracker is provided', async () => {
      const page = createMockPage();
      const condition: Condition = {
        kind: 'networkResponse',
        urlPattern: '*anything*',
      };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
      expect(result.detail).toContain('No network tracker');
    });
  });

  describe('stateSignatureChanges', () => {
    it('matches when page state has changed', async () => {
      const page = createMockPage({ url: 'https://new.com', text: 'New content' });
      const condition: Condition = { kind: 'stateSignatureChanges' };
      const result = await evaluateCondition(condition, page, {
        beforeSignature: 'https://old.com|abc123',
      });
      expect(result.matched).toBe(true);
      expect(result.detail).toContain('changed');
    });

    it('does not match when page state is unchanged', async () => {
      const page = createMockPage({ url: 'http://example.com', text: 'Hello World' });
      // Capture the actual signature first so we can feed it back
      const sig = await captureStateSignature(page);
      const condition: Condition = { kind: 'stateSignatureChanges' };
      const result = await evaluateCondition(condition, page, {
        beforeSignature: sig,
      });
      expect(result.matched).toBe(false);
      expect(result.detail).toContain('unchanged');
    });

    it('returns not matched when no before-signature is captured', async () => {
      const page = createMockPage();
      const condition: Condition = { kind: 'stateSignatureChanges' };
      const result = await evaluateCondition(condition, page);
      expect(result.matched).toBe(false);
      expect(result.detail).toContain('No before-signature');
    });
  });
});

// ---------------------------------------------------------------------------
// Field, tab, target and transition conditions
// ---------------------------------------------------------------------------

type Field = Record<string, unknown> & { aria?: Record<string, string> };

/** Runs the real page script against `#field`; `field: null` means it is not on the page. */
function createStatefulPage(state: {
  field?: Field | null;
  url?: string;
  targets?: Array<Record<string, string>>;
}) {
  const document = {
    querySelectorAll: (selector: string) => {
      if (selector !== '#field' || !state.field) return [];
      const { aria = {}, ...props } = state.field;
      return [{ ...props, getAttribute: (name: string) => aria[name] ?? null }];
    },
  };
  return {
    url: async () => state.url ?? 'https://example.com/',
    evaluate: async (expression: string) =>
      new Function('document', `return ${expression}`)(document),
    cdpClient: { send: async () => ({ targetInfos: state.targets }) },
  } as unknown as Page;
}

describe('field state conditions', () => {
  const selector = '#field';
  it.each<[string, Condition, Field | null, boolean]>([
    ['equal value', { kind: 'fieldValue', selector, value: '10' }, { value: '10' }, true],
    ['longer value', { kind: 'fieldValue', selector, value: '10' }, { value: '100' }, false],
    ['missing field', { kind: 'fieldValue', selector, value: '' }, null, false],
    ['checked box', { kind: 'checkbox', selector, checked: true }, { checked: true }, true],
    ['unchecked box', { kind: 'checkbox', selector, checked: true }, { checked: false }, false],
    ['wanted unchecked', { kind: 'checkbox', selector, checked: false }, { checked: false }, true],
    ['missing box', { kind: 'checkbox', selector, checked: false }, null, false],
    [
      'switch on',
      { kind: 'switch', selector, checked: true },
      { aria: { 'aria-checked': 'true' } },
      true,
    ],
    [
      'switch off',
      { kind: 'switch', selector, checked: true },
      { aria: { 'aria-checked': 'false' } },
      false,
    ],
    [
      'wanted switch off',
      { kind: 'switch', selector, checked: false },
      { aria: { 'aria-checked': 'false' } },
      true,
    ],
    ['switch without state', { kind: 'switch', selector, checked: false }, {}, false],
    ['enabled', { kind: 'elementEnabled', selector }, {}, true],
    ['disabled', { kind: 'elementEnabled', selector }, { disabled: true }, false],
    [
      'aria-disabled',
      { kind: 'elementEnabled', selector },
      { aria: { 'aria-disabled': 'true' } },
      false,
    ],
    [
      'wanted disabled',
      { kind: 'elementEnabled', selector, enabled: false },
      { disabled: true },
      true,
    ],
    ['missing element', { kind: 'elementEnabled', selector }, null, false],
  ])('%s: %j', async (_name, condition, field, matched) => {
    const result = await evaluateCondition(condition, createStatefulPage({ field }));
    expect(result.incomplete).toBeUndefined();
    expect(result.matched).toBe(matched);
  });
});

describe('selectedTab', () => {
  it.each<[string, boolean, string | undefined, boolean]>([
    ['a visible selected tab', true, undefined, true],
    ['no visible selected tab', false, undefined, false],
    ['the named tab', true, 'Billing', true],
    ['part of the tab name', true, 'Bill', false],
  ])('%s', async (_name, visible, name, matched) => {
    const page = createMockPage();
    page.waitFor = async (selector) => visible && String(selector).includes('aria-selected="true"');
    page.text = async (selector) =>
      String(selector).includes('aria-selected="true"') ? ' Billing ' : 'Whole page';
    expect((await evaluateCondition({ kind: 'selectedTab', name }, page)).matched).toBe(matched);
  });

  it('reads a custom tab selector', async () => {
    const page = createMockPage();
    page.waitFor = async (selector) => selector === '.tab.on';
    page.text = async (selector) => (selector === '.tab.on' ? 'Billing' : 'Whole page');
    const condition: Condition = { kind: 'selectedTab', selector: '.tab.on', name: 'Billing' };
    expect((await evaluateCondition(condition, page)).matched).toBe(true);
  });
});

describe('target conditions', () => {
  const opened = {
    targetId: 'popup',
    type: 'page',
    url: 'https://example.com/receipt/42',
    openerId: 'main',
  };
  const existing = { targetId: 'main', type: 'page', url: 'https://example.com/' };
  const worker = { targetId: 'worker', type: 'service_worker', url: 'https://example.com/sw.js' };

  it.each<[number, string | undefined, boolean]>([
    [2, undefined, true],
    [1, undefined, false],
    [3, undefined, false],
    [1, 'service_worker', true],
  ])('targetCount %d of type %s', async (count, type, matched) => {
    const page = createStatefulPage({ targets: [existing, opened, worker] });
    expect((await evaluateCondition({ kind: 'targetCount', count, type }, page)).matched).toBe(
      matched
    );
  });

  it('newTarget accepts only a target opened since the capture that meets every filter', async () => {
    const before = createStatefulPage({ targets: [existing] });
    const after = createStatefulPage({ targets: [existing, opened] });
    const beforeState = await captureBeforeState(before, [{ kind: 'newTarget' }]);
    const matches = async (filter: Partial<Condition>, page = after) =>
      (
        await evaluateCondition({ ...filter, kind: 'newTarget' } as Condition, page, {
          beforeState,
        })
      ).matched;

    expect(await matches({}, before)).toBe(false);
    expect(await matches({})).toBe(true);
    const filters = { targetId: 'popup', openerTargetId: 'main', type: 'page', url: '/receipt/42' };
    expect(await matches(filters)).toBe(true);
    for (const key of Object.keys(filters)) {
      expect(await matches({ ...filters, [key]: 'other' })).toBe(false);
    }
  });

  it('newTarget is incomplete when earlier targets are unknown', async () => {
    const page = createStatefulPage({ targets: [existing, opened] });
    const condition: Condition = { kind: 'newTarget' };
    const failedCapture = await captureBeforeState(createStatefulPage({}), [condition]);
    for (const beforeState of [undefined, failedCapture]) {
      const result = await evaluateCondition(condition, page, { beforeState });
      expect(result).toMatchObject({ matched: false, incomplete: true });
    }
  });
});

describe('urlChanged and fieldChanged', () => {
  const start = 'https://example.com/a';
  const selector = '#field';
  it.each<[string, Condition, string, boolean]>([
    ['same URL', { kind: 'urlChanged' }, start, false],
    ['new URL', { kind: 'urlChanged' }, 'https://example.com/b', true],
    ['expected origin', { kind: 'urlChanged', from: '/a' }, 'https://example.com/b', true],
    ['other origin', { kind: 'urlChanged', from: '/z' }, 'https://example.com/b', false],
    ['same value', { kind: 'fieldChanged', selector }, '10', false],
    ['new value', { kind: 'fieldChanged', selector }, '20', true],
    ['expected values', { kind: 'fieldChanged', selector, from: '10', to: '20' }, '20', true],
    ['other previous value', { kind: 'fieldChanged', selector, from: '5' }, '20', false],
    ['other new value', { kind: 'fieldChanged', selector, to: '30' }, '20', false],
  ])('%s: %j', async (_name, condition, now, matched) => {
    const pageAt = (value: string) => createStatefulPage({ url: value, field: { value } });
    const before = pageAt(condition.kind === 'urlChanged' ? start : '10');
    const beforeState = await captureBeforeState(before, [condition]);
    const result = await evaluateCondition(condition, pageAt(now), { beforeState });
    expect(result.incomplete).toBeUndefined();
    expect(result.matched).toBe(matched);
  });

  it.each<[string, Field | null, Field | null, string | undefined, boolean | undefined]>([
    ['disappeared', { value: '10' }, null, undefined, true],
    ['appeared', null, { value: '20' }, undefined, true],
    ['appeared with the wanted value', null, { value: '20' }, '20', true],
    ['disappeared instead of reaching a value', { value: '10' }, null, '20', undefined],
    ['was never there', null, null, undefined, undefined],
  ])('a field that %s did not change', async (_name, before, after, to, incomplete) => {
    const condition: Condition = { kind: 'fieldChanged', selector, to };
    const beforeState = await captureBeforeState(createStatefulPage({ field: before }), [
      condition,
    ]);
    const page = createStatefulPage({ field: after });
    const result = await evaluateCondition(condition, page, { beforeState });
    expect(result.matched).toBe(false);
    expect(result.incomplete).toBe(incomplete);
  });

  it('are incomplete without a captured state', async () => {
    const page = createStatefulPage({ field: { value: '20' } });
    for (const condition of [
      { kind: 'urlChanged' },
      { kind: 'fieldChanged', selector },
    ] satisfies Condition[]) {
      const result = await evaluateCondition(condition, page);
      expect(result).toMatchObject({ matched: false, incomplete: true });
    }
  });
});

// ---------------------------------------------------------------------------
// evaluateOutcome
// ---------------------------------------------------------------------------

describe('evaluateOutcome', () => {
  it('does not trust a fallback whose earlier state could not be read', async () => {
    const condition: Condition = { kind: 'textAppears', selector: ['#a', '#b'], text: 'Paid' };
    const before = createMockPage();
    before.text = async (selector) => {
      if (selector === '#b') throw new Error('read failed');
      return 'Pending';
    };
    const after = createMockPage();
    after.text = async (selector) => (selector === '#b' ? 'Paid' : '');
    const result = await evaluateOutcome(after, {
      dangerous: true,
      expectAny: [condition],
      beforeState: await captureBeforeState(before, [condition]),
      beforeMatches: new Map([[condition, false]]),
    });
    expect(result.matchedConditions[0]?.matched).toBe(true);
    expect(result.outcomeStatus).toBe('unsafe_to_retry');
  });

  it('returns failed when any failIf condition matches', async () => {
    const page = createMockPage({ url: 'https://example.com/error' });
    const result = await evaluateOutcome(page, {
      failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      expectAny: [{ kind: 'textAppears', text: 'Hello World' }],
    });
    expect(result.outcomeStatus).toBe('failed');
  });

  it('failIf takes precedence over expectAll and expectAny', async () => {
    const page = createMockPage({
      url: 'https://example.com/error',
      text: 'Expected text is here',
    });
    const result = await evaluateOutcome(page, {
      failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      expectAll: [{ kind: 'textAppears', text: 'Expected text' }],
      expectAny: [{ kind: 'textAppears', text: 'Expected text' }],
    });
    expect(result.outcomeStatus).toBe('failed');
  });

  it('returns success when all expectAll conditions pass', async () => {
    const page = createMockPage({ url: 'https://example.com/dashboard', text: 'Welcome' });
    const result = await evaluateOutcome(page, {
      expectAll: [
        { kind: 'urlMatches', pattern: '*dashboard*' },
        { kind: 'textAppears', text: 'Welcome' },
      ],
    });
    expect(result.outcomeStatus).toBe('success');
    expect(result.retrySafe).toBe(true);
  });

  it('returns ambiguous when expectAll has unmet conditions', async () => {
    const page = createMockPage({ url: 'https://example.com/dashboard', text: 'Loading...' });
    const result = await evaluateOutcome(page, {
      expectAll: [
        { kind: 'urlMatches', pattern: '*dashboard*' },
        { kind: 'textAppears', text: 'Welcome' },
      ],
    });
    expect(result.outcomeStatus).toBe('ambiguous');
    expect(result.retrySafe).toBe(true);
  });

  it('returns success when any expectAny condition matches', async () => {
    const page = createMockPage({ text: 'Success!' });
    const result = await evaluateOutcome(page, {
      expectAny: [
        { kind: 'textAppears', text: 'Completed' },
        { kind: 'textAppears', text: 'Success!' },
        { kind: 'textAppears', text: 'Receipt sent' },
      ],
    });
    expect(result.outcomeStatus).toBe('success');
  });

  it('returns ambiguous when no expectAny conditions match', async () => {
    const page = createMockPage({ text: 'Something else' });
    const result = await evaluateOutcome(page, {
      expectAny: [
        { kind: 'textAppears', text: 'Success!' },
        { kind: 'textAppears', text: 'Completed' },
      ],
    });
    expect(result.outcomeStatus).toBe('ambiguous');
  });

  it('returns unsafe_to_retry for dangerous steps with ambiguous outcome', async () => {
    const page = createMockPage({ text: 'Something else' });
    const result = await evaluateOutcome(page, {
      expectAny: [{ kind: 'textAppears', text: 'Not found' }],
      dangerous: true,
    });
    expect(result.outcomeStatus).toBe('unsafe_to_retry');
    expect(result.retrySafe).toBe(false);
  });

  it('returns retrySafe false for dangerous failed steps', async () => {
    const page = createMockPage({ url: 'https://example.com/error' });
    const result = await evaluateOutcome(page, {
      failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      dangerous: true,
    });
    expect(result.outcomeStatus).toBe('failed');
    expect(result.retrySafe).toBe(false);
  });

  it('returns success with empty condition arrays', async () => {
    const page = createMockPage();
    const result = await evaluateOutcome(page, {
      expectAny: [],
      expectAll: [],
      failIf: [],
    });
    expect(result.outcomeStatus).toBe('success');
    expect(result.matchedConditions).toEqual([]);
    expect(result.retrySafe).toBe(true);
  });

  it('collects all matched conditions for reporting', async () => {
    const page = createMockPage({ text: 'Hello World' });
    const result = await evaluateOutcome(page, {
      expectAll: [
        { kind: 'textAppears', text: 'Hello' },
        { kind: 'textAppears', text: 'World' },
      ],
    });
    expect(result.matchedConditions.length).toBe(2);
    expect(result.matchedConditions.every((m) => m.matched)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// NetworkResponseTracker
// ---------------------------------------------------------------------------

describe('NetworkResponseTracker', () => {
  it('starts with empty responses', () => {
    const tracker = new NetworkResponseTracker();
    expect(tracker.getResponses()).toEqual([]);
  });

  it('requires a complete start, response and finish within the same session and frame', () => {
    const { tracker, emit, request, response } = trackResponses();
    const url = 'https://api.example.com/data?order=42';
    request('earlier', url, 'POST');
    const window = tracker.open({ sessionId: 'page', frameId: 'main' });
    window.arm();
    response('earlier', url, 200);
    request('other-tab', url, 'POST', 'main', 'other');
    response('other-tab', url, 200, 'main', 'other');
    request('other-frame', url, 'POST', 'child');
    response('other-frame', url, 200, 'child');
    response('missing-start', url, 200);
    request('missing-response', url, 'POST');
    emit('Network.loadingFinished', { requestId: 'missing-response' });
    request('frame-mismatch', url, 'POST');
    response('frame-mismatch', url, 200, 'child');
    request('correlated', url, 'POST');
    emit('Network.responseReceived', {
      requestId: 'correlated',
      frameId: 'main',
      response: { url, status: 200 },
    });
    expect(window.getResponses()).toEqual([]);
    emit('Network.loadingFinished', { requestId: 'correlated' });
    expect(window.getResponses()).toEqual([{ url, method: 'POST', status: 200 }]);
    expect(window.diagnostics()).toMatchObject({ incomplete: true, pendingRequests: 0 });
  });

  it('stops listening and cleans up', () => {
    const tracker = new NetworkResponseTracker();
    let offCalled = false;
    const mockCdp = {
      on: () => {},
      off: () => {
        offCalled = true;
      },
    } as unknown as CDPClient;

    tracker.start(mockCdp);
    tracker.stop(mockCdp);
    expect(offCalled).toBe(true);
  });

  it('resets collected responses', () => {
    const { tracker, request, response } = trackResponses();
    request('1', 'http://a.com');
    response('1', 'http://a.com', 200);
    expect(tracker.getResponses().length).toBe(1);
    tracker.reset();
    expect(tracker.getResponses()).toEqual([]);
  });

  it('does not double-register when start is called twice', () => {
    const { tracker, handlers, cdp } = trackResponses();
    tracker.start(cdp);
    expect(handlers.size).toBe(1);
    tracker.stop(cdp);
    expect(handlers.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// captureStateSignature
// ---------------------------------------------------------------------------

describe('captureStateSignature', () => {
  it('returns a non-empty string for a valid page', async () => {
    const page = createMockPage({ url: 'https://example.com', text: 'Hello' });
    const sig = await captureStateSignature(page);
    expect(sig.length).toBeGreaterThan(0);
    expect(sig).toContain('https://example.com');
  });

  it('returns identical signatures for identical page state', async () => {
    const page = createMockPage({ url: 'https://example.com', text: 'Same content' });
    const sig1 = await captureStateSignature(page);
    const sig2 = await captureStateSignature(page);
    expect(sig1).toBe(sig2);
  });

  it('returns different signatures for different URLs', async () => {
    const page1 = createMockPage({ url: 'https://a.com', text: 'Same' });
    const page2 = createMockPage({ url: 'https://b.com', text: 'Same' });
    const sig1 = await captureStateSignature(page1);
    const sig2 = await captureStateSignature(page2);
    expect(sig1).not.toBe(sig2);
  });

  it('returns different signatures for different text content', async () => {
    const page1 = createMockPage({ url: 'https://example.com', text: 'Content A' });
    const page2 = createMockPage({ url: 'https://example.com', text: 'Content B' });
    const sig1 = await captureStateSignature(page1);
    const sig2 = await captureStateSignature(page2);
    expect(sig1).not.toBe(sig2);
  });

  it('returns empty string when page methods throw', async () => {
    const page = {
      url: async () => {
        throw new Error('detached');
      },
      text: async () => {
        throw new Error('detached');
      },
    } as unknown as Page;
    const sig = await captureStateSignature(page);
    expect(sig).toBe('');
  });
});
