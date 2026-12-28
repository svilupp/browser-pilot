/**
 * Click action integration tests
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { expectElementText, expectHasClass } from '../utils/assertions.ts';
import { TestContext } from './setup.ts';

// Each test file gets its own isolated context
const ctx = new TestContext();

describe('Click Actions', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());
  afterEach(() => ctx.resetPage());

  test('should click a button', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    // Dynamic content should be hidden initially
    const initiallyHidden = await page.evaluate(() => {
      const el = document.getElementById('dynamic');
      return el && !el.classList.contains('visible');
    });
    expect(initiallyHidden).toBe(true);

    // Click button to show it
    await page.click('#show-dynamic');

    // Should now be visible
    await expectHasClass(page, '#dynamic', 'visible', true);
  });

  test('should click using first matching selector', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    // First selector exists
    const clicked = await page.click(['#show-dynamic', '.nonexistent']);

    expect(clicked).toBe(true);
    await expectHasClass(page, '#dynamic', 'visible', true);
  });

  test('should click using fallback selector', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    // First selector doesn't exist, second does
    const clicked = await page.click(['.nonexistent', '#show-dynamic']);

    expect(clicked).toBe(true);
    await expectHasClass(page, '#dynamic', 'visible', true);
  });

  test('should return false for optional missing element', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    const clicked = await page.click('#does-not-exist', {
      optional: true,
      timeout: 1000,
    });

    expect(clicked).toBe(false);
  });

  test('should throw for required missing element', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    // Which one reports first depends on whether the last lookup ends before the deadline.
    await expect(page.click('#does-not-exist', { timeout: 1000 })).rejects.toThrow(
      /Element not found|Action deadline exceeded before dispatch|timed out after/
    );
    expect(page.getLastActionReceipt()?.dispatchState).toBe('not_dispatched');
  });

  test('should click with all selectors failing until last', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    const clicked = await page.click([
      '#nope1',
      '#nope2',
      '.nope3',
      '[data-nope]',
      '#show-dynamic', // This one exists
    ]);

    expect(clicked).toBe(true);
    await expectHasClass(page, '#dynamic', 'visible', true);
  });

  test('optional batch click uses the first selector that exists', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);

    const result = await page.batch([
      { action: 'click', selector: ['#nope1', '.nope2', '#show-dynamic'], optional: true },
    ]);

    expect(result.success).toBe(true);
    expect(result.steps[0]?.selectorUsed).toBe('#show-dynamic');
    await expectHasClass(page, '#dynamic', 'visible', true);
  });

  test('centres a partly clipped target taller than the viewport before clicking', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/fixed-header.html`);
    // Scrolling only until the top edge shows leaves the click point under #label.
    await page.evaluate(`(() => {
      const target = document.getElementById('target-btn');
      target.style.cssText = 'display:block;height:300vh';
      const label = document.createElement('div');
      label.id = 'label';
      label.style.cssText = 'position:absolute;left:0;width:100%;height:100vh;top:' +
        target.offsetTop + 'px';
      document.body.append(label);
      scrollTo(0, target.offsetTop - innerHeight + 20);
    })()`);

    expect(await page.click('#target-btn', { timeout: 5000 })).toBe(true);
    await expectElementText(page, '#result', 'clicked');
  });

  test('reports why a target was refused when the deadline interrupts a repeated check', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);
    // The first enabled check answers. The second never returns, so the deadline cuts it off.
    await page.evaluate(`(() => {
      let reads = 0;
      Object.defineProperty(document.getElementById('show-dynamic'), 'disabled', {
        get() {
          while (reads++ > 0) {}
          return true;
        },
      });
    })()`);

    const error = await page.click('#show-dynamic', { timeout: 3000 }).catch((cause) => cause);
    await page.cdpClient.send('Runtime.terminateExecution');

    expect(error.message).toContain('Element is disabled');
    expect(page.getLastActionReceipt()?.dispatchState).toBe('not_dispatched');
  });

  test('does not report a refusal that a later check disproved', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/basic.html`);
    // Disabled once, then enabled. The check that follows never returns.
    await page.evaluate(`(() => {
      const target = document.getElementById('show-dynamic');
      const box = target.getBoundingClientRect.bind(target);
      let reads = 0;
      Object.defineProperty(target, 'disabled', { get: () => reads++ === 0 });
      target.getBoundingClientRect = () => {
        while (reads > 1) {}
        return box();
      };
    })()`);

    const error = await page.click('#show-dynamic', { timeout: 3000 }).catch((cause) => cause);
    await page.cdpClient.send('Runtime.terminateExecution');

    expect(error.message).toMatch(/Action deadline exceeded before dispatch|timed out after/);
    expect(page.getLastActionReceipt()?.dispatchState).toBe('not_dispatched');
  });

  test('should not report success when an overlay covers the target', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/overlay.html`);

    const clicked = await page.click('#main-button', { optional: true, timeout: 1000 });
    expect(clicked).toBe(false);

    const state = await page.evaluate(() => ({
      overlayVisible: !document.getElementById('overlay')?.classList.contains('hidden'),
      result: document.getElementById('result')?.textContent || '',
    }));

    expect(state.overlayVisible).toBe(true);
    expect(state.result).toBe('');
  });

  test('should wait for animated targets to stabilize before clicking', async () => {
    const { page, baseUrl } = ctx.get();

    await page.goto(`${baseUrl}/animation.html`);

    await page.click('#animated-button', { timeout: 4000 });

    const state = await page.evaluate(() => ({
      result: document.getElementById('result')?.textContent || '',
      animationComplete: document.getElementById('animated-button')?.dataset['animationComplete'],
    }));

    expect(state.result).toContain('Animated button clicked');
    expect(state.animationComplete).toBe('true');
  });
});
