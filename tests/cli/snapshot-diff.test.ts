import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { SnapshotDiff } from '../../src/browser/snapshot-diff.ts';
import { getBaseUrl, getSessionDir, openSession, runCLI, setup, teardown } from './setup.ts';

describe('bp snapshot --diff', () => {
  let session = '';

  beforeAll(async () => {
    await setup();
    session = await openSession(`${getBaseUrl()}/basic.html`);
  }, 180000);
  afterAll(teardown);

  test('reports exactly what changed since the saved snapshot', async () => {
    const before = join(getSessionDir(), 'before.json');
    const saved = await runCLI(['snapshot', '-s', session, '--json', '--output', before]);
    expect(saved.exitCode).toBe(0);
    const changed = await runCLI([
      'eval',
      '-s',
      session,
      `document.querySelector('#nav-wizard').outerHTML = '<button>Save</button>'`,
    ]);
    expect(changed.exitCode).toBe(0);

    const json = await runCLI(['snapshot', '-s', session, '--diff', before, '--json']);
    expect(json.exitCode).toBe(0);
    const diff = json.json as SnapshotDiff;
    expect(diff.summary).toMatchObject({ changed: 0 });
    const interactive = ({ role }: { role: string }) => role === 'link' || role === 'button';
    expect(diff.changes.added.filter(interactive)).toEqual([
      expect.objectContaining({ role: 'button', name: 'Save' }),
    ]);
    expect(diff.changes.removed.filter(interactive)).toEqual([
      expect.objectContaining({ role: 'link', name: 'Start Wizard' }),
    ]);

    const pretty = await runCLI(['snapshot', '-s', session, '--diff', before]);
    expect(pretty.exitCode).toBe(0);
    expect(pretty.stdout).toMatch(/\+.*button.*"Save"/);
    expect(pretty.stdout).toMatch(/-.*link.*"Start Wizard"/);
    expect(pretty.stdout).toContain(
      `Summary: +${diff.summary.added} added, -${diff.summary.removed} removed, ~0 changed`
    );
  }, 60000);

  test('rejects a missing file', async () => {
    const result = await runCLI(['snapshot', '-s', session, '--diff', '/nonexistent/file.json']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Diff file not found: /nonexistent/file.json');
  });
});
