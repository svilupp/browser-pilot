import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getBaseUrl, openSession, runCLI, setup, teardown } from './setup.ts';

describe('CLI --dialog Flag', () => {
  let session = '';

  beforeAll(async () => {
    await setup();
    session = await openSession(`${getBaseUrl()}/dialogs.html`);
  }, 180000);
  afterAll(teardown);

  for (const [name, flags, button, output, expected] of [
    ['accepts a confirm', ['--dialog', 'accept'], 'trigger-confirm', 'confirm-result', 'confirmed'],
    [
      'dismisses a confirm',
      ['--dialog', 'dismiss'],
      'trigger-confirm',
      'confirm-result',
      'dismissed',
    ],
    [
      'accepts an alert',
      ['--dialog', 'accept'],
      'trigger-alert',
      'alert-result',
      'Alert was dismissed',
    ],
    ['dismisses a confirm without --dialog', [], 'trigger-confirm', 'confirm-result', 'dismissed'],
  ] as const) {
    test(`${name} and the page continues`, async () => {
      const result = await runCLI([
        'exec',
        '-s',
        session,
        '-f',
        'json',
        ...flags,
        JSON.stringify([
          { action: 'goto', url: `${getBaseUrl()}/dialogs.html` },
          { action: 'click', selector: `#${button}` },
          { action: 'wait', selector: `#${output}`, waitFor: 'visible', timeout: 5000 },
          { action: 'text', selector: `#${output}` },
        ]),
      ]);

      expect(result.exitCode).toBe(0);
      const { success, steps } = result.json as {
        success: boolean;
        steps: Array<{ text?: string }>;
      };
      expect(success).toBe(true);
      expect(steps[3]?.text).toContain(expected);
    }, 30000);
  }
});
