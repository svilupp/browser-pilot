import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createBunTransportFactory } from '../../src/adapters/bun/index.ts';
import { createTransport } from '../../src/cdp/transport.ts';

const RealWebSocket = globalThis.WebSocket;

type Listener = (event?: { data?: unknown }) => void;

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  static autoOpen = true;
  static lastInstance: MockWebSocket;
  closeCalls = 0;
  options?: { headers: Record<string, string> };
  readyState = MockWebSocket.CONNECTING;
  private listeners = new Map<string, Set<Listener>>();

  constructor(_url: string, options?: { headers: Record<string, string> }) {
    this.options = options;
    MockWebSocket.lastInstance = this;
    if (!MockWebSocket.autoOpen) return;
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.emit('open');
    });
  }

  addEventListener(type: string, handler: Listener) {
    let handlers = this.listeners.get(type);
    if (!handlers) {
      handlers = new Set();
      this.listeners.set(type, handlers);
    }
    handlers.add(handler);
  }

  removeEventListener(type: string, handler: Listener) {
    this.listeners.get(type)?.delete(handler);
  }

  send(_message: string) {}

  close() {
    this.closeCalls++;
    this.readyState = MockWebSocket.CLOSING;
    // Intentionally never emits "close" to exercise the fallback path.
  }

  emit(type: string, event?: { data?: unknown }) {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(event);
    }
  }
}

describe('CDP transport', () => {
  beforeEach(() => {
    MockWebSocket.autoOpen = true;
    (
      globalThis as typeof globalThis & {
        WebSocket: typeof WebSocket;
      }
    ).WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    (
      globalThis as typeof globalThis & {
        WebSocket: typeof WebSocket;
      }
    ).WebSocket = RealWebSocket;
  });

  test('passes authenticated handshake headers to Bun WebSocket', async () => {
    const transport = await createBunTransportFactory()('wss://example.test', {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(MockWebSocket.lastInstance.options).toEqual({
      headers: { Authorization: 'Bearer test-token' },
    });
    await transport.close();
  });

  test('connection timeout closes the pending socket and rejects late opens', async () => {
    MockWebSocket.autoOpen = false;
    await expect(createTransport('ws://example.test', { timeout: 5 })).rejects.toThrow(
      'connection timeout'
    );
    expect(MockWebSocket.lastInstance.closeCalls).toBe(1);
    MockWebSocket.lastInstance.readyState = MockWebSocket.OPEN;
    MockWebSocket.lastInstance.emit('open');
    expect(MockWebSocket.lastInstance.closeCalls).toBe(2);
  });

  test('a socket closing during the handshake rejects promptly', async () => {
    MockWebSocket.autoOpen = false;
    const connecting = createTransport('ws://example.test');
    MockWebSocket.lastInstance.emit('close');
    await expect(connecting).rejects.toThrow('closed before connection opened');
  });

  test('decodes Blob frames without letting later frames overtake them', async () => {
    const transport = await createTransport('ws://example.test');
    const received: string[] = [];
    const done = new Promise<void>((resolve) => {
      transport.onMessage((message) => {
        received.push(message);
        if (message === 'last') resolve();
      });
    });

    MockWebSocket.lastInstance.emit('message', { data: new Blob(['first']) });
    MockWebSocket.lastInstance.emit('message', { data: 'second' });
    MockWebSocket.lastInstance.emit('message', { data: new Blob(['third']) });
    MockWebSocket.lastInstance.emit('message', { data: 'last' });
    await done;

    expect(received).toEqual(['first', 'second', 'third', 'last']);
    await transport.close();
  });

  test('close resolves quickly when the runtime never emits a close event', async () => {
    const transport = await createTransport('ws://example.test');

    const start = Date.now();
    await transport.close();
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(500);
  });
});
