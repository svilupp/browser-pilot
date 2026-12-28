/** Visual ref overlay: labels, element markers, and clean removal. */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { injectRefOverlay, removeRefOverlay } from '../../src/browser/overlay.ts';
import type { Page } from '../../src/index.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

function readOverlay(page: Page) {
  return page.evaluate<{
    containers: number;
    styles: number;
    labelCount: number;
    marked: Record<string, { id: string; left: number; top: number }>;
    labels: Record<string, { left: number; top: number }>;
  }>(`(() => {
    const place = (el) => {
      const { left, top } = el.getBoundingClientRect();
      return { left: Math.round(left), top: Math.round(top) };
    };
    return {
      containers: document.querySelectorAll('#__bp-overlay-container').length,
      styles: document.querySelectorAll('#__bp-overlay-styles').length,
      labelCount: document.querySelectorAll('.__bp-ref-label').length,
      marked: Object.fromEntries([...document.querySelectorAll('[data-bp-ref]')].map((el) =>
        [el.dataset.bpRef, { id: el.id, ...place(el) }])),
      labels: Object.fromEntries([...document.querySelectorAll('.__bp-ref-label')].map((el) =>
        [el.textContent, place(el)])),
    };
  })()`);
}

test('labels every interactive element 16px above its own box on a scrolled page', async () => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/form.html`);
  await page.evaluate(`document.body.style.minHeight = '300vh'; scrollTo(0, 90)`);
  expect(await page.evaluate<number>('scrollY')).toBe(90);
  const snapshot = await page.snapshot();

  await injectRefOverlay(page, snapshot);

  const { marked, labels, labelCount } = await readOverlay(page);
  const refs = snapshot.interactiveElements.map((element) => element.ref).sort();
  expect(refs.length).toBeGreaterThan(1);
  expect(Object.keys(marked).sort()).toEqual(refs);
  expect(labelCount).toBe(refs.length);
  expect(labels).toEqual(
    Object.fromEntries(
      Object.entries(marked).map(([ref, { left, top }]) => [ref, { left, top: top - 16 }])
    )
  );
  const submit = snapshot.interactiveElements.find((element) => element.role === 'button');
  expect(marked[submit!.ref]?.id).toBe('submit-btn');
});

test('injecting twice keeps one overlay, and removal leaves nothing and allows a new one', async () => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/form.html`);
  const snapshot = await page.snapshot();

  await injectRefOverlay(page, snapshot);
  const first = await readOverlay(page);
  await injectRefOverlay(page, snapshot);
  expect(await readOverlay(page)).toEqual(first);
  expect(first).toMatchObject({ containers: 1, styles: 1 });

  await removeRefOverlay(page);
  expect(await readOverlay(page)).toEqual({
    containers: 0,
    styles: 0,
    labelCount: 0,
    marked: {},
    labels: {},
  });

  await injectRefOverlay(page, snapshot);
  expect(await readOverlay(page)).toEqual(first);
});
