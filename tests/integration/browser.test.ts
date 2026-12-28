/**
 * Integration tests for browser automation
 * Uses TestContext for automatic Chrome lifecycle management
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { TestContext } from './setup.ts';

// Each test file gets its own isolated context
const ctx = new TestContext();

describe('Browser Integration', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());
  afterEach(() => ctx.resetPage());

  test('should evaluate JavaScript', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    const result = await page.evaluate(() => {
      return document.querySelectorAll('p').length;
    });

    expect(result).toBeGreaterThan(0);
  });

  test('should surface detailed evaluation errors', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    await expect(page.evaluate('missingVariable.test')).rejects.toThrow('ReferenceError');
  });

  test('should enumerate form fields with metadata', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/react-form.html`);
    const forms = await page.forms();

    expect(forms.length).toBeGreaterThan(0);
    expect(forms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'username',
          label: 'Username (controlled)',
          type: 'text',
        }),
        expect.objectContaining({
          id: 'country',
          type: 'select',
          options: expect.arrayContaining([
            expect.objectContaining({ text: 'United States', value: 'us' }),
          ]),
        }),
      ])
    );
  });

  test('should click elements using text selectors', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    const clicked = await page.click('text:show dynamic content', { timeout: 5000 });

    expect(clicked).toBe(true);
    const visible = await page.evaluate(
      'document.getElementById("dynamic")?.classList.contains("visible")'
    );
    expect(visible).toBe(true);
  });

  test('should click elements using role selectors', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    const clicked = await page.click('role:button:Show Dynamic Content', { timeout: 5000 });

    expect(clicked).toBe(true);
    const visible = await page.evaluate(
      'document.getElementById("dynamic")?.classList.contains("visible")'
    );
    expect(visible).toBe(true);
  });

  test('should select all with modifier shortcuts', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/form.html`);
    await page.fill('#name', 'initial');
    await page.shortcut('Meta+a');

    const selection = await page.evaluate(() => {
      const input = document.getElementById('name') as HTMLInputElement;
      return { start: input.selectionStart, end: input.selectionEnd };
    });

    expect(selection).toEqual({ start: 0, end: 7 });
    await page.press('Backspace');
    expect(
      await page.evaluate(() => (document.getElementById('name') as HTMLInputElement).value)
    ).toBe('');
  });

  test('should expose dispatch receipts for fill, type, and native select', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/react-form.html`);

    await page.fill('#username', 'receipt');
    expect(page.getLastActionReceipt()).toMatchObject({
      dispatchState: 'dispatched',
      retrySafe: false,
    });

    await page.type('#username', 'x', { delay: 0 });
    expect(page.getLastActionReceipt()).toMatchObject({
      dispatchState: 'dispatched',
      retrySafe: false,
    });

    await page.select('#country', 'ca');
    expect(page.getLastActionReceipt()).toMatchObject({
      dispatchState: 'dispatched',
      retrySafe: false,
    });
  });
});
