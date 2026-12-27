import { expect, test } from 'bun:test';
import type { Page } from '../../src/browser/page.ts';
import { runBp } from '../../src/shell/app.ts';
import type { BrowserPilotShellPorts } from '../../src/shell/types.ts';

function fixture(action = true) {
  let acquisitions = 0;
  const ctx = {
    generation: 'fixture',
    signal: new AbortController().signal,
    clock: { now: Date.now, sleep: async () => {} },
  };
  const ports: BrowserPilotShellPorts = {
    sessionOwner: {
      async open() {
        throw new Error('unexpected allocation');
      },
      async acquire() {
        acquisitions++;
        throw new Error('unexpected acquisition');
      },
      async inspect() {
        throw new Error('unexpected inspection');
      },
      async release() {
        throw new Error('unexpected release');
      },
    },
    clock: ctx.clock,
    createContext: () => ctx,
    capabilities: { read: true, action, evaluate: true, webmcp: false },
  };
  const handle = JSON.stringify({ id: 'fixture', provider: 'generic', generation: 'fixture' });
  return { ports, handle, count: () => acquisitions };
}
const io = { stdin: '', readFile: async () => '' };
const unexpectedConnect = async () => {
  throw new Error('unexpected reconnect');
};

test('shell run denies action capability before acquiring a browser', async () => {
  const { ports, handle, count } = fixture(false);
  const result = await runBp(
    ['run', handle, '[{"action":"click","selector":"#pay"}]'],
    io,
    ports,
    unexpectedConnect
  );
  expect(result.exitCode).toBe(3);
  expect(count()).toBe(0);
});

test('shell run rejects malformed steps and binary output before acquiring a browser', async () => {
  const { ports, handle, count } = fixture();
  for (const input of ['{}', '[{"action":"fill"}]', '[{"action":"screenshot"}]']) {
    const result = await runBp(['run', handle, input], io, ports, unexpectedConnect);
    expect(result.exitCode).toBe(2);
  }
  expect(count()).toBe(0);
});

test.each([
  ['succeeds', true, 0],
  ['fails', false, 1],
])('shell run executes the steps, detaches and maps the exit code when the batch %s', async (_case, success, exitCode) => {
  const { ports, handle } = fixture();
  const batches: unknown[] = [];
  let detached = 0;
  const page = {
    batch: async (steps: unknown) => {
      batches.push(steps);
      return { success, steps: [], totalDurationMs: 1 };
    },
  } as unknown as Page;
  Object.assign(ports.sessionOwner, {
    acquire: async () => ({
      browser: { page: async () => page },
      detach: async () => {
        // Finish on a later turn, so an unawaited detach is still pending.
        await new Promise((resolve) => setImmediate(resolve));
        detached++;
      },
    }),
  });
  const steps = [{ action: 'click', selector: '#pay' }];

  const result = await runBp(['run', handle, JSON.stringify(steps)], io, ports, unexpectedConnect);

  expect(result).toMatchObject({ exitCode, stderr: '' });
  expect(JSON.parse(result.stdout)).toMatchObject({ success });
  expect(batches).toEqual([steps]);
  expect(detached).toBe(1);
});

test('shell run detaches a borrowed browser when a command throws', async () => {
  const { ports, handle } = fixture();
  let detached = 0;
  Object.assign(ports.sessionOwner, {
    acquire: async () => ({
      browser: {
        page: async () => {
          throw new Error('page lookup failed');
        },
      },
      detach: async () => {
        // Finish on a later turn, so an unawaited detach is still pending.
        await new Promise((resolve) => setImmediate(resolve));
        detached++;
      },
    }),
  });

  const result = await runBp(
    ['run', handle, '[{"action":"click","selector":"#pay"}]'],
    io,
    ports,
    unexpectedConnect
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('page lookup failed');
  expect(detached).toBe(1);
});
