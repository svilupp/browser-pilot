/**
 * Integration test (real Chrome) for deterministic disambiguation of N
 * identical-role elements WITHOUT vision.
 *
 * The fixture is an icon toolbar of 8 <button>s with no testid / label / text
 * (empty accessible name), each distinguished only by a unique `data-cmd`.
 * This exercises the full CDP path — parse → build expression → evaluateInFrame
 * → node resolution — for:
 *  - positional `role:button[N]` (Nth in DOM order),
 *  - container scoping via `within(<css>) …` and `<css> >> …`,
 *  - the configurable attribute allowlist turning a unique `data-cmd` into a
 *    high-confidence `[data-cmd="c2"]` candidate that resolves the right button.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withRetry } from '../utils/retry.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();

describe('positional + scoped special selectors (real Chrome)', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());

  test('role:button[N] clicks the Nth unnamed button in DOM order', async () => {
    const { page, baseUrl } = ctx.get();
    await withRetry(async () => {
      await page.goto(`${baseUrl}/icon-toolbar.html`);

      expect(await page.click('role:button[2]')).toBe(true);
      expect(await page.text('#clicked')).toBe('c2');

      expect(await page.click('role:button[5]')).toBe(true);
      expect(await page.text('#clicked')).toBe('c5');
    });
  }, 30000);

  test('elementState reports a positional selector as a single existing match', async () => {
    const { page, baseUrl } = ctx.get();
    await withRetry(async () => {
      await page.goto(`${baseUrl}/icon-toolbar.html`);

      const state = await page.elementState('role:button[3]');
      expect(state.exists).toBe(true);
      expect(state.count).toBe(1);

      // Out-of-range index resolves to nothing.
      const missing = await page.elementState('role:button[99]');
      expect(missing.exists).toBe(false);
      expect(missing.count).toBe(0);
    });
  }, 30000);

  test('container scope restricts the match set (within(...) and >>)', async () => {
    const { page, baseUrl } = ctx.get();
    await withRetry(async () => {
      await page.goto(`${baseUrl}/icon-toolbar.html`);

      // First button inside the SECOND toolbar is x1, not c1.
      expect(await page.click('within(.other) role:button[1]')).toBe(true);
      expect(await page.text('#clicked')).toBe('x1');

      // The >> form is equivalent.
      expect(await page.click('#other-toolbar >> role:button[2]')).toBe(true);
      expect(await page.text('#clicked')).toBe('x2');

      // Scoped to the first toolbar picks from c1..c8.
      expect(await page.click('within(.editor) role:button[3]')).toBe(true);
      expect(await page.text('#clicked')).toBe('c3');
    });
  }, 30000);

  for (const name of ['Save', 'Remove', 'Paid', 'Item 10']) {
    test(`role name ${name} resolves to the full match`, async () => {
      const { page, baseUrl } = ctx.get();
      await page.goto(`${baseUrl}/basic.html`);
      const longer = name === 'Item 10' ? 'Item 100' : `${name} as draft`;
      await page.evaluate(
        `document.body.innerHTML = ${JSON.stringify(
          `<button id="partial">${longer}</button><button id="exact">${name}</button>`
        )}; document.body.onclick = event => document.body.dataset.clicked = event.target.id`
      );
      expect(await page.click(`role:button:${name}`, { timeout: 1000 })).toBe(true);
      expect(await page.evaluate<string>('document.body.dataset.clicked')).toBe('exact');
      expect(await page.elementState(`role:button:${name}`)).toMatchObject({
        count: 1,
        text: name,
      });
    });
  }

  test('duplicate exact names remain ambiguous', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(
      `document.body.innerHTML = '<button>Save as draft</button><button>Save</button><button>Save</button>'`
    );
    await expect(page.click('role:button:Save', { timeout: 1000 })).rejects.toThrow(
      /more than one/
    );
  });

  test('a disabled exact name never falls through to an enabled substring', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(`document.body.innerHTML = '<button>Save as draft</button><button disabled>Save</button>';
      document.body.onclick = () => document.body.dataset.clicked = 'true'`);
    await expect(page.click('role:button:Save', { timeout: 1000 })).rejects.toThrow(/disabled/i);
    expect(await page.evaluate('document.body.dataset.clicked ?? null')).toBeNull();
  });

  test('text actions prefer matching controls before preferring a full name', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(`document.body.innerHTML = '<h1>Checkout</h1><button id="checkout">Checkout now</button>' +
      '<button id="save">Save</button><button id="draft">Save as draft</button>' +
      '<button disabled>Print</button><button id="print">Print later</button>';
      document.body.onclick = event => document.body.dataset.clicked = event.target.id`);
    expect(await page.elementState('text:Checkout')).toMatchObject({ text: 'Checkout' });
    expect(await page.click('text:Checkout', { timeout: 1000 })).toBe(true);
    expect(await page.evaluate<string>('document.body.dataset.clicked')).toBe('checkout');
    expect(await page.click('text:Save', { timeout: 1000 })).toBe(true);
    expect(await page.evaluate<string>('document.body.dataset.clicked')).toBe('save');
    await expect(page.click('text:Print', { timeout: 600 })).rejects.toThrow(/disabled/i);
    expect(await page.evaluate<string>('document.body.dataset.clicked')).toBe('save');
  });

  test('the exact role form refuses substrings, while the plain form still accepts a unique substring', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(`document.body.innerHTML = '<button>Save and send</button>'`);
    expect(await page.click('role:button:=Save', { optional: true, timeout: 300 })).toBe(false);
    expect(await page.elementState('role:button:=Save')).toMatchObject({ count: 0 });
    expect(await page.click('role:button:="Save  and send"', { timeout: 1000 })).toBe(true);
    expect(await page.click('role:button:Save', { timeout: 1000 })).toBe(true);
  });

  for (const selector of ['role:button:', 'text:']) {
    test(`${selector} can match a visible substring when the full name is hidden`, async () => {
      const { page, baseUrl } = ctx.get();
      await page.goto(`${baseUrl}/basic.html`);
      await page.evaluate(`document.body.innerHTML = '<div id="names"><button hidden>Save</button>' +
        '<button id="visible">Save changes</button></div>';
        document.body.onclick = event => document.body.dataset.clicked = event.target.id`);
      const query = `within(#names) ${selector}Save`;
      expect(await page.elementState(query)).toMatchObject({ count: 1, visible: false });
      const visible = await page.waitFor(query, { optional: true, timeout: 500 });
      const clicked = await page.click(query, { optional: true, timeout: 1000 });
      const target = await page.evaluate<string | null>('document.body.dataset.clicked ?? null');
      expect({ visible, clicked, target }).toEqual({
        visible: true,
        clicked: true,
        target: 'visible',
      });
    });

    test(`${selector} non-exact positional queries count substrings in DOM order`, async () => {
      const { page, baseUrl } = ctx.get();
      await page.goto(`${baseUrl}/basic.html`);
      await page.evaluate(`document.body.innerHTML = '<div id="names"><button>Save changes</button>' +
        '<button id="second">Save draft</button><button>Save</button><button id="last">Save</button></div>';
        document.body.onclick = event => document.body.dataset.clicked = event.target.id`);
      const query = `within(#names) ${selector}Save[2]`;
      const inspected = await page.elementState(query);
      const text = await page.text(query);
      const clicked = await page.click(query, { timeout: 1000 });
      const target = await page.evaluate<string>('document.body.dataset.clicked');

      expect(await page.click(`within(#names) ${selector}=Save[2]`, { timeout: 1000 })).toBe(true);
      expect(await page.evaluate<string>('document.body.dataset.clicked')).toBe('last');
      expect({ count: inspected.count, inspected: inspected.text, text, clicked, target }).toEqual({
        count: 1,
        inspected: 'Save draft',
        text: 'Save draft',
        clicked: true,
        target: 'second',
      });
    });
  }

  test('resolveAll with testIdAttributes emits a unique [data-cmd] candidate that resolves', async () => {
    const { page, baseUrl } = ctx.get();
    await withRetry(async () => {
      await page.goto(`${baseUrl}/icon-toolbar.html`);

      const candidates = await page.resolveAll('c2', {
        testIdAttributes: ['data-cmd'],
        includeHidden: true,
      });
      const dataCmd = candidates.find((c) => c.selector === '[data-cmd="c2"]');
      expect(dataCmd).toBeDefined();
      expect(dataCmd?.strategy).toBe('testid');

      // And the generated selector actually resolves to the right button.
      expect(await page.click('[data-cmd="c2"]')).toBe(true);
      expect(await page.text('#clicked')).toBe('c2');
    });
  }, 30000);

  test('default resolveAll (no option) never fabricates a data-cmd candidate', async () => {
    const { page, baseUrl } = ctx.get();
    await withRetry(async () => {
      await page.goto(`${baseUrl}/icon-toolbar.html`);

      const candidates = await page.resolveAll('c2', { includeHidden: true });
      expect(candidates.some((c) => c.selector.includes('data-cmd'))).toBe(false);
    });
  }, 30000);
});
