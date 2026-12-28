import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { type AddressInfo, createServer } from 'node:net';
import { createBunTransportFactory } from '../../src/adapters/bun/index.ts';
import { createCDPClientFromTransport } from '../../src/cdp/client.ts';
import { type MessageSocket, transportFromSocket } from '../../src/cdp/socket-transport.ts';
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

class FakeSocket extends EventTarget implements MessageSocket {
  readyState = 1;
  send() {}
  close() {
    this.readyState = 3;
  }
  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
  drop() {
    this.readyState = 3;
    this.dispatchEvent(new Event('error'));
    this.dispatchEvent(new Event('close'));
  }
}

/** Record everything a transport reports; `turn` runs the next deferred task, if any. */
function observe(socket: FakeSocket, deferred: boolean) {
  const tasks: Array<() => void> = [];
  const transport = transportFromSocket(socket, deferred ? (task) => tasks.push(task) : null);
  const log: string[] = [];
  transport.onMessage((message) => log.push(message));
  transport.onError((error) => log.push(`error: ${error.message}`));
  transport.onClose(() => log.push('close'));
  return { log, transport, tasks, turn: () => tasks.shift()?.() };
}

describe('CDP message delivery', () => {
  test('deferred delivery leaves the socket callback and hands over all waiting messages', () => {
    const socket = new FakeSocket();
    const { log, tasks, turn } = observe(socket, true);
    socket.receive('1');
    socket.receive(new TextEncoder().encode('2'));
    expect(log).toEqual([]);
    turn();
    expect(log).toEqual(['1', '2']);
    socket.receive('3');
    expect(log).toEqual(['1', '2']);
    while (tasks.length) turn();
    expect(log).toEqual(['1', '2', '3']);
  });

  test('a handler that runs a nested event loop still receives later messages in order', () => {
    const socket = new FakeSocket();
    const { log, transport, tasks, turn } = observe(socket, true);
    transport.onMessage((message) => {
      if (message !== '1') return;
      while (tasks.length) turn();
      log.push('nested loop done');
    });
    for (const message of ['1', '2', '3']) socket.receive(message);
    turn();
    expect(log).toEqual(['1', '2', '3', 'nested loop done']);
  });

  test('messages received before a disconnect are delivered before error and close', () => {
    const socket = new FakeSocket();
    const { log, transport, tasks, turn } = observe(socket, true);
    socket.receive('1');
    socket.receive('2');
    socket.drop();
    expect(() => transport.send('{}')).toThrow('CDP socket is closed');
    while (tasks.length) turn();
    expect(log).toEqual(['1', '2', 'error: CDP socket error', 'close']);
  });

  test('explicit close discards undelivered messages and reports close once', async () => {
    const socket = new FakeSocket();
    const { log, transport, tasks, turn } = observe(socket, true);
    socket.receive('1');
    await transport.close();
    transport.onMessage((message) => log.push(`late: ${message}`));
    socket.drop();
    while (tasks.length) turn();
    expect(log).toEqual(['close']);
  });

  test('a failed Blob is reported in order without an unhandled rejection', async () => {
    const socket = new FakeSocket();
    const { log, tasks, turn } = observe(socket, true);
    const blob = new Blob(['2']);
    blob.text = () => Promise.reject(new Error('unreadable'));
    socket.receive('1');
    socket.receive(blob);
    // An unhandled rejection surfaces before the next task and would fail this test.
    await new Promise((resolve) => setImmediate(resolve));
    turn();
    await new Promise((resolve) => setImmediate(resolve));
    while (tasks.length) turn();
    expect(log).toEqual(['1', 'error: Invalid CDP message payload']);
  });

  test('without deferral text is delivered synchronously and close waits for a Blob', async () => {
    const socket = new FakeSocket();
    const { log, transport } = observe(socket, false);
    const closed = new Promise<void>((resolve) => transport.onClose(resolve));
    socket.receive('1');
    expect(log).toEqual(['1']);
    socket.receive(new Blob(['2']));
    socket.receive('3');
    socket.drop();
    await closed;
    expect(log).toEqual(['1', '2', '3', 'error: CDP socket error', 'close']);
  });

  // bun:test runs the event loop inside `expect(promise).rejects`. Doing so from a
  // WebSocket callback re-enters Bun's frame parser halfway through a chunk.
  test('Bun keeps the stream intact when a reply starts a nested event loop', async () => {
    const second = 'b'.repeat(300);
    const stream = Buffer.concat([
      Buffer.from([0x81, 5]),
      Buffer.from('first'),
      Buffer.from([0x81, 126, second.length >> 8, second.length & 255]),
      Buffer.from(second),
    ]);
    const server = createServer((peer) => {
      peer.on('error', () => {});
      peer.once('data', (request) => {
        const key = /sec-websocket-key: (.*)\r/i.exec(request.toString())?.[1];
        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        peer.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
        // The client asks for the chunk that ends mid-frame, then for the rest.
        peer.once('data', () => {
          peer.write(stream.subarray(0, 100));
          peer.once('data', () => peer.end(stream.subarray(100)));
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const transport = await createTransport(`ws://127.0.0.1:${port}`);
    try {
      const first = Promise.withResolvers<string>();
      const outcome = Promise.withResolvers<never>();
      outcome.promise.catch(() => {});
      transport.onMessage((message) => {
        if (message === 'first') first.resolve(message);
        else outcome.reject(new Error(message));
      });
      transport.onClose(() => outcome.reject(new Error('connection lost')));
      transport.send('start');
      await first.promise;
      transport.send('continue');
      await expect(outcome.promise).rejects.toEqual(new Error(second));
    } finally {
      await transport.close();
      server.close();
    }
  });
});

test('a message that is not JSON fails the connection and every pending command', async () => {
  const socket = new FakeSocket();
  const client = createCDPClientFromTransport(transportFromSocket(socket, null));
  const seen: string[] = [];
  client.onAny((method) => seen.push(method));
  const pending = [client.send('Storage.getCookies'), client.send('Page.enable', {}, 'child')];
  const settled = Promise.allSettled(pending);
  socket.receive('{"id":1,"result":{"cookies":[{"value":"hunter2"');
  socket.receive('{"method":"Page.loadEventFired"}');

  const message = 'CDP connection failed: received a message that is not valid JSON';
  for (const result of await settled) {
    expect(result).toEqual({ status: 'rejected', reason: new Error(message) });
    expect(Bun.inspect(result)).not.toContain('hunter2');
  }
  expect(client.isConnected).toBe(false);
  await expect(client.send('Page.enable')).rejects.toEqual(
    new Error(`CDP client is not connected: ${message}`)
  );
  expect(socket.readyState).toBe(3);
  expect(seen).toEqual([]);
});

test('events after an unreadable message are ignored while the transport is still closing', () => {
  let receive = (_message: string) => {};
  const client = createCDPClientFromTransport({
    send() {},
    close: () => new Promise(() => {}),
    onMessage: (handler) => {
      receive = handler;
    },
    onClose() {},
    onError() {},
  });
  receive('garbled');
  receive('{"method":"Target.attachedToTarget","params":{"sessionId":"late"}}');
  expect(client.hasSession('late')).toBe(false);
});
