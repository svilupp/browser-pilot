import { describe, expect, it } from 'bun:test';
import { detectCoveringElement, getVisibilityState } from '../../src/browser/visibility.ts';

const VISIBLE = { display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto' };
const BOX = { left: 10, top: 10, width: 100, height: 50 };

/** Runs the page function against a fake element, so the tests cover the script itself. */
function pageWith(options: { style?: object; box?: Partial<typeof BOX>; top?: object | null }) {
  const box = { ...BOX, ...options.box };
  const element = {
    getBoundingClientRect: () => ({
      ...box,
      right: box.left + box.width,
      bottom: box.top + box.height,
    }),
    contains: (other: { inside?: boolean }) => other.inside === true,
  };
  const top = options.top === undefined ? element : options.top;
  return {
    send: async (method: string, params: Record<string, unknown>) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'element' } };
      expect(method).toBe('Runtime.callFunctionOn');
      expect(params).toMatchObject({ objectId: 'element', returnByValue: true });
      const run = new Function(
        'window',
        'document',
        'getComputedStyle',
        `return (${params['functionDeclaration'] as string})`
      )(
        { innerWidth: 800, innerHeight: 600 },
        { elementFromPoint: (x: number, y: number) => (x === 60 && y === 35 ? top : null) },
        (el: object) => ({ ...VISIBLE, ...(el === element ? options.style : { zIndex: '1000' }) })
      ) as () => unknown;
      return { result: { value: run.call(element) } };
    },
  } as never;
}

const unresolved = { send: async () => ({}) } as never;

describe('getVisibilityState', () => {
  it.each([
    [{}, []],
    [{ style: { display: 'none' } }, ['display: none']],
    [{ style: { visibility: 'hidden' } }, ['visibility: hidden']],
    [{ style: { opacity: '0' } }, ['opacity: 0']],
    [{ box: { width: 0, height: 0 } }, ['zero dimensions']],
    [{ box: { width: 0 } }, ['zero width']],
    [{ box: { height: 0 } }, ['zero height']],
    [{ box: { top: 700 } }, ['outside viewport']],
  ])('%j gives reasons %j', async (options, reasons) => {
    const state = await getVisibilityState(pageWith(options), 1);
    expect(state).toMatchObject({ visible: reasons.length === 0, reasons });
  });

  it('returns null when the node cannot be resolved', async () => {
    expect(await getVisibilityState(unresolved, 1)).toBeNull();
  });
});

describe('detectCoveringElement', () => {
  it('describes the element on top', async () => {
    const top = { tagName: 'DIV', id: 'modal', className: 'overlay' };
    expect(await detectCoveringElement(pageWith({ top }), 1)).toEqual({
      tagName: 'div',
      id: 'modal',
      className: 'overlay',
      zIndex: 1000,
    });
  });

  it.each([
    ['itself', undefined],
    ['its own child', { tagName: 'SPAN', inside: true }],
    ['nothing', null],
  ])('is not covered by %s', async (_name, top) => {
    expect(await detectCoveringElement(pageWith({ top }), 1)).toBeNull();
  });

  it('returns null when the node cannot be resolved', async () => {
    expect(await detectCoveringElement(unresolved, 1)).toBeNull();
  });
});
