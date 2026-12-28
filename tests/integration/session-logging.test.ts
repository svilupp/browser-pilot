/** `bp exec` writes its actions to the session's trace file. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Step } from '../../src/index.ts';
import {
  type CLIResult,
  generateSessionName,
  getBaseUrl,
  getWebSocketUrl,
  runCLI,
  setup,
  teardown,
} from '../cli/setup.ts';

interface TraceEntry {
  channel: string;
  event: string;
  severity: string;
  traceId: string;
  ts: string;
  data: Record<string, unknown>;
}

describe('Session Logging Integration', () => {
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'bp-session-logging-'));
    await setup();
  });
  afterAll(async () => {
    await teardown();
    await rm(home, { recursive: true, force: true });
  });

  /** Run each batch with `bp exec` in one new session and return its trace. */
  async function trace(...batches: Step[][]): Promise<{ last: CLIResult; entries: TraceEntry[] }> {
    const session = generateSessionName();
    const env = { HOME: home };
    const wsUrl = await getWebSocketUrl();
    const connected = await runCLI(
      ['connect', '--provider', 'generic', '--url', wsUrl, '--name', session],
      { env }
    );
    expect(connected.exitCode, connected.stderr).toBe(0);
    try {
      let last = connected;
      for (const steps of batches)
        last = await runCLI(['exec', '-s', session, JSON.stringify(steps)], { env });
      const file = join(home, '.browser-pilot', 'sessions', session, 'trace.jsonl');
      const lines = (await readFile(file, 'utf-8')).trim().split('\n');
      return { last, entries: lines.map((line) => JSON.parse(line) as TraceEntry) };
    } finally {
      await runCLI(['close', '-s', session], { env });
    }
  }

  test('separate exec calls append successful actions to one trace', async () => {
    const { last, entries } = await trace(
      [{ action: 'goto', url: `${getBaseUrl()}/form.html` }],
      [{ action: 'click', selector: 'button[type="submit"]' }]
    );
    expect(last.exitCode, last.stderr).toBe(0);

    const actions = entries.filter((entry) => entry.event === 'action.succeeded');
    expect(actions.map((entry) => entry.data['cmd'])).toEqual(['goto', 'click']);
    expect(actions[1]).toMatchObject({
      channel: 'action',
      severity: 'info',
      traceId: expect.any(String),
      ts: expect.any(String),
      data: { durationMs: expect.any(Number) },
    });
  }, 60000);

  test('a batch logs its actions, step count and URLs', async () => {
    const url = `${getBaseUrl()}/form.html`;
    const { last, entries } = await trace([
      { action: 'goto', url },
      { action: 'fill', selector: '#name', value: 'Test User' },
    ]);
    expect(last.exitCode, last.stderr).toBe(0);

    expect(
      entries.find((entry) => entry.event === 'action.succeeded' && entry.data['cmd'] === 'fill')
    ).toMatchObject({ channel: 'action', severity: 'info' });
    expect(
      entries.find((entry) => entry.channel === 'session' && entry.event === 'batch')
    ).toMatchObject({
      data: {
        args: { stepCount: 2 },
        legacy: { urlBefore: expect.any(String), urlAfter: url },
      },
    });
  }, 60000);

  test('a failed action logs its error and hints for similar elements', async () => {
    const { entries } = await trace([
      { action: 'goto', url: `${getBaseUrl()}/form.html` },
      { action: 'click', selector: 'input', strictTarget: true },
    ]);
    expect(entries.find((entry) => entry.event === 'action.failed')).toMatchObject({
      channel: 'action',
      severity: 'error',
      data: {
        cmd: 'click',
        error: expect.stringContaining('more than one'),
        hints: expect.arrayContaining([
          expect.objectContaining({ element: expect.objectContaining({ name: 'Name *' }) }),
        ]),
      },
    });
  }, 60000);
});
