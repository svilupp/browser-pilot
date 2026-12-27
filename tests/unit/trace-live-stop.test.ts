import { expect, test } from 'bun:test';
import type { CDPClient } from '../../src/cdp/client.ts';
import { LiveTraceCollector } from '../../src/trace/live.ts';

test('keeps an event that arrives before page cleanup is answered', async () => {
  const handlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  let bindingName = '';
  let stopping = false;
  const emitLast = () => {
    for (const handler of handlers.get('Runtime.bindingCalled') ?? [])
      handler({ name: bindingName, payload: JSON.stringify({ event: 'ws.frame.sent' }) });
  };
  const cdp = {
    async send(method: string, params?: Record<string, unknown>) {
      await Promise.resolve();
      if (method === 'Runtime.addBinding') bindingName = String(params?.['name']);
      if (stopping && method === 'Runtime.evaluate') emitLast();
      return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'owned' } : {};
    },
    on(event: string, handler: (params: Record<string, unknown>) => void) {
      handlers.set(event, (handlers.get(event) ?? new Set()).add(handler));
    },
    off(event: string, handler: (params: Record<string, unknown>) => void) {
      handlers.get(event)?.delete(handler);
    },
  };
  const collector = new LiveTraceCollector(cdp as unknown as CDPClient);
  await collector.start();
  stopping = true;

  const events = await collector.stop();

  expect(events.map((event) => event.event)).toEqual(['ws.frame.sent']);
  emitLast();
  expect(collector.getEvents()).toHaveLength(1);
});
