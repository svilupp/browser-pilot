import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getBaseUrl, getSessionDir, openSession, runCLI, setup, teardown } from './setup.ts';

async function listIds(): Promise<string[]> {
  const result = await runCLI(['list', '-f', 'json']);
  expect(result.exitCode).toBe(0);
  return (result.json as Array<{ id: string }>).map((session) => session.id);
}

describe('CLI Session Lifecycle', () => {
  beforeAll(setup);
  afterAll(teardown);

  test('bp list shows a connected session until bp close removes its file', async () => {
    const name = await openSession(`${getBaseUrl()}/basic.html`);
    const file = join(getSessionDir(), `${name}.json`);

    const listed = await runCLI(['list', '-f', 'json']);
    expect(listed.exitCode).toBe(0);
    expect(listed.json).toEqual([
      expect.objectContaining({
        id: name,
        provider: 'generic',
        currentUrl: `${getBaseUrl()}/basic.html`,
      }),
    ]);
    expect(existsSync(file)).toBe(true);

    const closed = await runCLI(['close', '-s', name, '-f', 'json']);
    expect(closed.exitCode).toBe(0);
    expect(closed.json).toMatchObject({ success: true });
    expect(existsSync(file)).toBe(false);
    expect(await listIds()).toEqual([]);
  }, 30000);

  test('a session without a browser stays listed and fails commands with a clear error', async () => {
    const now = new Date().toISOString();
    const file = join(getSessionDir(), 'unreachable.json');
    await mkdir(getSessionDir(), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        id: 'unreachable',
        provider: 'generic',
        wsUrl: 'ws://localhost:1/devtools/browser/gone',
        createdAt: now,
        lastActivity: now,
        currentUrl: 'about:blank',
      })
    );

    try {
      expect(await listIds()).toContain('unreachable');
      const result = await runCLI(['exec', '-s', 'unreachable', '{"action":"snapshot"}']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('"unreachable" is no longer valid');
      expect(await listIds()).toContain('unreachable');
    } finally {
      await rm(file, { force: true });
    }
  }, 30000);
});
