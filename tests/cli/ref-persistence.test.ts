import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PageSnapshot } from '../../src/browser/types.ts';
import { getBaseUrl, openSession, runCLI, setup, teardown } from './setup.ts';

// durable-refs.test.ts covers refs that stay valid across commands.
describe('CLI saved ref limits', () => {
  let session = '';

  beforeAll(async () => {
    await setup();
    session = await openSession(`${getBaseUrl()}/form.html`);
  }, 180000);
  afterAll(teardown);

  const fieldValue = async (selector: string) =>
    (
      (
        await runCLI([
          'eval',
          '-s',
          session,
          '--json',
          `document.querySelector('${selector}').value`,
        ])
      ).json as { result: string }
    ).result;
  const exec = (step: object) =>
    runCLI(['exec', '-s', session, '-f', 'json', JSON.stringify(step)]);

  test('a ref from an exec snapshot works in the next command until the page changes', async () => {
    const snapshot = await exec([
      { action: 'goto', url: `${getBaseUrl()}/form.html` },
      { action: 'snapshot' },
    ]);
    const { steps } = snapshot.json as { steps: Array<{ result?: PageSnapshot }> };
    const ref = steps[1]?.result?.interactiveElements.find(
      ({ role, name }) => role === 'textbox' && name.includes('Name')
    )?.ref;
    expect(ref).toBeDefined();

    const filled = await exec({ action: 'fill', selector: `ref:${ref}`, value: 'Saved Ref' });
    expect(filled.json).toMatchObject({ success: true });
    expect(await fieldValue('#name')).toBe('Saved Ref');

    expect((await exec({ action: 'goto', url: `${getBaseUrl()}/basic.html` })).exitCode).toBe(0);

    const result = await exec({
      action: 'fill',
      selector: `ref:${ref}`,
      value: 'Should Fail',
      timeout: 2000,
    });
    expect(result.json).toMatchObject({
      success: false,
      steps: [{ success: false, error: expect.stringContaining('not found') }],
    });
  }, 30000);

  test('an unknown ref falls back to the next selector', async () => {
    expect((await exec({ action: 'goto', url: `${getBaseUrl()}/form.html` })).exitCode).toBe(0);
    const result = await exec({
      action: 'fill',
      selector: ['ref:e999', '#name'],
      value: 'Fallback Works',
    });
    expect(result.exitCode).toBe(0);

    expect(await fieldValue('#name')).toBe('Fallback Works');
  }, 30000);
});
