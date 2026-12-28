import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTransport } from '../../src/cdp/transport.ts';
import {
  connect,
  getBrowserWebSocketUrl,
  type Page,
  type Step,
  submitAndVerify,
} from '../../src/index.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';
import { waitUntil } from '../utils/retry.ts';
import { blockRenderer, deadlineError } from '../utils/review-deadline.ts';

let harness: TestHarness;
let site: ReturnType<typeof reliabilityFixtures>;
let page: Page;
const pages = new Map<string, string>();

beforeAll(async () => {
  const profile = await mkdtemp(join(tmpdir(), 'bp-reliability-'));
  try {
    harness = await createTestHarness({ userDataDir: profile, cleanupPaths: [profile] });
  } catch (error) {
    await rm(profile, { recursive: true, force: true });
    throw error;
  }
  pages.set(
    '/late',
    `
      <button hidden id="late" onclick="log.push('late')">Late</button>
      <button id="arm" onclick="setTimeout(()=>document.querySelector('#late').hidden=false,650)">Arm</button>
    `
  );
  site = reliabilityFixtures(pages);
  page = await harness.browser.page();
}, 180000);

afterAll(async () => {
  site?.server.stop(true);
  if (harness) await destroyHarness(harness);
});

const until = (read: () => boolean) => waitUntil(read, { interval: 12 });

test('W1 explicit waits and required clicks reach delayed controls, with optional fast-fail', async () => {
  const selectors = ['#missing', '#late'];
  for (const mode of ['wait', 'required', 'optional']) {
    await page.goto(`${site.base}/late`);
    // Required calls must keep polling on a page that looks static, 500 ms after its load.
    await waitUntil(() =>
      page.evaluate<boolean>(
        'performance.now() - performance.getEntriesByType("navigation")[0].loadEventEnd >= 500'
      )
    );
    if (mode === 'optional') {
      const start = performance.now();
      expect(await page.click(selectors, { timeout: 20000, optional: true })).toBe(false);
      expect(performance.now() - start).toBeLessThan(10000);
    } else {
      await page.click('#arm');
      if (mode === 'wait') {
        expect(await page.waitFor(selectors, { timeout: 10000, pollInterval: 30 })).toBe(true);
        expect(await page.evaluate<boolean>('document.querySelector("#late").hidden')).toBe(false);
      } else {
        expect(await page.click(selectors, { timeout: 10000 })).toBe(true);
      }
    }
    expect(await page.evaluate<string[]>('log')).toEqual(mode === 'required' ? ['late'] : []);
  }
});

test('W1 blocked renderer keeps wait and input within the deadline', async () => {
  for (const mode of ['wait', 'click']) {
    await page.goto(`${site.base}/late`);
    // The renderer stays blocked until release, so only the deadline can end either call.
    const release = blockRenderer(page, 'document.querySelector("#late").hidden = false');
    try {
      if (mode === 'wait') {
        const start = performance.now();
        expect(await page.waitFor('#late', { timeout: 120, optional: true })).toBe(false);
        expect(performance.now() - start).toBeLessThan(10000);
      } else {
        await expect(page.click('#late', { timeout: 120 })).rejects.toThrow(deadlineError);
        expect(page.getLastActionReceipt()?.dispatchState).toBe('not_dispatched');
      }
    } finally {
      await release();
    }
    expect(await page.waitFor('#late')).toBe(true);
    expect(await page.evaluate<string[]>('log')).toEqual([]);
  }
});

test('W1 cancelling resolution prevents input when the selector later appears', async () => {
  await page.goto(`${site.base}/late`);
  const step = (
    await page.batch([{ action: 'click', selector: '#late', timeout: 20000 }], {
      signal: AbortSignal.timeout(120),
    })
  ).steps[0]!;
  expect(step).toMatchObject({
    success: false,
    dispatchState: 'not_dispatched',
    retryDecisionReason: 'cancelled',
  });
  expect(step.durationMs).toBeLessThan(10000);
  await page.evaluate(
    'document.querySelector("#late").hidden = false; window.shown = performance.now()'
  );
  expect(await page.waitFor('#late')).toBe(true);
  // Give a resolver that kept polling several chances to click.
  await waitUntil(() => page.evaluate<boolean>('performance.now() - window.shown >= 500'));
  expect(await page.evaluate<string[]>('log')).toEqual([]);
});

const save = '#order-42 .save';
const status = '#order-42 .status';
const transition = {
  kind: 'textChanges',
  selector: status,
  from: 'Idle',
  to: 'Saved',
  mode: 'exact',
} as const;

async function startOrder(settings: Partial<typeof site.response> = {}, previous?: string) {
  Object.assign(
    site.response,
    { delay: 450, status: 200, reject: false, loseReply: false, hold: undefined },
    settings
  );
  site.posts.clear();
  site.orders.clear();
  if (previous) site.orders.set('42', previous);
  await page.goto(`${site.base}/orders`);
}

/** Keep save replies pending until the returned function runs. */
function holdReplies() {
  const { promise, resolve } = Promise.withResolvers<void>();
  site.response.hold = promise;
  return resolve;
}

function postResponse(code: number) {
  return {
    kind: 'networkResponse',
    method: 'POST',
    urlPattern: `${site.base}/orders/42/save`,
    status: code,
  } as const;
}

async function checkOrderCounts(count: number) {
  const handlers = await page.evaluate<string[]>('log');
  const posts = site.posts.get('42') ?? 0;
  expect(handlers).toEqual(count ? ['42'] : []);
  expect(posts).toBe(count);
  expect(site.posts.get('17') ?? 0).toBe(0);
  return { handlers, posts };
}

test('O1 dangerous writes require positive proof before either caller sends input', async () => {
  await startOrder();
  for (const failIf of [undefined, [postResponse(503)]]) {
    const batch = await page.batch(
      [
        { action: 'click', selector: save, dangerous: true, failIf },
        { action: 'click', selector: '#order-17 .save' },
      ],
      { onFail: 'continue' }
    );
    const submitted = await submitAndVerify(page, { selector: save, dangerous: true, failIf });
    expect(batch.stoppedAtIndex).toBe(0);
    expect(batch.steps[0]).toMatchObject({
      success: false,
      dispatchState: 'not_dispatched',
      attempts: 0,
      retrySafe: false,
    });
    expect(submitted).toMatchObject({
      submitted: false,
      outcomeStatus: 'failed',
      receipt: { dispatchState: 'not_dispatched' },
    });
    console.log('O1 admission', { failIfOnly: Boolean(failIf), ...(await checkOrderCounts(0)) });
  }
});

test('O1 both callers distinguish a fresh save, stale text and terminal rejections', async () => {
  const cases: {
    name: string;
    settings: Partial<typeof site.response>;
    previous?: string;
    expected: import('../../src/index.ts').OutcomeStatus;
  }[] = [
    { name: 'saved', settings: {}, expected: 'success' },
    { name: 'stale', settings: {}, previous: 'Saved', expected: 'unsafe_to_retry' },
    { name: '503', settings: { status: 503 }, expected: 'failed' },
    { name: '200 rejected', settings: { reject: true }, expected: 'failed' },
  ] as const;
  for (const caller of ['batch', 'submit']) {
    for (const { name, settings, expected, ...setup } of cases) {
      await startOrder(settings, 'previous' in setup ? setup.previous : undefined);
      if (name === '503' || name === '200 rejected') {
        await page.evaluate(`document.querySelector('#order-42 .save').addEventListener('click', () => {
          document.querySelector('#order-42 .status').textContent = 'Saved';
        })`);
      }
      const options = {
        selector: save,
        dangerous: true,
        // Rejections end observation early. A success with failIf guards uses the whole window.
        observeTimeoutMs: { saved: 2000, stale: 850 }[name] ?? 10000,
        pollInterval: 35,
        expectAll: [postResponse(200), transition],
        // The page also shows "Rejected" after a 503, so that case must rely on the response.
        failIf: [
          postResponse(503),
          ...(name === '503'
            ? []
            : [{ kind: 'textAppears', selector: status, text: 'Rejected' } as const]),
        ],
      };
      const result =
        caller === 'batch'
          ? (await page.batch([{ action: 'click', retry: 0, ...options }])).steps[0]!
          : await submitAndVerify(page, { ...options, method: 'click', waitForNavigation: false });
      expect(result.outcomeStatus).toBe(expected);
      expect(result.retrySafe).toBe(false);
      expect(result.receipt?.dispatchState).toBe('dispatched');
      expect(result.observation!.samples).toBeGreaterThan(1);
      if ('attempts' in result) expect(result.attempts).toBe(1);
      if (name === 'saved') expect(result.observation?.delta?.changes).toContain('text_changed');
      if (name === '503')
        expect(result.observation?.failures).toContainEqual(
          expect.objectContaining({ kind: 'http', method: 'POST', status: 503 })
        );
      console.log('O1', {
        caller,
        name,
        outcome: result.outcomeStatus,
        dispatch: result.receipt?.dispatchState,
        samples: result.observation?.samples,
        observedMs: result.observation?.elapsedMs,
        ...(await checkOrderCounts(1)),
      });
    }
  }
}, 30000);

for (const caller of ['batch', 'submit'] as const) {
  for (const mode of ['delayed no-op', 'immediate save'] as const) {
    test(`dispatch baseline for ${caller}: ${mode}`, async () => {
      const delayed = mode === 'delayed no-op';
      await startOrder({ delay: delayed ? 400 : 0 });
      if (delayed) {
        await page.evaluate(`(() => {
          const button = document.querySelector('#order-42 .save');
          button.hidden = true;
          button.onclick = () => log.push('no-op');
          log.push('prior');
          void fetch('/orders/42/save', {method: 'POST'}).then(r => r.json()).then(() => {
            button.nextElementSibling.textContent = 'Saved';
            setTimeout(() => { button.hidden = false; }, 100);
          });
        })()`);
      }
      const options = {
        selector: save,
        dangerous: true,
        observeTimeoutMs: delayed ? 350 : 10000,
        pollInterval: 25,
        expectAll: delayed ? [transition] : [transition, postResponse(200)],
      };
      const result =
        caller === 'batch'
          ? (await page.batch([{ action: 'click', ...options }])).steps[0]!
          : await submitAndVerify(page, { ...options, method: 'click', waitForNavigation: false });
      const handlers = await page.evaluate<string[]>('log');
      const posts = site.posts.get('42');
      console.log('dispatch baseline', {
        caller,
        mode,
        outcome: result.outcomeStatus,
        handlers,
        posts,
      });
      expect(handlers).toEqual(delayed ? ['prior', 'no-op'] : ['42']);
      expect(posts).toBe(1);
      expect(result.receipt?.dispatchState).toBe('dispatched');
      expect(result.retrySafe).toBe(false);
      expect(result.outcomeStatus).toBe(delayed ? 'unsafe_to_retry' : 'success');
    });
  }
}

test('dispatch baseline leaves the receiver check after the observation read', async () => {
  await startOrder();
  await page.evaluate(`(() => {
    const label = document.querySelector('#order-42 .status');
    Object.defineProperty(label, 'innerText', { get() {
      const rect = document.querySelector('#order-42 .save').getBoundingClientRect();
      const cover = document.createElement('div');
      cover.style.cssText = 'position:fixed;z-index:999;left:' + rect.left + 'px;top:' + rect.top +
        'px;width:' + rect.width + 'px;height:' + rect.height + 'px;background:white';
      cover.onpointerdown = () => log.push('cover');
      document.body.appendChild(cover);
      return label.textContent;
    }});
  })()`);
  const step = (
    await page.batch([
      {
        action: 'click',
        selector: save,
        dangerous: true,
        expectAll: [transition],
      },
    ])
  ).steps[0]!;
  expect(step).toMatchObject({
    success: false,
    failureReason: 'covered',
    receipt: { dispatchState: 'not_dispatched', inputEventsSent: ['mouseMoved'] },
  });
  await checkOrderCounts(0);
});

test('O2 a lost CDP release reply preserves the uncertain receipt through reconciliation', async () => {
  const wsUrl = await getBrowserWebSocketUrl(`127.0.0.1:${harness.chrome.port}`);
  for (const reconcile of [true, false]) {
    await startOrder({ loseReply: !reconcile, delay: 240 });
    let lostReplyCount = 0;
    const browser = await connect({
      provider: 'generic',
      wsUrl,
      transportFactory: async (url, options) => {
        const transport = await createTransport(url, options);
        let lostId: number | undefined;
        return {
          ...transport,
          send(message, budget) {
            const sent = JSON.parse(message);
            if (
              sent.method === 'Input.dispatchMouseEvent' &&
              sent.params?.type === 'mouseReleased'
            ) {
              lostId = sent.id;
            }
            transport.send(message, budget);
          },
          onMessage(handler) {
            return transport.onMessage((message) => {
              if (lostId !== undefined && JSON.parse(message).id === lostId) {
                lostReplyCount++;
                return;
              }
              handler(message);
            });
          },
        };
      },
    });
    const candidate = await browser.page(undefined, { targetId: page.targetId });
    try {
      const batch = await candidate.batch([
        {
          action: 'click',
          selector: save,
          dangerous: true,
          retry: 3,
          // The dropped reply always uses up this budget, which must also cover the press.
          timeout: 2000,
          observeTimeoutMs: reconcile ? 10000 : 450,
          expectAll: [transition],
        },
      ]);
      const step = batch.steps[0]!;
      expect(step).toMatchObject({
        outcomeStatus: reconcile ? 'success' : 'unsafe_to_retry',
        dispatchState: 'uncertain',
        attempts: 1,
        retrySafe: false,
      });
      expect(lostReplyCount).toBe(1);
      const counts = await checkOrderCounts(1);
      console.log('O2 dropped acknowledgement', {
        reconcile,
        droppedReplies: lostReplyCount,
        receipt: step.dispatchState,
        outcome: step.outcomeStatus,
        ...counts,
      });
    } finally {
      await browser.close();
    }
    const reattached = await connect({ provider: 'generic', wsUrl });
    try {
      const reader = await reattached.page(undefined, { targetId: page.targetId });
      await reader.goto(`${site.base}/orders`);
      expect(await reader.text(status)).toBe('Saved');
      expect(site.posts.get('42')).toBe(1);
    } finally {
      await reattached.close();
    }
  }
});

test('O2 lost server reply can be reconciled by a fresh read of the same record', async () => {
  await startOrder({ loseReply: true, delay: 220 });
  const running = page.batch([
    {
      action: 'click',
      selector: save,
      dangerous: true,
      retry: 3,
      observeTimeoutMs: 10000,
      expectAll: [transition],
    },
  ]);
  await until(() => site.orders.get('42') === 'Saved');
  const handlerLog = await page.evaluate<string[]>('log');
  await page.goto(`${site.base}/orders`);
  const step = (await running).steps[0]!;
  expect(step).toMatchObject({
    success: true,
    outcomeStatus: 'success',
    attempts: 1,
    retrySafe: false,
  });
  expect(await page.text(status)).toBe('Saved');
  expect(handlerLog).toEqual(['42']);
  expect(site.posts.get('42')).toBe(1);
  console.log('O2 reconciled', {
    outcome: step.outcomeStatus,
    handlers: handlerLog,
    posts: site.posts.get('42'),
  });
});

test('O2 lost reply and cancellation retain the receipt and stop dependent inputs', async () => {
  for (const cancelled of [false, true]) {
    await startOrder({ loseReply: true, delay: 350 });
    const release = cancelled ? holdReplies() : undefined;
    const controller = new AbortController();
    const running = page.batch(
      [
        {
          action: 'click',
          selector: save,
          dangerous: true,
          retry: 4,
          observeTimeoutMs: cancelled ? 20000 : 2000,
          expectAll: [postResponse(200), transition],
        },
        { action: 'click', selector: '#order-17 .save' },
      ],
      { onFail: 'continue', signal: controller.signal }
    );
    await until(() => site.posts.get('42') === 1);
    if (cancelled) controller.abort();
    const start = performance.now();
    const batch = await running;
    const elapsed = performance.now() - start;
    expect(batch.stoppedAtIndex).toBe(0);
    expect(batch.steps[0]).toMatchObject({
      outcomeStatus: 'unsafe_to_retry',
      attempts: 1,
      retrySafe: false,
    });
    expect(batch.steps[0]?.dispatchState).toMatch(/^(dispatched|uncertain)$/);
    if (cancelled) {
      expect(elapsed).toBeLessThan(10000);
      expect(batch.steps[0]?.observation?.incomplete).toBe(true);
    } else {
      expect(batch.steps[0]?.observation?.failures).toContainEqual(
        expect.objectContaining({ kind: 'network', method: 'POST' })
      );
    }
    release?.();
    await until(() => site.orders.get('42') === 'Saved');
    await checkOrderCounts(1);
  }
});

test('a host deadline clips verification and zero takes a single sample', async () => {
  await startOrder();
  let release = holdReplies();
  const action: Step = {
    action: 'click',
    selector: save,
    dangerous: true,
    retry: 3,
    expectAll: [transition],
  };
  let step = (await page.batch([{ ...action, observeTimeoutMs: 0, pollInterval: 0 }])).steps[0]!;
  expect(step).toMatchObject({
    outcomeStatus: 'unsafe_to_retry',
    attempts: 1,
    observation: { samples: 1 },
  });
  release();
  await until(() => site.orders.get('42') === 'Saved');
  await checkOrderCounts(1);
  await startOrder();
  release = holdReplies();
  step = (
    await page.batch([{ ...action, observeTimeoutMs: 20000 }], { deadline: Date.now() + 1500 })
  ).steps[0]!;
  expect(step).toMatchObject({ outcomeStatus: 'unsafe_to_retry', attempts: 1, retrySafe: false });
  expect(step.durationMs).toBeLessThan(10000);
  release();
  await until(() => site.orders.get('42') === 'Saved');
  await checkOrderCounts(1);
});

test('W2 idle includes an in-flight POST and clears it on success or network failure', async () => {
  for (const abortFetch of [false, true]) {
    await startOrder();
    const release = holdReplies();
    await page.evaluate(`(() => {
      const fetchRequest = window.fetch;
      window.saving = new AbortController();
      window.fetch = (url, opts) => fetchRequest(url, { ...opts, signal: saving.signal });
    })()`);
    await page.click(save);
    await until(() => site.posts.get('42') === 1);
    expect(await page.waitForNetworkIdle({ idleTime: 40, timeout: 100, optional: true })).toBe(
      false
    );
    expect(page.getNetworkIdleDiagnostics()).toMatchObject({
      pendingRequests: 1,
      networkHistoryUnavailable: true,
    });
    if (abortFetch) await page.evaluate('saving.abort()');
    else release();
    expect(await page.waitForNetworkIdle({ idleTime: 80, timeout: 10000 })).toBe(true);
    expect(page.getNetworkIdleDiagnostics()?.pendingRequests).toBe(0);
    release();
    await until(() => site.orders.has('42'));
    await checkOrderCounts(1);
  }
});

test('O3 matches literal queries and POST only, with bounded redacted diagnostics', async () => {
  const query = '?order=42&token=private-value';
  const url = `${site.base}/save${query}`;
  pages.set('/save', '<p>GET response</p>');
  const peer = await harness.browser.newPage(`${site.base}/save${query}`, { background: true });
  try {
    for (const mode of ['matching', 'wrong-record', 'overflow']) {
      const postedPath = mode === 'wrong-record' ? '/save?order=17' : `/save${query}`;
      const failureCount = mode === 'overflow' ? 275 : 9;
      pages.set(
        '/observe',
        `
        <button id="save" onclick="save()">Save</button>
        <p id="status">Idle</p>
        <script>
          let failures = 0, errors = 0;
          addEventListener('error', () => errors++);
          function save() {
            log.push('save');
            fetch('/save${query}').catch(() => {});
            fetch('${postedPath}', {method:'POST'}).then(r => r.json()).then(() =>
              document.querySelector('#status').textContent='Saved');
            for(let i=0;i<${failureCount};i++) fetch('/missing?token=private-value&i='+i).then(() => failures++);
            for(let i=0;i<7;i++) setTimeout(() => { throw new Error('private-console-value'); }, i * 5);
          }
        </script>
      `
      );
      Object.assign(site.response, { status: 200, reject: false, loseReply: false });
      const release = holdReplies();
      site.posts.clear();
      await page.goto(`${site.base}/observe${query}`);
      await page.evaluate(`void fetch('/save${query}')`);
      const start = page.batch([
        {
          action: 'click',
          selector: '#save',
          dangerous: true,
          observeTimeoutMs: mode === 'matching' ? 10000 : 2500,
          expectAll: [
            { kind: 'networkResponse', method: 'POST', status: 200, urlPattern: url },
            { ...transition, selector: '#status' },
          ],
        },
      ]);
      await peer.evaluate(`void fetch('/save${query}')`);
      await waitUntil(() => page.evaluate<boolean>(`failures === ${failureCount} && errors === 7`));
      release();
      const step = (await start).steps[0]!;
      expect(step.outcomeStatus).toBe(mode === 'matching' ? 'success' : 'unsafe_to_retry');
      const { observation } = step;
      expect(observation?.failures).toHaveLength(5);
      expect(observation?.failedRequests).toBeGreaterThanOrEqual(9);
      expect(observation?.pageErrors).toHaveLength(3);
      expect(observation?.pageErrorCount).toBe(7);
      expect(observation?.overflow).toBe(mode === 'overflow');
      expect(JSON.stringify(observation)).not.toContain('private-');
      const posts = Object.fromEntries(site.posts);
      expect(posts).toEqual({ [mode === 'wrong-record' ? '?order=17' : query]: 1 });
      expect(await page.evaluate<string[]>('log')).toEqual(['save']);
      console.log('O3', {
        mode,
        outcome: step.outcomeStatus,
        handlers: 1,
        posts: 1,
        failed: observation?.failedRequests,
        pageErrors: observation?.pageErrorCount,
        overflow: observation?.overflow,
      });
    }
  } finally {
    await peer.close();
    await peer.cdpClient.send('Target.closeTarget', { targetId: peer.targetId }, null);
  }
}, 30000);

test('W2 replaces the redirect hop by request ID and times out on an active poll', async () => {
  let redirects = 0;
  let polls = 0;
  const poll = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/redirect') {
        redirects++;
        return Response.redirect(new URL('/poll', request.url), 307);
      }
      if (path === '/poll') {
        polls++;
        await poll.promise;
        return new Response('done');
      }
      return new Response('<!doctype html><title>Polling</title>', {
        headers: { 'Content-Type': 'text/html' },
      });
    },
  });
  const redirectPage = await harness.browser.newPage(server.url.origin, { background: true });
  try {
    await redirectPage.waitForNetworkIdle({ timeout: 10000, idleTime: 60 });
    await redirectPage.evaluate('void fetch("/redirect")');
    await until(() => polls === 1);
    expect(
      await redirectPage.waitForNetworkIdle({ timeout: 180, idleTime: 60, optional: true })
    ).toBe(false);
    expect(redirectPage.getNetworkIdleDiagnostics()?.pendingRequests).toBe(1);
    poll.resolve();
    expect(await redirectPage.waitForNetworkIdle({ timeout: 10000, idleTime: 80 })).toBe(true);
    expect(redirectPage.getNetworkIdleDiagnostics()?.pendingRequests).toBe(0);
    expect(redirects).toBe(1);
    console.log('W2 redirect', { redirects, polls });
  } finally {
    await redirectPage.close();
    await redirectPage.cdpClient.send(
      'Target.closeTarget',
      { targetId: redirectPage.targetId },
      null
    );
    server.stop(true);
  }
});
