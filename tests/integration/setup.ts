/**
 * Integration test context factory
 *
 * Each test file should create its own TestContext instance to get
 * an isolated harness (browser + server) that doesn't conflict with
 * other test files running in parallel.
 *
 * Usage in test files:
 *   const ctx = new TestContext();
 *   beforeAll(() => ctx.setup());
 *   afterAll(() => ctx.teardown());
 *   test('example', async () => {
 *     const { page, baseUrl } = ctx.get();
 *     await page.goto(`${baseUrl}/page.html`);
 *   });
 */

import type { Page } from '../../src/index.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';

/**
 * Test context class - each test file creates its own instance
 */
export class TestContext {
  private harness: TestHarness | null = null;
  private page: Page | null = null;

  /**
   * Initialize the test harness (call in beforeAll)
   */
  async setup(): Promise<TestHarness> {
    console.log('\n  Setting up integration test harness...');
    this.harness = await createTestHarness();
    this.page = await this.harness.browser.page();
    return this.harness;
  }

  /**
   * Cleanup the test harness (call in afterAll)
   */
  async teardown(): Promise<void> {
    if (this.harness) {
      await destroyHarness(this.harness);
      this.harness = null;
    }
    this.page = null;
  }

  /**
   * Get the page and baseUrl for tests
   */
  get(): { page: Page; baseUrl: string } {
    if (!this.page || !this.harness) {
      throw new Error('Test harness not initialized. Call setup() in beforeAll.');
    }
    return { page: this.page, baseUrl: this.harness.baseUrl };
  }

  /**
   * Reset page state between tests for clean isolation
   * Call this in afterEach to prevent state bleeding between tests
   */
  async resetPage(): Promise<void> {
    if (this.page) {
      await this.page.reset();
    }
  }
}
