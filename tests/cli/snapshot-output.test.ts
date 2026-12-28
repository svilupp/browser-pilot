import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PageSnapshot } from '../../src/browser/types.ts';
import { getBaseUrl, openSession, runCLI, setup, teardown } from './setup.ts';

describe('CLI Snapshot Output', () => {
  let session = '';

  beforeAll(async () => {
    await setup();
    session = await openSession(`${getBaseUrl()}/form.html`);
  }, 180000);
  afterAll(teardown);

  /** The page heading appears in every complete snapshot of form.html. */
  function expectCompleteSnapshot(snapshot: PageSnapshot): void {
    expect(snapshot.url).toBe(`${getBaseUrl()}/form.html`);
    expect(snapshot.title).toContain('Form');
    expect(snapshot.text).toContain('Contact Form');
    expect(JSON.stringify(snapshot.accessibilityTree)).toContain('Contact Form');
    expect(snapshot.interactiveElements).toContainEqual(
      expect.objectContaining({ role: 'textbox', ref: expect.stringMatching(/^e\d+$/) })
    );
  }

  test('bp snapshot --json prints the complete snapshot', async () => {
    const result = await runCLI(['snapshot', '-s', session, '-f', 'json']);

    expect(result.exitCode).toBe(0);
    expectCompleteSnapshot(result.json as PageSnapshot);
  });

  test('exec prints a complete snapshot as JSON and a summary in pretty mode', async () => {
    const args = ['exec', '-s', session, '{"action":"snapshot"}'];
    const json = await runCLI([...args, '-f', 'json']);
    expect(json.exitCode).toBe(0);
    const { success, steps } = json.json as {
      success: boolean;
      steps: Array<{ action: string; result: PageSnapshot }>;
    };
    expect(success).toBe(true);
    expect(steps.map(({ action }) => action)).toEqual(['snapshot']);
    expectCompleteSnapshot(steps[0]!.result);

    const pretty = await runCLI(args);
    expect(pretty.exitCode).toBe(0);
    expect(pretty.stdout).toContain('steps: [1 item');
    expect(pretty.stdout).not.toContain('Contact Form');
  });

  test('bp snapshot prints readable text with ref selectors by default', async () => {
    const result = await runCLI(['snapshot', '-s', session]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/textbox ".*ref:e\d+/);
    expect(result.stdout).not.toContain('[ref=');
    expect(result.stdout).toContain('Contact Form');
  });

  test('--format interactive prints only the interactive elements', async () => {
    const args = ['snapshot', '-s', session, '-f', 'json'];
    const full = await runCLI(args);
    const result = await runCLI([...args, '--format', 'interactive']);

    expect(result.exitCode).toBe(0);
    expect(result.json).toEqual((full.json as PageSnapshot).interactiveElements);
  });

  test('--role filters text output by accessibility role', async () => {
    const page = await openSession(`${getBaseUrl()}/checkboxes.html`);
    const result = await runCLI(['snapshot', '-s', page, '--role', 'radio']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/radio "Email"/);
    expect(result.stdout).not.toContain('checkbox');
  }, 30000);
});
