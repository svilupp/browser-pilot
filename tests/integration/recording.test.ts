/**
 * Recording with a real browser: clicks, field values, redaction and navigation.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Recorder } from '../../src/recording/recorder.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

async function startRecording(path: string) {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/${path}`);
  const recorder = new Recorder(page.cdpClient);
  await recorder.start();
  return { page, baseUrl, recorder };
}

test('records click and submit with selectors ordered by quality', async () => {
  const { page, recorder } = await startRecording('login.html');
  const point = (await page.evaluate(() => {
    const box = document.querySelector('[data-testid="submit"]')!.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })) as { x: number; y: number };
  // Raw input, then stop at once: Chrome may report the click after this reply.
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.cdpClient.send('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      clickCount: 1,
    });
  const { steps } = await recorder.stop();
  expect(steps).toMatchObject([
    {
      action: 'click',
      selector: ["role=button[name='Login']", 'text=Login', '[data-testid="submit"]', '#login-btn'],
    },
    { action: 'submit', selector: '#login-form' },
  ]);
});

test('records a filled value', async () => {
  const { page, recorder } = await startRecording('form.html');
  await page.fill('#name', 'Test User');
  const { steps } = await recorder.stop();
  expect(steps).toMatchObject([
    {
      action: 'fill',
      selector: ["role=textbox[name='Name *']", '[name="name"]', '#name'],
      value: 'Test User',
    },
  ]);
});

test('redacts password values everywhere in the output', async () => {
  const { page, recorder } = await startRecording('login.html');
  await page.fill('#password', 'supersecret123');
  const output = await recorder.stop();
  expect(output.steps).toMatchObject([{ action: 'fill', value: '[REDACTED]' }]);
  expect(JSON.stringify(output)).not.toContain('supersecret123');
});

test('records a navigation as a goto step and keeps recording on the new page', async () => {
  const { page, baseUrl, recorder } = await startRecording('basic.html');
  await page.goto(`${baseUrl}/form.html`);
  await page.click('#name');
  const { steps } = await recorder.stop();
  expect(steps).toMatchObject([
    { action: 'goto', url: `${baseUrl}/form.html` },
    { action: 'click', selector: ["role=textbox[name='Name *']", '[name="name"]', '#name'] },
  ]);
});

test('an empty recording has a start URL and no steps', async () => {
  const { baseUrl, recorder } = await startRecording('basic.html');
  const output = await recorder.stop();
  expect(output.startUrl).toBe(`${baseUrl}/basic.html`);
  expect(output.steps).toEqual([]);
});
