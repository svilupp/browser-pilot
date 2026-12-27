import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Recorder } from '../../src/recording/recorder.ts';
import { LiveTraceCollector } from '../../src/trace/live.ts';
import { waitUntil } from '../utils/retry.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
test('stop/restart and future navigation remove only recorder-owned resources', async () => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/basic.html`);
  const native = await page.evaluate(() => String(window.WebSocket));
  const trace = new LiveTraceCollector(page.cdpClient);
  await trace.start();
  const recorder = new Recorder(page.cdpClient, { listen: true });
  await recorder.start();
  await page.evaluate(() =>
    document
      .querySelector('#show-dynamic')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
  );
  const first = await recorder.stop();
  expect(first.steps.filter((s) => s.action === 'click')).toHaveLength(1);
  expect(first.capture?.cleanupErrors).toEqual([]);
  const count = recorder.getEvents().length;
  await page.goto(`${baseUrl}/basic.html?after-stop=1`);
  await page.evaluate(() => {
    console.error('trace consumer survives recorder stop');
    document
      .querySelector('#show-dynamic')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(recorder.getEvents()).toHaveLength(count);
  expect(
    await page.evaluate(
      () =>
        Object.keys((window as unknown as { __bpRecorders?: object }).__bpRecorders ?? {}).length
    )
  ).toBe(0);
  expect(trace.getEvents().some((e) => e.event === 'console.error')).toBe(true);
  await recorder.start();
  await page.evaluate(() =>
    document
      .querySelector('#show-dynamic')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
  );
  const second = await recorder.stop();
  expect(second.steps.filter((s) => s.action === 'click')).toHaveLength(1);
  expect(second.capture?.cleanupErrors).toEqual([]);
  await trace.stop();
  expect(await page.evaluate(() => String(window.WebSocket))).toBe(native);
  expect(
    await page.evaluate(() =>
      Boolean((window as unknown as { __bpTraceHub?: unknown }).__bpTraceHub)
    )
  ).toBe(false);
  await page.goto(`${baseUrl}/basic.html?after-dispose=1`);
  expect(
    await page.evaluate(() =>
      Boolean((window as unknown as { __bpTraceHub?: unknown }).__bpTraceHub)
    )
  ).toBe(false);
}, 30000);

test('page-side recorder lease expires without affecting another trace owner', async () => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/basic.html`);
  const trace = new LiveTraceCollector(page.cdpClient);
  await trace.start();
  const fresh = new Recorder(page.cdpClient, { maxIdleMs: 120_000 });
  const idle = new Recorder(page.cdpClient, { maxIdleMs: 60_000 });
  await fresh.start();
  await idle.start();
  const lease = (recorder: Recorder) => `window.__bpRecorderLeases[${JSON.stringify(recorder.id)}]`;
  const active = () => page.evaluate('Object.keys(window.__bpRecorders)');

  const aged = (await page.evaluate(`${lease(fresh)} = Date.now() - 30000`)) as number;
  await fresh.heartbeat();
  expect(await page.evaluate(lease(fresh))).toBeGreaterThanOrEqual(aged + 30_000);

  // Both leases are equally old, but only `idle` allows less. `fresh` started first and
  // checks on the same interval, so it has survived a check by the time `idle` is gone.
  expect(await active()).toEqual([fresh.id, idle.id]);
  await page.evaluate(`${lease(fresh)} = ${lease(idle)} = Date.now() - 61000`);
  await waitUntil(async () => !((await active()) as string[]).includes(idle.id), {
    timeout: 15_000,
  });
  expect(await active()).toEqual([fresh.id]);

  await page.evaluate(() =>
    window.dispatchEvent(new ErrorEvent('error', { message: 'surviving independent trace' }))
  );
  expect(trace.getEvents().map((event) => event.summary)).toContain('surviving independent trace');
  const received = async (recorder: Recorder) =>
    (await recorder.stop()).traceEvents?.some(
      (event) => event.summary === 'surviving independent trace'
    );
  expect(await received(idle)).toBe(false);
  expect(await received(fresh)).toBe(true);
  await trace.stop();
}, 30000);
