import { expect, test } from 'bun:test';
import { Page } from '../../src/browser/page.ts';
import type { DispatchState } from '../../src/browser/types.ts';
import { createCDPClientFromTransport } from '../../src/cdp/client.ts';
import {
  decodeObject,
  jsonNumber,
  jsonRecord,
  jsonString,
  parseJson,
} from '../../src/utils/json.ts';

type Reply = (error?: string) => void;

function createBatchPage(
  send: (method: string, params: Record<string, unknown>, reply: Reply) => void,
  PageClass = Page
) {
  let onMessage: ((message: string) => void) | undefined;
  const client = createCDPClientFromTransport({
    onMessage(handler) {
      onMessage = handler;
    },
    onClose() {},
    onError() {},
    async close() {},
    send(raw) {
      const { id, method, params } = decodeObject(parseJson(raw), {
        id: jsonNumber,
        method: jsonString,
        params: jsonRecord,
      });
      send(method, params, (error) => {
        const response = error
          ? { id, error: { code: -32000, message: error } }
          : { id, result: {} };
        queueMicrotask(() => onMessage?.(JSON.stringify(response)));
      });
    },
  });
  return { page: new PageClass(client, 'fixture'), close: () => client.close() };
}

async function waitForPublishedReceipt(page: Page, state: DispatchState): Promise<void> {
  for (let tick = 0; tick < 80; tick++) {
    if (page.getLastActionReceipt()?.dispatchState === state) return;
    await Promise.resolve();
  }
  throw new Error(`Expected Page to publish a ${state} receipt`);
}

for (const optional of [false, true]) {
  test(`does not retry or skip an uncertain Enter (optional=${optional})`, async () => {
    const events: unknown[] = [];
    const firstReply = Promise.withResolvers<Reply>();
    const { page, close } = createBatchPage((method, params, reply) => {
      expect(method).toBe('Input.dispatchKeyEvent');
      expect(params['key']).toBe('Enter');
      events.push(params['type']);
      if (events.length === 1) firstReply.resolve(reply);
      else reply();
    });

    try {
      const press = page.batch([
        { action: 'press', key: 'Enter', optional, retry: 1, retryDelay: 0 },
      ]);
      (await firstReply.promise)('synthetic input error');
      for (let tick = 0; tick < 80 && !page.getLastActionReceipt(); tick++) {
        await Promise.resolve();
      }
      expect(page.getLastActionReceipt()?.dispatchState).toBe('uncertain');
      // Run the refusal after the Page releases its action guard and publishes
      // the receipt, while the press is still returning to its batch executor.
      const shortcut = page.batch([{ action: 'shortcut', combo: 'invalid' }]);
      expect(page.getLastActionReceipt()).toBeUndefined();
      await waitForPublishedReceipt(page, 'not_dispatched');
      const refusal = (await shortcut).steps[0]!;
      expect(refusal.error).toContain('Invalid shortcut');
      expect(refusal.receipt).toMatchObject({ dispatchState: 'not_dispatched', retrySafe: true });

      const result = await press;
      const step = result.steps[0]!;
      expect(events).toEqual(['keyDown']);
      expect(result.success).toBe(false);
      expect(step).toMatchObject({
        attempts: 1,
        dispatchState: 'uncertain',
        retrySafe: false,
        retryDecisionReason: 'retry_unsafe',
        receipt: {
          dispatchState: 'uncertain',
          inputEventsSent: ['keyDown'],
          executionId: step.executionId,
          actionId: step.actionId,
          attempt: 1,
        },
      });
    } finally {
      await close();
    }
  });
}

test('retains a successful Enter receipt through a competing refusal', async () => {
  const lastReply = Promise.withResolvers<Reply>();
  const { page, close } = createBatchPage((method, params, reply) => {
    expect(method).toBe('Input.dispatchKeyEvent');
    expect(params['key']).toBe('Enter');
    if (params['type'] === 'keyUp') lastReply.resolve(reply);
    else reply();
  });

  try {
    const press = page.batch([{ action: 'press', key: 'Enter' }]);
    (await lastReply.promise)();
    await waitForPublishedReceipt(page, 'dispatched');
    const shortcut = page.batch([{ action: 'shortcut', combo: 'invalid' }]);
    await waitForPublishedReceipt(page, 'not_dispatched');
    await shortcut;

    expect((await press).steps[0]).toMatchObject({
      success: true,
      attempts: 1,
      receipt: { dispatchState: 'dispatched', inputEventsSent: ['keyDown', 'keyUp'] },
    });
  } finally {
    await close();
  }
});

class RefusalAfterPressPage extends Page {
  override async press(key: string, options?: Parameters<Page['press']>[1]): Promise<void> {
    try {
      await super.press(key, { ...options });
    } finally {
      await super.shortcut('invalid', { ...options }).catch(() => {});
    }
  }
}

test.each([
  ['required', false],
  ['optional', true],
] as const)('keeps an uncertain %s press through a refusal in the same attempt', async (_label, optional) => {
  const events: unknown[] = [];
  const { page, close } = createBatchPage((method, params, reply) => {
    expect(method).toBe('Input.dispatchKeyEvent');
    expect(params['key']).toBe('Enter');
    events.push(params['type']);
    reply(events.length === 1 ? 'synthetic input error' : undefined);
  }, RefusalAfterPressPage);

  try {
    const result = await page.batch([
      { action: 'press', key: 'Enter', optional, retry: 1, retryDelay: 0 },
    ]);
    expect(events).toEqual(['keyDown']);
    expect(result.success).toBe(false);
    expect(result.steps[0]).toMatchObject({
      attempts: 1,
      dispatchState: 'uncertain',
      retrySafe: false,
      retryDecisionReason: 'retry_unsafe',
      receipt: { dispatchState: 'uncertain', inputEventsSent: ['keyDown'] },
    });
    expect(page.getLastActionReceipt()).toEqual({
      dispatchState: 'not_dispatched',
      retrySafe: true,
      inputEventsSent: [],
    });
  } finally {
    await close();
  }
});

test('records a dispatched press after a refusal in the same attempt', async () => {
  class RefusalBeforePressPage extends Page {
    override async press(key: string, options?: Parameters<Page['press']>[1]): Promise<void> {
      await super.shortcut('invalid', { ...options }).catch(() => {});
      await super.press(key, { ...options });
    }
  }

  const events: unknown[] = [];
  const { page, close } = createBatchPage((method, params, reply) => {
    expect(method).toBe('Input.dispatchKeyEvent');
    expect(params['key']).toBe('Enter');
    events.push(params['type']);
    reply();
  }, RefusalBeforePressPage);

  try {
    const result = await page.batch([{ action: 'press', key: 'Enter' }]);
    expect(events).toEqual(['keyDown', 'keyUp']);
    expect(result.steps[0]).toMatchObject({
      success: true,
      attempts: 1,
      receipt: { dispatchState: 'dispatched', retrySafe: false, inputEventsSent: events },
    });
  } finally {
    await close();
  }
});

test('an effectful step without a receipt cannot use a competing refusal to retry', async () => {
  const firstReply = Promise.withResolvers<Reply>();
  let calls = 0;
  const { page, close } = createBatchPage((method, _params, reply) => {
    expect(method).toBe('Runtime.evaluate');
    if (++calls === 1) firstReply.resolve(reply);
    else reply('unexpected retry');
  });

  try {
    const evaluate = page.batch([{ action: 'evaluate', value: '40 + 2', retry: 1, retryDelay: 0 }]);
    const reply = await firstReply.promise;
    await page.batch([{ action: 'shortcut', combo: 'invalid' }]);
    expect(page.getLastActionReceipt()?.dispatchState).toBe('not_dispatched');
    reply('synthetic evaluation error');

    const step = (await evaluate).steps[0]!;
    expect(calls).toBe(1);
    expect(step).toMatchObject({
      success: false,
      attempts: 1,
      retryDecisionReason: 'missing_retry_metadata',
    });
    expect(step.receipt).toBeUndefined();
  } finally {
    await close();
  }
});

class ForwardingPage extends Page {
  override press(key: string, options?: Parameters<Page['press']>[1]): Promise<void> {
    return super.press(key, Object.assign({}, options));
  }

  override shortcut(combo: string, options?: Parameters<Page['shortcut']>[1]): Promise<void> {
    return super.shortcut(combo, { ...options });
  }
}

test.each([
  ['direct Page', Page],
  ['forwarded options', ForwardingPage],
] as const)('preserves a proven pre-dispatch retry and an optional shortcut refusal with %s', async (_label, PageClass) => {
  let refused = false;
  const events: unknown[] = [];
  const { page, close } = createBatchPage((method, params, reply) => {
    expect(method).toBe('Input.dispatchKeyEvent');
    expect(params['key']).toBe('Enter');
    if (!refused) {
      refused = true;
      throw Object.assign(new Error('synthetic refusal before sending input'), {
        dispatchState: 'not_dispatched',
      });
    }
    events.push(params['type']);
    reply();
  }, PageClass);

  try {
    const result = await page.batch([
      { action: 'press', key: 'Enter', retry: 1, retryDelay: 0 },
      { action: 'shortcut', combo: 'invalid', optional: true },
    ]);
    expect(events).toEqual(['keyDown', 'keyUp']);
    expect(result.success).toBe(true);
    expect(result.steps[0]).toMatchObject({
      success: true,
      attempts: 2,
      receipt: { dispatchState: 'dispatched', attempt: 2, inputEventsSent: events },
    });
    expect(result.steps[1]).toMatchObject({
      success: true,
      attempts: 1,
      receipt: { dispatchState: 'not_dispatched', retrySafe: true, inputEventsSent: [] },
    });
  } finally {
    await close();
  }
});
