/**
 * Navigation integration tests
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { expectHasClass, expectPageTitle, expectPageUrl } from '../utils/assertions.ts';
import { TestContext } from './setup.ts';

// Each test file gets its own isolated context
const ctx = new TestContext();

describe('Navigation', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());
  afterEach(() => ctx.resetPage());

  test('should navigate to a URL', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    await expectPageUrl(page, '/basic.html');
    await expectPageTitle(page, 'Basic Test Page');
  });

  test('should reload page', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    await page.click('#show-dynamic');
    await expectHasClass(page, '#dynamic', 'visible', true);

    await page.reload();
    expect(await page.evaluate<boolean>('!!document.querySelector("#dynamic")')).toBe(true);
    await expectHasClass(page, '#dynamic', 'visible', false);
  });
});
