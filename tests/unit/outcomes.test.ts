import { describe, expect, it } from 'bun:test';
import { evaluateOutcome } from '../../src/actions/conditions.ts';
import { type NetworkWindow, pageObservation } from '../../src/actions/network-tracker.ts';
import { prepareObservation } from '../../src/actions/observation.ts';
import type { Page } from '../../src/browser/page.ts';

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

// ---------------------------------------------------------------------------
// Observation window
// ---------------------------------------------------------------------------

describe('observation with a failure guard', () => {
  it('keeps a confirmed transition when there is no time for another complete read', async () => {
    let value = 'Idle';
    let reads = 0;
    const page = createMockPage();
    page.text = async () => {
      if (value === 'Saved') {
        reads++;
        await Bun.sleep(70);
      }
      return value;
    };
    const observation = prepareObservation(
      page,
      {
        dangerous: true,
        observeTimeoutMs: 140,
        pollInterval: 40,
        expectAll: [{ kind: 'textChanges', selector: '#order-42', from: 'Idle', to: 'Saved' }],
        failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      },
      Infinity
    )!;
    await observation.observer.capture();
    value = 'Saved';
    const result = await observation.observe(Infinity, true);
    expect(result.outcome?.outcomeStatus).toBe('success');
    expect(result.observation.incomplete).toBe(false);
    expect(reads).toBe(1);
  });

  it('keeps sampling fast rejection guards when another positive read cannot fit', async () => {
    let checks = 0;
    let reads = 0;
    const page = createMockPage();
    page.url = async () => (++checks === 1 ? 'https://example.com/' : 'https://example.com/error');
    page.text = async () => {
      reads++;
      await Bun.sleep(100);
      return 'Saved';
    };
    const observation = prepareObservation(
      page,
      {
        observeTimeoutMs: 210,
        pollInterval: 55,
        expectAll: [{ kind: 'textAppears', text: 'Saved' }],
        failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      },
      Infinity
    )!;
    const result = await observation.observe(Infinity, true);
    expect(result.outcome?.outcomeStatus).toBe('failed');
    expect(checks).toBe(2);
    expect(reads).toBe(1);
  });

  it('keeps a confirmed success when the deadline cuts off the next read', async () => {
    let reads = 0;
    const page = createMockPage();
    // The first sample completes. The next guard read never answers.
    page.text = () => (++reads <= 2 ? Promise.resolve('Saved') : new Promise(() => {}));
    const observation = prepareObservation(
      page,
      {
        observeTimeoutMs: 200,
        pollInterval: 5,
        expectAll: [{ kind: 'textAppears', selector: '#status', text: 'Saved' }],
        failIf: [{ kind: 'textAppears', selector: '#status', text: 'Rejected' }],
      },
      Infinity
    )!;
    const result = await observation.observe(Infinity, true);
    expect(reads).toBe(3);
    expect(result.outcome?.outcomeStatus).toBe('success');
    expect(result.observation.incomplete).toBe(true);
  });

  it('a completed contradiction wins over a success when another read is cut off', async () => {
    let checks = 0;
    const page = createMockPage();
    page.text = (selector) => {
      if (selector === '#first') return Promise.resolve(++checks === 1 ? 'Saved' : 'Idle');
      return checks === 1 ? Promise.resolve('Saved') : new Promise(() => {});
    };
    const observation = prepareObservation(
      page,
      {
        observeTimeoutMs: 200,
        pollInterval: 5,
        expectAll: ['#first', '#second'].map((selector) => ({
          kind: 'textAppears' as const,
          selector,
          text: 'Saved',
        })),
        failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      },
      Infinity
    )!;
    const result = await observation.observe(Infinity, true);
    expect(checks).toBe(2);
    expect(result.outcome?.outcomeStatus).toBe('ambiguous');
  });

  it('a completed read without an answer wins over a success when another read is cut off', async () => {
    let value: string | null = '1';
    let checks = 0;
    const page = createMockPage();
    // The field answers and disappears in the second sample; then the status read hangs.
    page.evaluate = (async () =>
      value === null ? null : { value, count: 1, text: '', disabled: false }) as Page['evaluate'];
    page.url = async () => {
      if (++checks === 3) value = null;
      return 'https://example.com/';
    };
    let reads = 0;
    // The baseline and the first sample complete.
    page.text = () => (++reads <= 2 ? Promise.resolve('Saved') : new Promise(() => {}));
    const observation = prepareObservation(
      page,
      {
        observeTimeoutMs: 200,
        pollInterval: 5,
        expectAll: [
          { kind: 'fieldChanged', selector: '#total' },
          { kind: 'textAppears', selector: '#status', text: 'Saved' },
        ],
        failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      },
      Infinity
    )!;
    await observation.observer.capture();
    value = '2';
    checks = 1;
    const result = await observation.observe(Infinity, true);
    expect(reads).toBe(3);
    expect(result.outcome?.outcomeStatus).toBe('ambiguous');
  });

  it.each([
    ['after the last sample', true],
    ['while the last sample reads the page', false],
  ])('a second matching write %s makes a dangerous success unsafe', async (_name, guarded) => {
    const page = createMockPage({ text: 'Saved' });
    const write = { url: 'https://example.com/orders', method: 'POST', status: 201 };
    const responses = [write];
    if (!guarded)
      page.text = async () => {
        responses.push(write);
        return 'Saved';
      };
    const window = {
      incomplete: false,
      arm: () => {},
      getResponses: () => responses,
      hasPending: () => false,
      diagnostics: () => ({ incomplete: false, overflow: false }),
    } as unknown as NetworkWindow;
    pageObservation.set(page, {
      tracker: { open: () => window, close: () => {} },
      frame: () => undefined,
    } as unknown as Parameters<typeof pageObservation.set>[1]);
    const observation = prepareObservation(
      page,
      {
        dangerous: true,
        observeTimeoutMs: 150,
        // One sample; the second write arrives before the deadline.
        pollInterval: 1000,
        expectAll: [
          { kind: 'networkResponse', method: 'POST', urlPattern: 'https://example.com/orders' },
          { kind: 'textAppears', text: 'Saved' },
        ],
        failIf: guarded ? [{ kind: 'networkResponse', urlPattern: '*', status: 500 }] : [],
      },
      Infinity
    )!;
    const pending = observation.observe(Infinity, true);
    await Bun.sleep(50);
    if (guarded) responses.push(write);
    const result = await pending;
    expect(result.observation.samples).toBe(1);
    expect(result.outcome?.outcomeStatus).toBe('unsafe_to_retry');
  });

  it('a later explicit rejection still wins over a successful sample', async () => {
    let reads = 0;
    const page = createMockPage({ text: 'Saved' });
    page.url = async () => (++reads === 1 ? 'https://example.com/' : 'https://example.com/error');
    const observation = prepareObservation(
      page,
      {
        observeTimeoutMs: 500,
        pollInterval: 5,
        expectAll: [{ kind: 'textAppears', text: 'Saved' }],
        failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      },
      Infinity
    )!;
    const result = await observation.observe(Infinity, true);
    expect(result.outcome?.outcomeStatus).toBe('failed');
    expect(result.observation.samples).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// hasOutcomeConditions behavior (through evaluateOutcome)
// ---------------------------------------------------------------------------

describe('empty condition arrays', () => {
  it('undefined arrays returns success', async () => {
    const page = createMockPage();
    const result = await evaluateOutcome(page, {});
    expect(result.outcomeStatus).toBe('success');
    expect(result.matchedConditions).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Evaluation order semantics
// ---------------------------------------------------------------------------

describe('evaluation order', () => {
  it('non-matching failIf does not block success evaluation', async () => {
    const page = createMockPage({
      url: 'https://example.com/ok',
      text: 'Operation complete',
    });
    const result = await evaluateOutcome(page, {
      failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      expectAll: [{ kind: 'textAppears', text: 'Operation complete' }],
    });
    expect(result.outcomeStatus).toBe('success');
  });

  it('both expectAll and expectAny: expectAll must pass before expectAny is checked', async () => {
    const page = createMockPage({
      url: 'https://example.com/dashboard',
      text: 'Welcome back',
    });
    const result = await evaluateOutcome(page, {
      expectAll: [{ kind: 'urlMatches', pattern: '*dashboard*' }],
      expectAny: [{ kind: 'textAppears', text: 'Welcome back' }],
    });
    expect(result.outcomeStatus).toBe('success');
  });

  it('expectAll failure short-circuits expectAny evaluation', async () => {
    const page = createMockPage({
      url: 'https://example.com/login',
      text: 'Welcome back',
    });
    const result = await evaluateOutcome(page, {
      expectAll: [{ kind: 'urlMatches', pattern: '*dashboard*' }],
      expectAny: [{ kind: 'textAppears', text: 'Welcome back' }],
    });
    // expectAll failed, so it returns ambiguous without checking expectAny
    expect(result.outcomeStatus).toBe('ambiguous');
    // Should only have the expectAll condition evaluated, not the expectAny one
    expect(result.matchedConditions.length).toBe(1);
    expect(result.matchedConditions[0]?.condition.kind).toBe('urlMatches');
  });
});

// ---------------------------------------------------------------------------
// Dangerous flag semantics
// ---------------------------------------------------------------------------

describe('dangerous flag', () => {
  it('ambiguous + dangerous returns unsafe_to_retry', async () => {
    const page = createMockPage({ text: 'Ambiguous state' });
    const result = await evaluateOutcome(page, {
      expectAll: [{ kind: 'textAppears', text: 'Confirmed' }],
      dangerous: true,
    });
    expect(result.outcomeStatus).toBe('unsafe_to_retry');
    expect(result.retrySafe).toBe(false);
  });

  it('a fresh scoped success is still unsafe to retry', async () => {
    const page = createMockPage({ text: 'Payment confirmed' });
    const condition = {
      kind: 'textAppears',
      selector: '#payment-42',
      text: 'Payment confirmed',
    } as const;
    const result = await evaluateOutcome(page, {
      expectAll: [condition],
      beforeMatches: new Map([[condition, false]]),
      dangerous: true,
    });
    expect(result.outcomeStatus).toBe('success');
    expect(result.retrySafe).toBe(false);
  });

  it('non-dangerous failed returns retrySafe true', async () => {
    const page = createMockPage({ url: 'https://example.com/error' });
    const result = await evaluateOutcome(page, {
      failIf: [{ kind: 'urlMatches', pattern: '*error*' }],
      dangerous: false,
    });
    expect(result.outcomeStatus).toBe('failed');
    expect(result.retrySafe).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('edge cases', () => {
  it('empty condition arrays do not establish a dangerous outcome', async () => {
    const page = createMockPage();
    const result = await evaluateOutcome(page, {
      failIf: [],
      expectAll: [],
      expectAny: [],
      dangerous: true,
    });
    expect(result.outcomeStatus).toBe('unsafe_to_retry');
    expect(result.retrySafe).toBe(false);
  });

  it('evaluates all expectAny conditions even after a match (for reporting)', async () => {
    const page = createMockPage({ text: 'Both match here' });
    const result = await evaluateOutcome(page, {
      expectAny: [
        { kind: 'textAppears', text: 'Both' },
        { kind: 'textAppears', text: 'match' },
      ],
    });
    expect(result.outcomeStatus).toBe('success');
    // Both conditions should be evaluated and reported
    expect(result.matchedConditions.length).toBe(2);
    expect(result.matchedConditions.every((m) => m.matched)).toBe(true);
  });

  it('failIf with multiple conditions stops at first match', async () => {
    const page = createMockPage({
      url: 'https://example.com/error',
      text: 'Also contains bad text',
    });
    const result = await evaluateOutcome(page, {
      failIf: [
        { kind: 'urlMatches', pattern: '*error*' },
        { kind: 'textAppears', text: 'bad text' },
      ],
    });
    expect(result.outcomeStatus).toBe('failed');
    // Should have only evaluated up to the first matching failIf
    expect(result.matchedConditions.length).toBe(1);
  });
});
