import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnerActionService } from '../../src/core/owner-actions/executor.ts';
import type {
  OwnerActionContext,
  OwnerActionReceipt,
  OwnerApproval,
  PreparedAction,
} from '../../src/core/owner-actions/types.ts';
import type { Page } from '../../src/index.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';

const row = '[data-order-id="42"]';
const fixture = `
  <section id="row" data-order-id="42" style="width:180px">
    <button id="save" style="width:140px;height:48px">Save</button>
    <p id="status">Idle</p>
  </section>
  <button id="next" onclick="log.push('next')">Next</button>
  <script>
    const replace = location.search === '?replace';
    const row = document.querySelector('#row');
    const save = document.querySelector('#save');
    window.ends = [];
    window.downs = [];
    document.addEventListener('pointerdown', event => downs.push(event.target.id), true);
    let capture, pointerId;
    window.isHeld = () => Boolean(capture?.hasPointerCapture(pointerId) || row.matches(':active'));
    save.addEventListener('pointerdown', event => {
      pointerId = event.pointerId;
      capture = replace ? row : save;
      capture.setPointerCapture(pointerId);
    });
    save.addEventListener('mousedown', () => {
      if (replace) {
        const replacement = save.cloneNode(true);
        replacement.dataset.orderId = '43';
        save.replaceWith(replacement);
      } else {
        row.dataset.orderId = '43';
      }
    });
    for (const type of ['pointerup','pointercancel','click','auxclick'])
      document.addEventListener(type, event => ends.push([type, event.buttons]), true);
    row.addEventListener('click', () => {
      const order = row.querySelector('button').dataset.orderId ?? row.dataset.orderId;
      log.push(order);
      fetch('/orders/' + order + '/save', { method: 'POST' });
      document.querySelector('#status').textContent = 'Saved';
    });
    row.addEventListener('auxclick', () => log.push('auxclick'));
  </script>`;

describe('release refuses a changed order after mousedown in Chrome', () => {
  let site: ReturnType<typeof reliabilityFixtures>;
  let harness: TestHarness | undefined;
  let profile: string;
  let page: Page;

  beforeAll(async () => {
    site = reliabilityFixtures(new Map([['/release', fixture]]));
    site.response.delay = 0;
    profile = await mkdtemp(join(tmpdir(), 'bp-release-'));
    harness = await createTestHarness({ userDataDir: profile });
    page = await harness.browser.page();
    console.log('Release regression browser', await page.evaluate('navigator.userAgent'));
  }, 15000);

  afterAll(async () => {
    try {
      if (harness) await destroyHarness(harness);
    } finally {
      site?.server.stop(true);
      if (profile) await rm(profile, { recursive: true, force: true });
    }
  });

  async function open(mode: string) {
    site.posts.clear();
    await page.goto(`${site.base}/release?${mode}`);
  }

  async function evidence() {
    return {
      handlers: await page.evaluate<string[]>('window.log'),
      posts: [...site.posts],
      held: await page.evaluate<boolean>('window.isHeld()'),
      downs: await page.evaluate<string[]>('window.downs'),
      ends: await page.evaluate<Array<[string, number]>>('window.ends'),
    };
  }

  async function assertNeutralized() {
    expect(await evidence()).toEqual({
      handlers: [],
      posts: [],
      held: false,
      downs: ['save'],
      ends: [],
    });
    await page.click('#next', { strictTarget: true, timeout: 1500 });
    expect(await page.evaluate<string[]>('window.log')).toEqual(['next']);
    expect([...site.posts]).toEqual([]);
  }

  for (const mode of ['rekey', 'replace']) {
    test(`Page refuses ${mode} between press and release`, async () => {
      await open(mode);
      const {
        steps: [result],
      } = await page.batch([
        {
          action: 'click',
          selector: '#save',
          strictTarget: { within: row },
          dangerous: true,
          retry: 1,
          timeout: 1500,
          observeTimeoutMs: 100,
          expectAll: [
            {
              kind: 'networkResponse',
              method: 'POST',
              urlPattern: `${site.base}/orders/42/save`,
              status: 200,
            },
            {
              kind: 'textChanges',
              selector: `${row} #status`,
              from: 'Idle',
              to: 'Saved',
              mode: 'exact',
            },
          ],
        },
      ]);
      console.log(
        'Page',
        mode,
        JSON.stringify({
          ...(await evidence()),
          success: result?.success,
          dispatchState: result?.dispatchState,
          failureReason: result?.failureReason,
          events: result?.receipt?.inputEventsSent,
        })
      );
      await assertNeutralized();
      expect(result).toMatchObject({
        success: false,
        failureReason: 'replaced',
        dispatchState: 'dispatched',
        retrySafe: false,
        attempts: 1,
      });
      expect(result?.receipt?.inputEventsSent).toEqual([
        'mouseMoved',
        'mousePressed',
        'mouseCanceled',
      ]);
    });

    test(`owner refuses ${mode} between press and release`, async () => {
      await open(mode);
      const service = createOwnerActionService({
        policy: {
          id: 'release-fixture',
          version: '1',
          mode: 'enforce',
          allowedActions: ['click'],
          evaluate: async () => ({ verdict: 'allow', reason: 'fixture' }),
        },
      });
      const native: string[] = [];
      const context: OwnerActionContext = {
        grant: { ownerEpoch: 'release', grantId: crypto.randomUUID(), sequence: 1 },
        send(method, params, sessionId) {
          if (method === 'Input.dispatchMouseEvent') native.push(String(params?.['type']));
          return page.cdpClient.send(method, params, sessionId ?? null);
        },
      };
      const call = (method: string, params: unknown) =>
        service.dispatch(`owner.action.${method}`, params, context);
      try {
        const p = (await call('prepare', {
          pageTargetId: page.targetId,
          action: { kind: 'click', selector: `${row} #save` },
        })) as PreparedAction;
        const approval = (await call('authorize', { preparedId: p.preparedId })) as OwnerApproval;
        expect(approval.verdict).toBe('allow');
        const result = (await call('dispatch', {
          approvalId: approval.approvalId,
        })) as OwnerActionReceipt;
        console.log('owner', mode, JSON.stringify({ ...(await evidence()), native, result }));
        await assertNeutralized();
        expect(result).toMatchObject({
          reason: 'stale_evidence',
          dispatchState: 'dispatched',
          retrySafe: false,
        });
        expect(native).toEqual(['mouseMoved', 'mousePressed', 'mouseMoved']);
        expect(result.inputEventsSent).toHaveLength(3);
      } finally {
        await service.revoke(context.grant.grantId, context.send);
      }
    });
  }
});
