/**
 * Unit tests for Recorder CDP integration
 *
 * Tests that the Recorder class correctly integrates with the CDP client:
 * - Calls required CDP methods on start()
 * - Receives and parses Runtime.bindingCalled events
 * - Returns proper RecordingOutput on stop()
 */

import { describe, expect, jest, test } from 'bun:test';
import { Recorder } from '../../src/recording/recorder.ts';
import { recorderCleanupScript } from '../../src/recording/script.ts';
import { traceCleanupScript } from '../../src/trace/script.ts';

/**
 * Create a mock CDP client that tracks sent commands and can emit events.
 * Based on the pattern from tests/unit/cdp-client.test.ts
 */
function createMockCDPClient() {
  const responses = new Map<string, unknown>();
  const eventHandlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  return {
    sent: [] as Array<{ method: string; params?: unknown }>,

    async send<T = unknown>(method: string, params?: unknown): Promise<T> {
      this.sent.push({ method, params });

      if (responses.has(method)) {
        return responses.get(method) as T;
      }

      // Default responses for common methods
      if (method === 'Runtime.evaluate') {
        return { result: { value: 'https://example.com/start' } } as T;
      }

      return {} as T;
    },

    on(event: string, handler: (params: Record<string, unknown>) => void) {
      if (!eventHandlers.has(event)) {
        eventHandlers.set(event, new Set());
      }
      eventHandlers.get(event)!.add(handler);
    },

    off(event: string, handler: (params: Record<string, unknown>) => void) {
      eventHandlers.get(event)?.delete(handler);
    },

    emit(event: string, params: Record<string, unknown>) {
      eventHandlers.get(event)?.forEach((h) => {
        h(params);
      });
    },

    mockResponse(method: string, response: unknown) {
      responses.set(method, response);
    },

    getEventHandlerCount(event: string): number {
      return eventHandlers.get(event)?.size ?? 0;
    },
  };
}

describe('Recorder CDP Integration', () => {
  describe('p1-recorder-cdp-setup: start() calls correct CDP methods', () => {
    test('enables domains and binds before injecting now and for future documents', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();

      expect(cdp.sent.slice(0, 2).map((c) => c.method)).toEqual(['Runtime.enable', 'Page.enable']);
      const own = cdp.sent.filter((c) => JSON.stringify(c.params)?.includes(recorder.bindingName));
      expect(own.map((c) => c.method)).toEqual([
        'Runtime.addBinding',
        'Page.addScriptToEvaluateOnNewDocument',
        'Runtime.evaluate',
      ]);
      expect(own[0]?.params).toEqual({ name: recorder.bindingName });
    });

    test('should throw if start() called while already recording', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();

      await expect(recorder.start()).rejects.toThrow('Recording already in progress');
    });
  });

  describe('p1-recorder-event-receive: receives and parses binding events', () => {
    test('should add events to getEvents() when binding is called', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();

      // Simulate binding call from browser
      const testEvent = {
        kind: 'click',
        timestamp: Date.now(),
        url: 'https://example.com',
        selectors: [{ selector: '#button', quality: 'id' }],
        element: { tag: 'button', id: 'button' },
      };

      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: JSON.stringify(testEvent),
      });

      const events = recorder.getEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'click',
        url: 'https://example.com',
      });
    });

    test('should parse multiple events correctly', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();

      // Simulate multiple binding calls
      const clickEvent = {
        kind: 'click',
        timestamp: Date.now(),
        url: 'https://example.com',
        selectors: [{ selector: '#button', quality: 'id' }],
      };

      const inputEvent = {
        kind: 'input',
        timestamp: Date.now() + 100,
        url: 'https://example.com',
        selectors: [{ selector: '#email', quality: 'id' }],
        value: 'test@example.com',
      };

      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: JSON.stringify(clickEvent),
      });

      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: JSON.stringify(inputEvent),
      });

      const events = recorder.getEvents();
      expect(events).toHaveLength(2);
      expect(events[0]?.kind).toBe('click');
      expect(events[1]?.kind).toBe('input');
      expect(events[1]?.value).toBe('test@example.com');
    });

    test('should ignore binding calls with wrong name', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();

      cdp.emit('Runtime.bindingCalled', {
        name: 'other_binding',
        payload: JSON.stringify({
          kind: 'click',
          timestamp: Date.now(),
          url: 'https://example.com',
          selectors: [{ selector: '#button', quality: 'id' }],
        }),
      });

      expect(recorder.getEvents()).toHaveLength(0);
    });

    test('should ignore invalid JSON payloads', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();

      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: 'invalid json {{{',
      });

      expect(recorder.getEvents()).toHaveLength(0);
    });

    test('should ignore events after recording is stopped', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();
      await recorder.stop();

      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: JSON.stringify({
          kind: 'click',
          timestamp: Date.now(),
          url: 'https://example.com',
          selectors: [],
        }),
      });

      // Events received after stop should be ignored
      expect(recorder.getEvents()).toHaveLength(0);
    });
  });

  describe('p1-recorder-stop-output: stop() returns RecordingOutput', () => {
    test('reports the recorded interval, start URL and steps', async () => {
      jest.useFakeTimers({ now: Date.parse('2026-01-02T03:04:05.000Z') });
      try {
        const cdp = createMockCDPClient();
        const recorder = new Recorder(cdp as never);
        expect(recorder.isRecording).toBe(false);

        await recorder.start();
        expect(recorder.isRecording).toBe(true);
        cdp.emit('Runtime.bindingCalled', {
          name: recorder.bindingName,
          payload: JSON.stringify({
            kind: 'click',
            timestamp: Date.now(),
            url: 'https://example.com/start',
            selectors: [{ selector: '[data-testid="submit"]', quality: 'stable-attr' }],
          }),
        });
        jest.advanceTimersByTime(1234);

        const output = await recorder.stop();
        expect(recorder.isRecording).toBe(false);
        expect(output).toMatchObject({
          recordedAt: '2026-01-02T03:04:05.000Z',
          startUrl: 'https://example.com/start',
          duration: 1234,
          steps: [{ action: 'click', selector: '[data-testid="submit"]' }],
        });
      } finally {
        jest.useRealTimers();
      }
    });

    test('should clean up event handler on stop', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await recorder.start();
      expect(cdp.getEventHandlerCount('Runtime.bindingCalled')).toBeGreaterThan(0);
      // A context the page script reported from must also be cleaned up.
      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: '{"ready":true}',
        executionContextId: 42,
      });

      await recorder.stop();
      expect(cdp.sent).toContainEqual({
        method: 'Runtime.evaluate',
        params: { expression: recorderCleanupScript(recorder.id), contextId: 42 },
      });
      expect(cdp.getEventHandlerCount('Runtime.bindingCalled')).toBe(0);
    });

    test('should throw if stop() called without start()', async () => {
      const cdp = createMockCDPClient();
      const recorder = new Recorder(cdp as never);

      await expect(recorder.stop()).rejects.toThrow('No recording in progress');
    });
  });
});

describe('recording lifecycle regressions', () => {
  test('events are ignored while a failed start cleans up', async () => {
    const cdp = createMockCDPClient();
    const captured: string[] = [];
    const recorder = new Recorder(cdp as never, {
      onEvent: (event) => {
        captured.push(event.kind);
      },
    });
    cdp.send = async <T>(method: string): Promise<T> => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') throw new Error('page is gone');
      if (method === 'Runtime.removeBinding')
        cdp.emit('Runtime.bindingCalled', {
          name: recorder.bindingName,
          payload: JSON.stringify({
            kind: 'click',
            timestamp: Date.now(),
            url: 'https://example.com/start',
            selectors: [{ selector: '#late', quality: 'id' }],
          }),
        });
      return {} as T;
    };
    await expect(recorder.start()).rejects.toThrow('page is gone');
    expect(captured).toEqual([]);
    expect(recorder.getEvents()).toEqual([]);
  });

  test('stop keeps a click and trace event the page sent before its listeners were removed', async () => {
    const cdp = createMockCDPClient();
    const captured: string[] = [];
    const recorder = new Recorder(cdp as never, {
      onEvent: (event) => {
        captured.push(event.kind);
      },
    });
    await recorder.start();
    // Chrome can answer the mouse command before it reports the click it caused.
    // Page events only precede the reply to a later command run in the same page.
    const send = cdp.send;
    cdp.send = async <T>(method: string, params?: unknown): Promise<T> => {
      const expression = (params as { expression?: string } | undefined)?.expression;
      await Promise.resolve();
      if (expression === recorderCleanupScript(recorder.id))
        cdp.emit('Runtime.bindingCalled', {
          name: recorder.bindingName,
          payload: JSON.stringify({
            kind: 'click',
            timestamp: Date.now(),
            url: 'https://example.com/start',
            selectors: [{ selector: '#last', quality: 'id' }],
          }),
        });
      if (expression === traceCleanupScript(recorder.id))
        cdp.emit('Runtime.bindingCalled', {
          name: recorder.bindingName.replace('__recorder_', '__bpTrace_'),
          payload: JSON.stringify({ event: 'ws.frame.sent' }),
        });
      return send.call(cdp, method, params) as Promise<T>;
    };
    const output = await recorder.stop();
    expect(output.steps).toMatchObject([{ action: 'click', selector: '#last' }]);
    expect(output.traceEvents?.map((event) => event.event)).toEqual(['ws.frame.sent']);
    expect(captured).toEqual(['click']);
  });
  test('drains ordered asynchronous captures and retains failed actions', async () => {
    const cdp = createMockCDPClient();
    cdp.mockResponse('Page.addScriptToEvaluateOnNewDocument', { identifier: 'owned-script' });
    const order: number[] = [];
    const recorder = new Recorder(cdp as never, {
      onEvent: async (_event, context) => {
        await new Promise((r) => setTimeout(r, 20));
        order.push(context.sequence);
        if (context.sequence === 2) throw new Error('image failed');
      },
    });
    await recorder.start();
    for (let i = 0; i < 2; i++)
      cdp.emit('Runtime.bindingCalled', {
        name: recorder.bindingName,
        payload: JSON.stringify({
          kind: 'click',
          timestamp: Date.now() + i,
          url: 'https://example.com/',
          selectors: [{ quality: 'id', selector: `#button${i}` }],
        }),
      });
    const output = await recorder.stop();
    expect(order).toEqual([1, 2]);
    expect(output.steps.filter((step) => step.action === 'click')).toHaveLength(2);
    expect(output.capture).toMatchObject({
      completed: 1,
      failed: 1,
      pending: 0,
      drainTimedOut: false,
    });
    expect(
      cdp.sent.filter((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument')
    ).toHaveLength(2);
    expect(cdp.sent.some((c) => c.method === 'Network.disable')).toBe(false);
  });
  test('deadline cancels pending capture and marks incomplete without dropping the action', async () => {
    const cdp = createMockCDPClient();
    let signal: AbortSignal | undefined;
    const recorder = new Recorder(cdp as never, {
      drainTimeoutMs: 10,
      onEvent: async (_event, context) => {
        signal = context.signal;
        await new Promise<void>(() => {});
      },
    });
    await recorder.start();
    cdp.emit('Runtime.bindingCalled', {
      name: recorder.bindingName,
      payload: JSON.stringify({
        kind: 'click',
        timestamp: Date.now(),
        url: 'https://example.com/',
        selectors: [{ quality: 'id', selector: '#button' }],
      }),
    });
    const output = await recorder.stop();
    expect(output.steps.filter((step) => step.action === 'click')).toHaveLength(1);
    expect(output.capture).toMatchObject({ drainTimedOut: true, pending: 1 });
    expect(signal?.aborted).toBe(true);
  });
  test('restart clears previous HTTP and DOM data and uses a distinct owned binding', async () => {
    const cdp = createMockCDPClient();
    const one = new Recorder(cdp as never, { listen: true });
    await one.start();
    cdp.emit('Network.requestWillBeSent', {
      requestId: 'old',
      request: { url: 'https://example.com/old', method: 'GET' },
    });
    await one.stop();
    await one.start();
    const second = await one.stop();
    expect(second.network?.requests).toHaveLength(0);
    expect(second.steps).toHaveLength(0);
    const other = new Recorder(cdp as never);
    expect(other.bindingName).not.toBe(one.bindingName);
  });
  test('metadata excludes URL secrets, field values, console args and websocket content', async () => {
    const cdp = createMockCDPClient();
    cdp.mockResponse('Runtime.evaluate', {
      result: {
        value:
          'https://user:SECRET_CREDENTIAL@example.com/start?token=SECRET_START#SECRET_FRAGMENT',
      },
    });
    const recorder = new Recorder(cdp as never, { listen: true, privacy: 'metadata' });
    await recorder.start();
    cdp.emit('Runtime.bindingCalled', {
      name: recorder.bindingName,
      payload: JSON.stringify({
        kind: 'input',
        timestamp: Date.now(),
        url: 'https://example.com/?token=SECRET_URL',
        value: 'SECRET_FIELD',
        selectors: [{ quality: 'id', selector: '#quantity' }],
      }),
    });
    cdp.emit('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'SECRET_CONSOLE' }],
    });
    cdp.emit('Network.webSocketCreated', {
      requestId: 'ws',
      url: 'wss://example.com/?auth=SECRET_WS_URL',
    });
    cdp.emit('Network.webSocketFrameReceived', {
      requestId: 'ws',
      response: { opcode: 1, payloadData: 'SECRET_WS_FRAME' },
    });
    cdp.emit('Network.requestWillBeSent', {
      requestId: 'request',
      request: {
        url: 'https://example.com/?token=SECRET_HTTP',
        method: 'POST',
        headers: { Authorization: 'SECRET_HEADER' },
        postData: 'SECRET_BODY',
      },
    });
    expect(JSON.stringify(await recorder.stop())).not.toContain('SECRET_');
  });
  test('current-document mode owns no future injection and capture is byte bounded', async () => {
    const cdp = createMockCDPClient();
    const recorder = new Recorder(cdp as never, { navigation: 'current-document', maxBytes: 200 });
    await recorder.start();
    expect(cdp.sent.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')).toBe(false);
    cdp.emit('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'x'.repeat(500) }],
    });
    expect(recorder.limitReached).toBe(true);
    expect(recorder.byteCount).toBeLessThanOrEqual(200);
    await recorder.stop();
  });
});
