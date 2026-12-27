/**
 * Snapshot and screenshot integration tests
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { withRetry } from '../utils/retry.ts';
import { TestContext } from './setup.ts';

// Each test file gets its own isolated context
const ctx = new TestContext();

describe('Snapshot and Screenshot', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());
  afterEach(() => ctx.resetPage());

  // === Page Snapshot Tests ===

  test('snapshots include and can click the last of 5,000 buttons', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(`document.body.innerHTML = Array.from({ length: 5000 }, (_, i) =>
      '<button>Item ' + (i + 1) + '</button>').join('');
      document.body.onclick = event => document.body.dataset.clicked = event.target.textContent`);
    const snapshot = await page.snapshot();
    expect(snapshot.interactiveElements).toHaveLength(5000);
    expect(snapshot.structuralRefsTruncated).toBe(true);
    const last = snapshot.interactiveElements.at(-1);
    expect(last?.name).toBe('Item 5000');
    expect(await page.click(`ref:${last?.ref}`)).toBe(true);
    expect(await page.evaluate<string>('document.body.dataset.clicked')).toBe('Item 5000');
  });

  test('main-page snapshot refs survive 15 cycles of four iframes reloading every 500 ms', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
    await page.evaluate(`(() => {
      document.body.innerHTML = '<button id="go">Go</button>';
      window.clicks = 0;
      document.getElementById('go').onclick = () => window.clicks++;
      window.frameLoads = 0;
      const frames = Array.from({ length: 4 }, () => {
        const frame = document.createElement('iframe');
        frame.onload = () => window.frameLoads++;
        frame.src = '/basic.html';
        document.body.append(frame);
        return frame;
      });
      window.startFrameReloads = () => setInterval(() => {
        for (const frame of frames) frame.contentWindow.location.reload();
      }, 500);
    })()`);
    async function waitForLoads(count: number) {
      const deadline = Date.now() + 3000;
      while ((await page.evaluate<number>('window.frameLoads')) < count) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${count} frame loads`);
        await Bun.sleep(20);
      }
    }
    async function goRef() {
      const ref = (await page.snapshot()).interactiveElements.find((el) => el.name === 'Go')?.ref;
      if (!ref) throw new Error('Missing Go ref');
      return `ref:${ref}`;
    }
    await waitForLoads(4);
    expect(await page.click(await goRef())).toBe(true);
    const timer = await page.evaluate<number>('window.startFrameReloads()');
    const failures: string[] = [];
    try {
      for (let i = 0; i < 15; i++) {
        try {
          const ref = await goRef();
          await waitForLoads(8 + i * 4);
          expect(await page.click(ref, { timeout: 500 })).toBe(true);
        } catch (error) {
          failures.push(String(error));
        }
      }
    } finally {
      await page.evaluate(`clearInterval(${timer})`);
    }
    console.log('Frame reload cycles failed:', failures.length, '/ 15', failures[0] ?? '');
    expect(failures).toEqual([]);
    expect(await page.evaluate<number>('window.clicks')).toBe(16);
  }, 25000);

  test('same-document navigation only invalidates refs in the selected frame or its ancestor', async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/iframe-parent.html`);
    await page.evaluate(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.id = 'sibling';
      frame.onload = () => resolve(true);
      frame.src = '/basic.html';
      document.body.append(frame);
    })`);
    expect(await page.switchToFrame('#child-frame')).toBe(true);
    page.importRefMap({ e42: 42 });
    await page.evaluate(`location.hash = 'selected'`);
    expect(page.exportRefMap()).toEqual({});
    page.importRefMap({ e43: 43 });
    await page.evaluate(`parent.location.hash = 'ancestor'`);
    expect(page.exportRefMap()).toEqual({});
    page.importRefMap({ e44: 44 });
    await page.evaluate(
      `parent.document.getElementById('sibling').contentWindow.location.hash = 'sibling'`
    );
    expect(page.exportRefMap()).toEqual({ e44: 44 });
  });

  test('should get page snapshot', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/form.html`);

      const snapshot = await page.snapshot();

      expect(snapshot.url).toContain('/form.html');
      expect(snapshot.title).toBe('Form Test Page');
      expect(snapshot.timestamp).toBeTruthy();
      expect(snapshot.accessibilityTree).toBeInstanceOf(Array);
      expect(snapshot.interactiveElements).toBeInstanceOf(Array);
      expect(typeof snapshot.text).toBe('string');
    });
  });

  test('should identify interactive elements', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/form.html`);

      const snapshot = await page.snapshot();

      // Should find form inputs
      const hasTextbox = snapshot.interactiveElements.some((e) => e.role === 'textbox');
      const hasButton = snapshot.interactiveElements.some((e) => e.role === 'button');

      expect(hasTextbox).toBe(true);
      expect(hasButton).toBe(true);
    });
  });

  test('should have unique refs for elements', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/form.html`);

      const snapshot = await page.snapshot();

      const refs = snapshot.interactiveElements.map((e) => e.ref);
      const uniqueRefs = new Set(refs);

      // All refs should be unique
      expect(refs.length).toBe(uniqueRefs.size);
    });
  });

  test('should include element selectors', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/form.html`);

      const snapshot = await page.snapshot();

      // Elements should have selectors
      const elementsWithSelectors = snapshot.interactiveElements.filter(
        (e) => e.selector && e.selector.length > 0
      );

      expect(elementsWithSelectors.length).toBeGreaterThan(0);
    });
  });

  test('should get text representation', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/basic.html`);

      const snapshot = await page.snapshot();

      // Text should contain page content
      expect(snapshot.text).toContain('Basic Test Page');
    });
  });

  test('should use ref: notation in text snapshots', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/form.html`);

      const snapshot = await page.snapshot();

      expect(snapshot.text).toContain('ref:e');
      expect(snapshot.text).not.toContain('[ref=');
    });
  });

  test('should filter snapshots by accessibility role', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/checkboxes.html`);

      const snapshot = await page.snapshot({ roles: ['radio'] });

      expect(snapshot.accessibilityTree.length).toBeGreaterThan(0);
      expect(snapshot.accessibilityTree.every((node) => node.role === 'radio')).toBe(true);
      expect(snapshot.text).toContain('radio');
      expect(snapshot.text).not.toContain('[ref=');
    });
  });

  // === Screenshot Tests ===

  test('should take PNG screenshot', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/basic.html`);

      const screenshot = await page.screenshot({ format: 'png' });

      expect(typeof screenshot).toBe('string');
      expect(screenshot.length).toBeGreaterThan(100);

      // Should be valid base64
      const decoded = Buffer.from(screenshot, 'base64');
      expect(decoded.length).toBeGreaterThan(100);
    });
  });

  test('should take JPEG screenshot', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/basic.html`);

      const screenshot = await page.screenshot({ format: 'jpeg', quality: 80 });

      expect(typeof screenshot).toBe('string');
      expect(screenshot.length).toBeGreaterThan(100);
    });
  });

  test('should take full page screenshot', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/checkboxes.html`);

      const screenshot = await page.screenshot({ format: 'png', fullPage: true });

      expect(typeof screenshot).toBe('string');
      expect(screenshot.length).toBeGreaterThan(100);
    });
  });

  // === Text Extraction Tests ===

  test('should extract all text from page', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/basic.html`);

      const text = await page.text();

      expect(text).toContain('Basic Test Page');
      expect(text).toContain('test content');
      expect(text).toContain('multiple paragraphs');
    });
  });

  test('should extract text from selector', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/basic.html`);

      const text = await page.text('.content');

      expect(text).toContain('test content');
    });
  });

  test('should extract text after dynamic content appears', async () => {
    const { page, baseUrl } = ctx.get();

    await withRetry(async () => {
      await page.goto(`${baseUrl}/basic.html`);

      // Click to show dynamic content
      await page.click('#show-dynamic');

      // Extract text
      const text = await page.text();

      expect(text).toContain('Dynamic content loaded');
    });
  });
});
