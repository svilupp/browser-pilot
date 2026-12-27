/** Drives the injected recorder script: sensitive values must never leave the page. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Recorder } from '../../src/recording/recorder.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();

describe('Recording redaction', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());

  test('redacts sensitive fields and keeps ordinary values', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(() => {
      document.body.innerHTML = `
        <input id="plain">
        <input id="password" type="password">
        <input id="shown" type="text" autocomplete="current-password">
        <input id="otp" autocomplete="one-time-code">
        <input id="card" autocomplete="section-pay billing cc-number">
        <input id="hidden" type="hidden">
        <div data-private><input id="private"></div>`;
    });
    const recorder = new Recorder(page.cdpClient);
    await recorder.start();
    // Read the raw payloads: the host redacts again, which would hide a page-side leak.
    const payloads: string[] = [];
    const values: unknown[] = [];
    const received = new Promise<void>((resolve) => {
      page.cdpClient.on('Runtime.bindingCalled', ({ name, payload }) => {
        if (name !== recorder.bindingName) return;
        payloads.push(String(payload));
        const event = JSON.parse(String(payload)) as { kind?: string; value?: unknown };
        if (event.kind === 'input' && values.push(event.value) === 7) resolve();
      });
    });

    await page.evaluate(() => {
      for (const input of document.querySelectorAll('input')) {
        input.value = `value-${input.id}`;
        input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
    });
    await received;
    await recorder.stop();

    expect(values).toEqual(['value-plain', ...Array(6).fill('[REDACTED]')]);
    expect(payloads.join()).not.toMatch(/value-(?!plain)/);
  });
});
