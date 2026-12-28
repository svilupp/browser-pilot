import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCDPClientFromTransport } from '../../src/cdp/client.ts';
import { createDaemonTransport } from '../../src/daemon/transport.ts';

/** Connect a CDP client to a daemon socket that answers each line with `reply`. */
async function withDaemon(
  reply: (socket: Socket, id: number) => void,
  run: (client: ReturnType<typeof createCDPClientFromTransport>) => Promise<void>
) {
  const dir = mkdtempSync(join(tmpdir(), 'bp-stream-'));
  const path = join(dir, 'd.sock');
  const server = createServer((socket) => {
    socket.setNoDelay(true);
    socket.on('data', (chunk) => reply(socket, JSON.parse(chunk.toString()).id));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const client = createCDPClientFromTransport(await createDaemonTransport(path));
    try {
      await run(client);
    } finally {
      await client.close();
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('keeps a character that arrives in two chunks', async () => {
  await withDaemon(
    (socket, id) => {
      const bytes = Buffer.from(`${JSON.stringify({ id, result: { text: 'price 5€' } })}\n`);
      const split = bytes.indexOf(Buffer.from('€')) + 1;
      socket.write(bytes.subarray(0, split));
      setTimeout(() => socket.write(bytes.subarray(split)), 50);
    },
    async (client) => {
      expect(await client.send<{ text: string }>('Test.read')).toEqual({ text: 'price 5€' });
    }
  );
});

test('fails pending commands when the daemon sends an unreadable line', async () => {
  await withDaemon(
    (socket) => socket.write('{"id":1,"secret\n'),
    async (client) => {
      const error = await client.send('Test.read').catch((reason: Error) => reason);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'CDP connection failed: received a message that is not valid JSON'
      );
    }
  );
});
