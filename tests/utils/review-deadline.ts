import assert from 'node:assert/strict';
import type { Page } from '../../src/index.ts';

/** Keep the renderer busy, so queued page work waits, until the returned function runs. */
export function blockRenderer(page: Page, setup = ''): () => Promise<void> {
  const blocked = page.evaluate(`${setup}; while (true) {}`).then(
    () => assert.fail('The blocking script ended on its own'),
    () => {}
  );
  return async () => {
    await page.cdpClient.send('Runtime.terminateExecution');
    await blocked;
  };
}

/** Ended by an action deadline of at most 999 ms, not by the 30 s limit on a CDP command. */
export const deadlineError = /Action deadline exceeded|timed out after \d{1,3}ms/;

export async function checkFillDeadline(page: Page) {
  const release = blockRenderer(page);
  try {
    await assert.rejects(page.fill('#value', 'late write', { timeout: 100 }), deadlineError);
  } finally {
    await release();
  }
  assert.equal(await page.evaluate('document.querySelector("#value").value'), 'leaf original');
}
