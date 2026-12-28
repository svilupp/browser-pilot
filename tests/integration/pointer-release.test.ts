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
import { getBrowserWebSocketUrl, type Page, type Step } from '../../src/index.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';

const row = '[data-order-id="42"]';
const fixture = `
  <section id="row" data-order-id="42" style="width:180px">
    <button id="save" style="width:140px;height:48px">Save</button>
    <p id="status">Idle</p>
  </section>
  <section data-order-id="43">
    <button id="other-save" onpointerup="log.push('43');fetch('/orders/43/save',{method:'POST'})">Save other order</button>
  </section>
  <button id="next" onclick="log.push('next')">Next</button>
  <button id="cover" hidden style="position:absolute;left:8px;top:8px;width:140px;height:48px"
    onclick="log.push('cover');fetch('/orders/43/save',{method:'POST'})">Cover</button>
  <script>
    const replace = location.search === '?replace';
    const transferCapture = location.search === '?transfer-capture';
    const row = document.querySelector('#row');
    const save = document.querySelector('#save');
    window.ends = [];
    window.downs = [];
    document.addEventListener('pointerdown', event => downs.push(event.target.id), true);
    let capture, pointerId;
    window.isHeld = () => Boolean(capture?.hasPointerCapture(pointerId) || row.matches(':active'));
    save.addEventListener('pointerdown', event => {
      pointerId = event.pointerId;
      capture = transferCapture ? document.querySelector('#other-save') : (replace ? row : save);
      capture.setPointerCapture(pointerId);
    });
    save.addEventListener('mousedown', () => {
      if (transferCapture || location.search === '?exact-capture') return;
      if (location.search === '?cover') {
        document.querySelector('#cover').hidden = false;
      } else if (replace) {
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
  }, 180000);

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

  function save(): Step {
    return {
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
    };
  }

  for (const mode of ['rekey', 'replace', 'cover', 'transfer-capture']) {
    test(`Page refuses ${mode} between press and release`, async () => {
      await open(mode);
      const {
        steps: [result],
      } = await page.batch([save()]);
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
        failureReason: ['cover', 'transfer-capture'].includes(mode) ? 'covered' : 'replaced',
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
          reason: mode === 'transfer-capture' ? 'covered' : 'stale_evidence',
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
  test('allows a capture on the exact pressed control', async () => {
    await open('exact-capture');
    const {
      steps: [result],
    } = await page.batch([{ ...save(), observeTimeoutMs: 600 }]);
    expect(result).toMatchObject({
      success: true,
      dispatchState: 'dispatched',
      retrySafe: false,
      attempts: 1,
    });
    expect(await page.evaluate<string[]>('window.log')).toEqual(['42']);
    expect([...site.posts]).toEqual([['42', 1]]);
    expect(await page.evaluate<boolean>('window.isHeld()')).toBe(false);
  });

  test('CLI JSON reports the refused press and stays nonretryable', async () => {
    await open('rekey');
    const cliHome = await mkdtemp(join(tmpdir(), 'bp-release-cli-'));
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, 'run', 'dev:bp', ...args], {
        env: {
          PATH: process.env['PATH'],
          HOME: cliHome,
          XDG_CONFIG_HOME: cliHome,
          BROWSER_PILOT_NO_DAEMON: '1',
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 8000,
      });
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { status, stdout, stderr };
    };
    try {
      const connection = await cli(
        'connect',
        '--name',
        'release',
        '--browser-url',
        await getBrowserWebSocketUrl(`127.0.0.1:${harness!.chrome.port}`),
        '--target-url',
        site.base,
        '--no-daemon',
        '--json'
      );
      expect(connection.status, connection.stdout + connection.stderr).toBe(0);

      const run = await cli('exec', '-s', 'release', '--json', JSON.stringify([save()]));
      const result = await new Response(run.stdout).json();
      expect(result.steps[0]).toMatchObject({
        success: false,
        failureReason: 'replaced',
        dispatchState: 'dispatched',
        retrySafe: false,
        attempts: 1,
        receipt: { inputEventsSent: ['mouseMoved', 'mousePressed', 'mouseCanceled'] },
      });
      await assertNeutralized();
      console.log(
        'CLI JSON',
        JSON.stringify({
          failureReason: result.steps[0].failureReason,
          dispatchState: result.steps[0].dispatchState,
          retrySafe: result.steps[0].retrySafe,
        })
      );
    } finally {
      await rm(cliHome, { recursive: true, force: true });
    }
  }, 15000);
});
