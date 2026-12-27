/**
 * Unit tests for CDP client
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createCDPClientFromTransport } from '../../src/cdp/client.ts';
import { disableTracing, enableTracing } from '../../src/trace/tracer.ts';

/**
 * A transport that captures outgoing frames and lets the test decide when (or
 * whether) to reply or close, so failures and timeouts are deterministic.
 */
function createFakeTransport() {
  let onMsg: ((m: string) => void) | undefined;
  let onSocketClose: (() => void) | undefined;
  return {
    sent: [] as Array<{ id: number; method: string; params?: unknown; sessionId?: string }>,
    send(message: string) {
      this.sent.push(JSON.parse(message));
    },
    async close() {},
    onMessage(handler: (m: string) => void) {
      onMsg = handler;
    },
    onClose(handler: () => void) {
      onSocketClose = handler;
    },
    onError() {},
    reply(id: number, result: unknown) {
      onMsg?.(JSON.stringify({ id, result }));
    },
    replyError(id: number, error: { code: number; message: string; data?: string }) {
      onMsg?.(JSON.stringify({ id, error }));
    },
    dropSocket() {
      onSocketClose?.();
    },
  };
}

describe('CDPClient command failures', () => {
  test('an error reply rejects its command with the CDP code, message and data', async () => {
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 50 });

    const command = client.send('DOM.resolveNode');
    transport.replyError(1, { code: -32000, message: 'No node', data: 'Node 7' });

    await expect(command).rejects.toMatchObject({
      name: 'CDPError',
      code: -32000,
      message: 'No node',
      data: 'Node 7',
    });
  });

  test('a socket close rejects every pending command and refuses new ones', async () => {
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 50 });

    const pending = Promise.allSettled([
      client.send('Page.enable'),
      client.send('DOM.enable', undefined, 'child'),
    ]);
    transport.dropSocket();

    for (const outcome of await pending) {
      expect(outcome).toMatchObject({
        status: 'rejected',
        reason: { message: 'WebSocket connection closed' },
      });
    }
    expect(client.isConnected).toBe(false);
    await expect(client.send('Page.enable')).rejects.toThrow('not connected');
    expect(transport.sent).toHaveLength(2);
  });

  test('aborting a dispatched command reports an unknown outcome', async () => {
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 50 });
    const controller = new AbortController();

    const command = client.send('Page.navigate', {}, undefined, { signal: controller.signal });
    expect(transport.sent).toHaveLength(1);
    controller.abort();

    await expect(command).rejects.toMatchObject({
      message: 'CDP command cancelled after dispatch; outcome unknown',
      dispatchState: 'unknown',
    });
  });
});

describe('CDPClient debug log', () => {
  afterEach(disableTracing);

  test('redacts cookie values in both directions', async () => {
    const lines: string[] = [];
    enableTracing({
      level: 'debug',
      output: 'callback',
      callback: (event) => lines.push(event.action ?? ''),
    });
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 50, debug: true });

    const set = client.send('Network.setCookie', { name: 'sid', value: 'outbound-secret' });
    transport.reply(1, { success: true });
    await set;
    const get = client.send('Storage.getCookies');
    transport.reply(2, { cookies: [{ name: 'sid', value: 'inbound-secret' }] });
    // Only the log is redacted; Chrome and the caller still receive the values.
    expect(transport.sent[0]?.params).toEqual({ name: 'sid', value: 'outbound-secret' });
    expect(await get).toEqual({ cookies: [{ name: 'sid', value: 'inbound-secret' }] });

    const log = lines.join('\n');
    expect(log.match(/\[REDACTED\]/g)).toHaveLength(2);
    expect(log).not.toContain('outbound-secret');
    expect(log).not.toContain('inbound-secret');
  });
});

describe('CDPClient per-call timeout override', () => {
  test('per-call timeout fires faster than the client-wide default', async () => {
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 30000 });

    const start = Date.now();
    let message = '';
    try {
      // No reply is ever sent, so this can only resolve by timing out.
      await client.send('Page.navigate', { url: 'about:blank' }, undefined, { timeout: 40 });
      throw new Error('expected timeout');
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    const elapsed = Date.now() - start;

    expect(message).toContain('timed out after 40ms');
    // Must reflect the per-call override, not the 30s client-wide default.
    expect(elapsed).toBeLessThan(1000);
  });

  test('falls back to the client-wide timeout when no per-call option is given', async () => {
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 25 });

    let message = '';
    try {
      await client.send('Page.navigate', { url: 'about:blank' });
      throw new Error('expected timeout');
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }

    expect(message).toContain('timed out after 25ms');
  });

  test('per-call timeout does not fire when a response arrives in time', async () => {
    const transport = createFakeTransport();
    const client = createCDPClientFromTransport(transport, { timeout: 30000 });

    const p = client.send<{ ok: boolean }>('Browser.getVersion', {}, undefined, { timeout: 500 });
    // Reply to the just-sent message id before the short timeout elapses.
    const sent = transport.sent.at(-1);
    if (!sent) throw new Error('no frame sent');
    transport.reply(sent.id, { ok: true });

    expect(await p).toEqual({ ok: true });
  });
});
