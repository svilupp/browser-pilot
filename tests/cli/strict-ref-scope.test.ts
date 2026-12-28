import { expect, test } from 'bun:test';
import type { Step } from '../../src/actions/types.ts';
import type { PageSnapshot } from '../../src/browser/types.ts';
import { createAutoConnectHarness, destroyHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';
import { runCLI } from './setup.ts';

const row42 = { within: "[data-order-id='42']" };
const rekey = "document.querySelector('[data-order-id]').dataset.orderId = '43'; true";
const row = `<div data-order-id="42">
  <button id="save" onclick="
    const key = this.parentElement.dataset.orderId;
    log.push(key);
    fetch('/orders/' + key + '/save', {method:'POST'}).then(response => response.json())
      .then(result => this.nextElementSibling.textContent = result.ok ? 'Saved ' + key : 'Rejected');
  ">Save</button><span id="state">Idle</span>
</div>
<script>window.originalSave = document.getElementById('save')</script>`;

test('strict CLI refs require a record scope and retain it before pressing a recycled control', async () => {
  const harness = await createAutoConnectHarness();
  const site = reliabilityFixtures(new Map([['/virtual-row', row]]));
  site.response.delay = 0;
  const cli = (...args: string[]) =>
    runCLI([...args, '--json'], {
      env: { ...harness.discoveryEnv, BROWSER_PILOT_NO_DAEMON: '1' },
    });
  const exec = (...steps: Step[]) => cli('exec', '-s', 'orders', JSON.stringify(steps));
  const evaluate = (value: string) => exec({ action: 'evaluate', value });
  const capture = async () => {
    site.posts.clear();
    expect((await exec({ action: 'goto', url: `${site.base}/virtual-row` })).json).toMatchObject({
      success: true,
    });
    const result = await cli('snapshot', '-s', 'orders');
    expect(result.exitCode).toBe(0);
    const ref = (result.json as PageSnapshot).interactiveElements.find(
      (element) => element.name === 'Save'
    )?.ref;
    if (!ref) throw new Error('Save ref missing from CLI snapshot');
    return `ref:${ref}`;
  };
  const write = (ref: string, strictTarget?: Step['strictTarget']) =>
    exec({
      action: 'click',
      selector: [ref, '#save'],
      dangerous: true,
      strictTarget,
      retry: 0,
      timeout: 1500,
      expectAll: [
        { kind: 'textChanges', selector: '#state', from: 'Idle', to: 'Saved 42', mode: 'exact' },
      ],
    });
  const inspect = () =>
    evaluate(`({
      sameNode: window.originalSave === document.getElementById('save'),
      key: window.originalSave.parentElement.dataset.orderId,
      handlers: window.log
    })`);

  try {
    expect(
      (
        await cli(
          'connect',
          '--provider',
          'generic',
          '--browser-url',
          harness.browser.wsUrl,
          '--name',
          'orders'
        )
      ).json
    ).toMatchObject({ success: true });

    const unscopedRef = await capture();
    await evaluate(rekey);
    const unscoped = await write(unscopedRef);
    expect(unscoped.json).toMatchObject({
      success: false,
      steps: [
        {
          failureReason: 'ambiguous_target',
          dispatchState: 'not_dispatched',
          receipt: { inputEventsSent: [] },
        },
      ],
    });
    expect((await inspect()).json).toMatchObject({
      steps: [{ result: { sameNode: true, key: '43', handlers: [] } }],
    });
    expect([...site.posts]).toEqual([]);

    const movedRef = await capture();
    const recycled = await evaluate(`
      const oldRow = window.originalSave.parentElement;
      const other = oldRow.cloneNode(true);
      oldRow.dataset.orderId = '43';
      document.body.append(other);
      document.querySelectorAll("[data-order-id='42'] #save").length;
    `);
    expect(recycled.json).toMatchObject({ success: true, steps: [{ result: 1 }] });
    const moved = await write(movedRef, row42);
    expect(moved.json).toMatchObject({
      success: false,
      steps: [
        {
          failureReason: 'replaced',
          dispatchState: 'not_dispatched',
          receipt: { inputEventsSent: [] },
        },
      ],
    });
    expect((await inspect()).json).toMatchObject({
      steps: [{ result: { sameNode: true, key: '43', handlers: [] } }],
    });
    expect([...site.posts]).toEqual([]);

    const refBeforeMovement = await capture();
    await evaluate(`window.originalSave.addEventListener('mousemove', () => {
      ${rekey}
    }, {once: true}); true`);
    const changedOnMove = await write(refBeforeMovement, row42);
    expect(changedOnMove.json).toMatchObject({
      success: false,
      steps: [{ failureReason: 'replaced', receipt: { inputEventsSent: ['mouseMoved'] } }],
    });
    expect((await inspect()).json).toMatchObject({
      steps: [{ result: { sameNode: true, key: '43', handlers: [] } }],
    });
    expect([...site.posts]).toEqual([]);

    const scopedRef = await capture();
    expect((await write(scopedRef, row42)).json).toMatchObject({
      success: true,
      steps: [{ success: true, dispatchState: 'dispatched', attempts: 1 }],
    });
    expect((await inspect()).json).toMatchObject({
      steps: [{ result: { sameNode: true, key: '42', handlers: ['42'] } }],
    });
    expect([...site.posts]).toEqual([['42', 1]]);
  } finally {
    await cli('close', '-s', 'orders');
    await site.server.stop(true);
    await destroyHarness(harness);
  }
}, 180000);
