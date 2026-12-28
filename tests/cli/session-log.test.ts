import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { getBaseUrl, getSessionDir, openSession, runCLI, setup, teardown } from './setup.ts';

describe('bp list session log', () => {
  let session = '';

  beforeAll(async () => {
    await setup();
    session = await openSession(`${getBaseUrl()}/form.html`);
    const filled = await runCLI([
      'exec',
      '-s',
      session,
      JSON.stringify([
        { action: 'fill', selector: '#name', value: 'Test' },
        { action: 'fill', selector: '#email', value: 'test@test.com' },
      ]),
    ]);
    expect(filled.exitCode).toBe(0);
  }, 180000);
  afterAll(teardown);

  test('--log-path prints the trace file of the session', async () => {
    const result = await runCLI(['list', '-s', session, '--log-path']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(join(getSessionDir(), session, 'trace.jsonl'));
    expect(await Bun.file(result.stdout.trim()).exists()).toBe(true);
  });

  test('--log-tail prints every entry of a short log', async () => {
    const result = await runCLI(['list', '-s', session, '--log-tail']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Last 5 log entries for session ${session}:`);
    expect(result.stdout).toMatch(/✓ goto[\s\S]*✓ fill[\s\S]*✓ fill/);
  });

  test('--log-tail n returns the newest n entries as JSON', async () => {
    const result = await runCLI(['list', '-s', session, '--log-tail', '3', '-f', 'json']);

    expect(result.exitCode).toBe(0);
    expect(result.json).toEqual([
      expect.objectContaining({ seq: 3, cmd: 'fill', args: { selector: '#name' } }),
      expect.objectContaining({ seq: 4, cmd: 'fill', args: { selector: '#email' } }),
      expect.objectContaining({ seq: 5, cmd: 'batch', status: 'success' }),
    ]);
  });

  test('--info prints session details and log statistics', async () => {
    const result = await runCLI(['list', '-s', session, '--info']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Session: ${session}`);
    expect(result.stdout).toContain('Provider: generic');
    expect(result.stdout).toContain(`URL: ${getBaseUrl()}/form.html`);
    expect(result.stdout).toContain(`Path: ${join(getSessionDir(), session, 'trace.jsonl')}`);
    expect(result.stdout).toContain('Entries: 5');
  });

  test('--log-tail shows the newest 20 entries by default', async () => {
    const session = await openSession(`${getBaseUrl()}/form.html`);
    const steps = Array.from({ length: 20 }, () => ({ action: 'press', key: 'Shift' }));
    expect((await runCLI(['exec', '-s', session, JSON.stringify(steps)])).exitCode).toBe(0);

    const result = await runCLI(['list', '-s', session, '--log-tail', '-f', 'json']);

    const entries = result.json as Array<{ seq: number }>;
    expect(entries.map(({ seq }) => seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 4));
  });
});
