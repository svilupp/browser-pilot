import { expect, test } from 'bun:test';
import { Page } from '../../src/browser/page.ts';
import type { CDPClient } from '../../src/cdp/client.ts';

/**
 * A page with a 100x40 #target. The first scroll leaves it half below the
 * fold unless `reached`; a centred scroll then brings it to y=280.
 */
function pageWithTarget(options: { reached: boolean; quads: boolean }) {
  let top = 900;
  const scrolls: string[] = [];
  const moves: unknown[] = [];
  const element = {
    ownerDocument: { visibilityState: 'visible' },
    getBoundingClientRect: () => ({
      top,
      left: 10,
      bottom: top + 40,
      right: 110,
      width: 100,
      height: 40,
    }),
    scrollIntoView: ({ block }: { block?: string }) => {
      scrolls.push(`script ${block}`);
      if (block === 'center') top = 280;
    },
  };
  /** Run the viewport and scroll scripts; the actionability checks are not under test. */
  const callOnElement = (declaration: string) => {
    if (/rect\.bottom <= window|scrollIntoView|return this\.ownerDocument/.test(declaration)) {
      const window = { innerWidth: 800, innerHeight: 600 };
      return new Function('window', `return (${declaration})`)(window).call(element);
    }
    if (declaration.includes('this.verify(focused, related)')) return null;
    return { actionable: true };
  };
  const cdp = {
    on() {},
    off() {},
    async send(method: string, params: Record<string, unknown> = {}) {
      switch (method) {
        case 'Runtime.evaluate':
          return { result: { objectId: 'binding' } };
        case 'Runtime.getProperties':
          return {
            result: [
              { name: 'element', value: { objectId: 'target' } },
              { name: 'selector', value: { value: '#target' } },
            ],
          };
        case 'DOM.describeNode':
          return { node: { nodeId: 10, backendNodeId: 20 } };
        case 'Page.getLayoutMetrics':
          return {
            cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
            cssVisualViewport: { offsetX: 0, offsetY: 0, scale: 1 },
          };
        case 'DOM.scrollIntoViewIfNeeded':
          scrolls.push('native');
          top = options.reached ? 280 : 580;
          return {};
        case 'DOM.getContentQuads':
          if (!options.quads) throw new Error('No quads');
          return { quads: [[10, top, 110, top, 110, top + 40, 10, top + 40]] };
        case 'DOM.getBoxModel':
          return { model: { content: [30, top, 130, top, 130, top + 40, 30, top + 40] } };
        case 'DOM.getNodeForLocation':
          return { backendNodeId: 20, frameId: 'main' };
        case 'Runtime.callFunctionOn':
          return { result: { value: callOnElement(String(params['functionDeclaration'])) } };
        case 'Input.dispatchMouseEvent':
          moves.push([params['type'], params['x'], params['y']]);
          return {};
        default:
          return {};
      }
    },
  };
  return { page: new Page(cdp as unknown as CDPClient, 'target'), moves, scrolls };
}

test.each([
  [
    'centres an element the first scroll left clipped',
    false,
    true,
    60,
    ['native', 'script center'],
  ],
  ['does not scroll again when the element is in view', true, true, 60, ['native']],
  ['uses the box model when content quads are unavailable', true, false, 80, ['native']],
])('%s', async (_name, reached, quads, x, scrolls) => {
  const fixture = pageWithTarget({ reached, quads });
  expect(await fixture.page.hover('#target')).toBe(true);
  expect(fixture.scrolls).toEqual(scrolls);
  expect(fixture.moves).toEqual([['mouseMoved', x, 300]]);
});
