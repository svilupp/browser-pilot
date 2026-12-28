/** Visibility and covering states reported by `bp diagnose`, checked against real layout. */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { diagnoseElement } from '../../src/browser/diagnose.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

const cover = (css: string) => `<div id="cover" class="veil" style="position:fixed;${css}"></div>`;

const cases = [
  { name: 'plain', visible: true, covered: false, clickable: true },
  {
    name: 'child at the click point',
    content: '<span>Go</span>',
    visible: true,
    covered: false,
    clickable: true,
  },
  {
    name: 'covered corner',
    after: cover('left:0;top:0;width:60px;height:60px'),
    visible: true,
    covered: false,
    clickable: true,
  },
  {
    name: 'covered centre',
    after: cover('inset:0;z-index:7'),
    visible: true,
    covered: true,
    clickable: false,
    reason: 'covered by another element',
  },
  { name: 'display', css: 'display:none', visible: false, reason: 'display: none' },
  { name: 'visibility', css: 'visibility:hidden', visible: false, reason: 'visibility: hidden' },
  { name: 'opacity', css: 'opacity:0', visible: false, reason: 'opacity: 0' },
  {
    name: 'zero size',
    css: 'width:0;height:0;padding:0;border:0',
    content: '',
    visible: false,
    reason: 'zero dimensions',
  },
  { name: 'offscreen', css: 'left:-1000px', visible: false, reason: 'outside viewport' },
  {
    name: 'pointer-events',
    css: 'pointer-events:none',
    visible: true,
    clickable: false,
    reason: 'pointer-events:none',
  },
  { name: 'disabled', attrs: 'disabled', visible: true, clickable: false, reason: 'disabled' },
];

for (const { name, css, attrs, content, after, visible, covered, clickable, reason } of cases) {
  test(`diagnose reports ${name}`, async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(
      `document.body.innerHTML = ${JSON.stringify(
        `<button id="go" ${attrs ?? ''} style="position:absolute;left:50px;top:50px;width:120px;height:80px;${css ?? ''}">${content ?? 'Go'}</button>${after ?? ''}`
      )}`
    );

    const result = await diagnoseElement(page, '#go');
    if (!result.matched) throw new Error('#go did not match');
    const { visibility, interactivity } = result;

    expect(visibility.visible).toBe(visible);
    expect(interactivity.clickable).toBe(clickable ?? false);
    if (covered !== undefined) expect(interactivity.covered).toBe(covered);
    if (visible) expect(visibility.reasons).toEqual([]);
    else expect(visibility.reasons).toContain(reason!);
    if (visible && reason) expect(interactivity.reason).toContain(reason);
    if (covered) {
      expect(interactivity.coveringElement).toEqual({
        tagName: 'div',
        id: 'cover',
        className: 'veil',
        zIndex: 7,
      });
    }
  });
}
