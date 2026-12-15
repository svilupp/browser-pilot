import assert from 'node:assert/strict';
import type { Page } from '../../src/index.ts';

/** Queue a real renderer task ahead of the fill, independent of the selector implementation. */
export async function checkFillDeadline(page: Page) {
  const blocked = page.evaluate(
    '(() => { const end = performance.now() + 600; while (performance.now() < end) {} return true; })()'
  );
  const started = performance.now();
  await assert.rejects(page.fill('#value', 'late write', { timeout: 100 }));
  assert.ok(performance.now() - started < 400, 'fill exceeded its action deadline');
  await blocked;
  assert.equal(await page.evaluate('document.querySelector("#value").value'), 'leaf original');
}
