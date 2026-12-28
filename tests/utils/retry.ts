/**
 * Poll a condition until it holds or the time runs out
 */
export async function waitUntil(
  condition: () => Promise<boolean> | boolean,
  options: { timeout?: number; interval?: number; message?: string } = {}
): Promise<void> {
  const { timeout = 20000, interval = 100, message = 'Condition not met' } = options;
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(interval);
  }

  throw new Error(`Timeout: ${message} (waited ${timeout}ms)`);
}
