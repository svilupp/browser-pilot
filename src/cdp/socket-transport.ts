import type { Transport } from './transport.ts';

/** Structural socket contract shared by constructor and upgraded WebSockets. */
export interface MessageSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

type Defer = (task: () => void) => void;
type Item = string | (() => void);

const INVALID_PAYLOAD = 'Invalid CDP message payload';

/**
 * Bun parses a received chunk in place while it calls the message listener. If
 * code resumed by that listener runs a nested event loop (`expect(promise).rejects`
 * in bun:test does), Bun reads newer bytes first and corrupts the stream. Bun
 * therefore handles messages in their own task; other hosts deliver directly.
 */
const hostDefer: Defer | null = typeof globalThis.Bun === 'undefined' ? null : setImmediate;

/**
 * Deliver CDP messages in arrival order, including asynchronous Blobs. Messages
 * received before a socket error or close are delivered before it is reported.
 */
export function transportFromSocket(
  socket: MessageSocket,
  defer: Defer | null = hostDefer
): Transport {
  const messages = new Set<(message: string) => void>();
  const closes = new Set<() => void>();
  const errors = new Set<(error: Error) => void>();
  // A function is an error or close report, kept in line behind earlier messages.
  const queue: Array<Item | Promise<Item>> = [];
  let waiting = false;
  let terminated = false;
  const reportError = (message: string) => () => {
    for (const handler of errors) handler(new Error(message));
  };
  const deliver = (item: Item) => {
    if (typeof item === 'function') item();
    else for (const handler of messages) handler(item);
  };
  const drain = () => {
    while (queue.length && !waiting && !terminated) {
      const next = queue[0]!;
      if (typeof next === 'object') {
        waiting = true;
        void next.then((item) => {
          if (terminated) return;
          queue[0] = item;
          waiting = false;
          drain();
        });
      } else if (defer) {
        waiting = true;
        defer(() => {
          if (terminated) return;
          waiting = false;
          void queue.shift();
          // Schedule the next item first: a nested event loop may depend on it.
          drain();
          deliver(next);
        });
      } else {
        void queue.shift();
        deliver(next);
      }
    }
  };
  const enqueue = (item: Item | Promise<Item>) => {
    queue.push(item);
    drain();
  };
  const onMessage = (event: unknown) => {
    const data = (event as { data: unknown }).data;
    if (typeof data === 'string') enqueue(data);
    else if (data instanceof ArrayBuffer) enqueue(new TextDecoder().decode(data));
    else if (ArrayBuffer.isView(data)) enqueue(new TextDecoder().decode(data));
    else if (data instanceof Blob) enqueue(data.text().catch(() => reportError(INVALID_PAYLOAD)));
    else enqueue(reportError(INVALID_PAYLOAD));
  };
  const terminate = () => {
    if (terminated) return;
    terminated = true;
    for (const handler of closes) handler();
    socket.removeEventListener('message', onMessage);
    socket.removeEventListener('close', onClose);
    socket.removeEventListener('error', onError);
    queue.length = 0;
    messages.clear();
    closes.clear();
    errors.clear();
  };
  const onClose = () => enqueue(terminate);
  const onError = () => enqueue(reportError('CDP socket error'));
  socket.addEventListener('message', onMessage);
  socket.addEventListener('close', onClose);
  socket.addEventListener('error', onError);
  return {
    send(message) {
      if (terminated || socket.readyState !== 1) throw new Error('CDP socket is closed');
      socket.send(message);
    },
    async close() {
      try {
        socket.close();
      } finally {
        terminate();
      }
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
      return () => closes.delete(handler);
    },
    onError(handler) {
      errors.add(handler);
      return () => errors.delete(handler);
    },
  };
}

/** Wait for a constructor socket once, disposing admission listeners on every path. */
export async function openSocket(
  socket: MessageSocket,
  options: { timeout?: number; signal?: AbortSignal }
): Promise<Transport> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onError);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Some constructor sockets finish an in-flight handshake after close().
      // Keep a bounded guard until terminal close so a late open cannot escape.
      const disposeGuard = () => {
        clearTimeout(guardTimer);
        socket.removeEventListener('open', lateOpen);
        socket.removeEventListener('close', disposeGuard);
      };
      const lateOpen = () => {
        try {
          socket.close();
        } finally {
          disposeGuard();
        }
      };
      const guardTimer = setTimeout(disposeGuard, 1000);
      socket.addEventListener('open', lateOpen);
      socket.addEventListener('close', disposeGuard);
      try {
        socket.close();
      } catch {}
      reject(error);
    };
    const onOpen = () => {
      if (settled) {
        socket.close();
        return;
      }
      settled = true;
      cleanup();
      resolve(transportFromSocket(socket));
    };
    const onError = () => fail(new Error('WebSocket closed before connection opened'));
    const onAbort = () => fail(new Error('WebSocket connection aborted'));
    const timer = setTimeout(
      () => fail(new Error('WebSocket connection timeout')),
      options.timeout ?? 30000
    );
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    else if (socket.readyState === 1) onOpen();
  });
}
