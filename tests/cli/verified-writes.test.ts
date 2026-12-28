import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { parseJsonRecord } from '../../src/utils/json.ts';
import { createAutoConnectHarness, destroyHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';
import { runCLI } from './setup.ts';

test('exec and run verify one scoped write with retries disabled', async () => {
  const h = await createAutoConnectHarness();
  const site = reliabilityFixtures();
  const cli = (...args: string[]) =>
    runCLI([...args, '--json'], { env: { ...h.discoveryEnv, BROWSER_PILOT_NO_DAEMON: '1' } });
  try {
    const connected = await cli(
      'connect',
      '--provider',
      'generic',
      '--url',
      h.browser.wsUrl,
      '--name',
      'orders'
    );
    expect(connected.json).toMatchObject({ success: true });
    const source = await Bun.file(
      new URL('../../docs/examples/save-order.json', import.meta.url)
    ).text();
    const recipe = source.replaceAll('https://app.example', site.base);
    const file = join(h.homeDir!, 'save.json');
    await Bun.write(file, recipe);
    const exec = (steps: unknown[]) => cli('exec', '-s', 'orders', JSON.stringify(steps));
    for (const status of [200, 503]) {
      site.posts.clear();
      site.orders.clear();
      site.response.status = status;
      const setup = await exec([
        { action: 'goto', url: `${site.base}/orders` },
        {
          action: 'evaluate',
          value: 'document.body.prepend(document.querySelector("#order-42")); true',
        },
      ]);
      expect(setup.json).toMatchObject({ success: true });
      const result =
        status === 200
          ? await cli('exec', '-s', 'orders', '-f', file)
          : await cli('run', file, '-s', 'orders');
      expect(parseJsonRecord(result.stdout)).toMatchObject({
        success: status === 200,
        steps: [
          {
            success: status === 200,
            outcomeStatus: status === 200 ? 'success' : 'failed',
            dispatchState: 'dispatched',
            attempts: 1,
            retrySafe: false,
            retryDecisionReason: expect.any(String),
            receipt: { dispatchState: 'dispatched', retrySafe: false },
            observation: expect.any(Object),
          },
        ],
      });
      expect([...site.posts]).toEqual([['42', 1]]);
      expect((await exec([{ action: 'evaluate', value: 'window.log' }])).json).toMatchObject({
        steps: [{ result: ['42'] }],
      });
    }

    // An absent optional target may be skipped, a submitted write cannot.
    site.posts.clear();
    site.orders.clear();
    site.response.status = 503;
    await exec([{ action: 'goto', url: `${site.base}/orders` }]);
    const optionalSave = { ...JSON.parse(recipe)[0], optional: true };
    const dependent = { action: 'evaluate', value: "window.log.push('dependent')" };
    await Bun.write(file, JSON.stringify([optionalSave, dependent]));
    const rejected = await cli('run', file, '-s', 'orders', '--on-fail', 'continue');
    expect(rejected.exitCode).toBe(1);
    expect(rejected.json).toMatchObject({
      success: false,
      stoppedAtIndex: 0,
      steps: [{ success: false, outcomeStatus: 'failed', dispatchState: 'dispatched' }],
    });
    expect((await exec([{ action: 'evaluate', value: 'window.log' }])).json).toMatchObject({
      steps: [{ result: ['42'] }],
    });
    expect([...site.posts]).toEqual([['42', 1]]);
    await Bun.write(file, JSON.stringify([{ ...optionalSave, selector: '.absent' }, dependent]));
    const absent = await cli('run', file, '-s', 'orders');
    expect(absent.exitCode).toBe(0);
    expect(absent.json).toMatchObject({
      success: true,
      steps: [{ dispatchState: 'not_dispatched' }, { success: true }],
    });
    expect([...site.posts]).toEqual([['42', 1]]);

    // Match both rows. Neither the refusal nor a subsequent read may cause another write.
    site.posts.clear();
    await Bun.write(file, recipe.replace("[data-order-id='42']", '[data-order-id]'));
    const conflict = await cli('exec', '-s', 'orders', '-f', file);
    expect(conflict.json).toMatchObject({
      success: false,
      steps: [
        {
          failureReason: 'ambiguous_target',
          dispatchState: 'not_dispatched',
          suggestion: expect.any(String),
        },
      ],
    });
    expect(site.posts.size).toBe(0);
  } finally {
    await site.server.stop(true);
    await destroyHarness(h);
  }
}, 180000);
