import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnerActionService } from '../../src/core/owner-actions/executor.ts';
import type {
  OwnerActionContext,
  OwnerActionReceipt,
  OwnerApproval,
  PreparedAction,
} from '../../src/core/owner-actions/types.ts';
import {
  type Condition,
  getBrowserWebSocketUrl,
  type Page,
  type Step,
  type StepResult,
} from '../../src/index.ts';
import {
  createCrossOriginHarness,
  destroyCrossOriginHarness,
} from '../utils/cross-origin-harness.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';

const order42 = '[data-order-id="42"]';
const order17 = '[data-order-id="17"]';
const pointStyle = 'position:absolute;left:175px;top:120px;width:140px;height:60px';
const write = (receiver: string, state = '#result') =>
  `log.push('${receiver}');fetch('/save/${receiver}',{method:'POST'});document.querySelector('${state}').textContent='Saved'`;
const coverPage = `
  <button id="go" style="${pointStyle}" onmousemove="document.querySelector('#cover').hidden=false"
    onclick="${write('go')}">Go</button>
  <button id="cover" hidden style="${pointStyle}" onclick="${write('cover')}">Cover</button>
  <p id="result">Idle</p>`;
const frames = new Map([
  ['/move', coverPage],
  [
    '/covered-frame',
    `<iframe id="frame" style="border:0;${pointStyle}" src="/child"></iframe>
    <button id="cover" style="${pointStyle}" onclick="log.push('cover');fetch('/save/cover',{method:'POST'})">Cover</button>`,
  ],
  ['/child', `<button id="go" onclick="${write('inner')}">Go</button><p id="result">Idle</p>`],
  [
    '/scaled',
    `<header style="position:sticky;top:0;height:45px;background:white;z-index:2">Header</header>
    <div style="height:770px"></div>
    <iframe id="outer" style="border:4px solid;transform:scale(.8);transform-origin:0 0" src="/scaled-mid"></iframe>
    <div style="height:700px"></div>`,
  ],
  [
    '/scaled-mid',
    `<iframe id="inner" style="border:3px solid;transform:scale(.7);transform-origin:0 0" src="/scaled-inner"></iframe>`,
  ],
  [
    '/scaled-inner',
    `<input id="check" style="pointer-events:none" type="checkbox"
    onchange="log.push('check:'+event.isTrusted)">
    <label for="check" style="display:inline-block;padding:20px"><span>Confirm order</span></label>`,
  ],
  [
    '/focus',
    `
    <div data-order-id="42" id="row42"><input class="note"
      onfocus="this.parentElement.dataset.orderId='18';document.querySelector('#other').focus()"
      oninput="log.push('note42')">
      <button class="save" onfocus="this.replaceWith(document.querySelector('#substitute').cloneNode(true))"
        onclick="${write('original')}">Save</button></div>
    <input id="other" oninput="log.push('wrong note')">
    <button id="substitute" class="save" onclick="${write('substitute')}">Save</button>
    <p id="result">Idle</p>`,
  ],
  [
    '/label',
    `<input id="check" style="pointer-events:none" type="checkbox" onchange="log.push('check')">
    <label id="label" for="check" style="${pointStyle}" onmousemove="document.querySelector('#link').hidden=false">
      <a id="link" href="#wrong" hidden style="position:absolute;inset:0;z-index:1" onclick="log.push('link');event.preventDefault()">Wrong</a>
    </label>`,
  ],
  [
    '/widget',
    `<div ${order42.slice(1, -1)}><button class="trigger" onclick="document.querySelector('#options').hidden=false;log.push('trigger')">Open</button>
    <div id="options" hidden><button class="choice" onclick="log.push('option42')">Ready</button>
    <button class="choice" onclick="log.push('wrong option')">Other</button></div></div>
    <div ${order17.slice(1, -1)}><button class="trigger" onclick="log.push('wrong trigger')">Open</button>
    <button class="choice" onclick="log.push('option17')">Ready</button></div>`,
  ],
]);

function positive(selector: string): Condition {
  return { kind: 'textChanges', selector, from: 'Idle', to: 'Saved', mode: 'exact' };
}

function responseResult(result: StepResult | undefined) {
  return {
    success: result?.success,
    reason: result?.failureReason,
    state: result?.dispatchState,
    events: result?.receipt?.inputEventsSent,
    attempts: result?.attempts,
  };
}

describe('target and receiver verification in Chrome', () => {
  let site: ReturnType<typeof reliabilityFixtures>;
  let harness: TestHarness | undefined;
  let page: Page;
  let directory: string;

  beforeAll(async () => {
    site = reliabilityFixtures(frames);
    site.response.delay = 0;
    directory = await mkdtemp(join(tmpdir(), 'bp1215-targeting-'));
    const profile = join(directory, 'profile');
    await mkdir(profile);
    harness = await createTestHarness({ userDataDir: profile });
    page = await harness.browser.page();
    console.log('Targeting browser', await page.evaluate('navigator.userAgent'));
  }, 15000);

  afterAll(async () => {
    try {
      if (harness) await destroyHarness(harness);
    } finally {
      site?.server.stop(true);
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  });

  async function open(path: string) {
    site.posts.clear();
    site.orders.clear();
    await page.goto(site.base + path);
    await page.evaluate(`window.presses = [];
      function observePresses(doc) {
        doc.addEventListener('pointerdown', event => {
          window.presses.push({ id: event.target.id, trusted: event.isTrusted });
        }, true);
        for (const iframe of doc.querySelectorAll('iframe')) {
          if (iframe.contentDocument) observePresses(iframe.contentDocument);
        }
      }
      observePresses(document);`);
  }

  /** A click can return before its request arrives, so let every request the page sent finish. */
  async function expectPosts(...expected: Array<[string, number]>) {
    await page.evaluate('Promise.allSettled(window.sent)');
    expect([...site.posts]).toEqual(expected);
  }

  async function log() {
    return await page.evaluate<string[]>('window.log');
  }

  function save(selector: Step['selector'], strictTarget?: Step['strictTarget']): Step {
    return {
      action: 'click',
      selector,
      strictTarget,
      dangerous: true,
      timeout: 1800,
      // The baseline executor uses this delay for its post-dispatch observation sample.
      retry: 1,
      retryDelay: 125,
      expectAll: [positive(`${order42} .state`)],
    };
  }

  test('two orders refuse an ambiguous write and scoped fallback saves one intended order', async () => {
    await open('/orders');
    const resetOrder = () =>
      page.evaluate(`document.body.prepend(document.querySelector('${order42}'))`);
    for (let iteration = 0; iteration < 2; iteration++) {
      const result = await page.batch([save('.save')]);
      expect(responseResult(result.steps[0])).toEqual({
        success: false,
        reason: 'ambiguous_target',
        state: 'not_dispatched',
        events: [],
        attempts: 1,
      });
      expect(result.steps[0]?.hints?.length).toBeGreaterThan(0);
      expect(await log()).toEqual([]);
      expect([...site.posts]).toEqual([]);
      await resetOrder();
    }

    const result = await page.batch([
      save(['.missing', '.save', 'role:button:Save'], { within: order42 }),
    ]);
    expect(responseResult(result.steps[0])).toEqual({
      success: true,
      reason: undefined,
      state: 'dispatched',
      events: ['mouseMoved', 'mousePressed', 'mouseReleased'],
      attempts: 1,
    });
    expect(result.steps[0]?.retrySafe).toBe(false);
    expect(result.steps[0]?.selectorUsed).toBe('.save');
    expect(await log()).toEqual(['42']);
    expect([...site.posts]).toEqual([['42', 1]]);
    console.log(
      'two orders',
      JSON.stringify({
        handlers: await log(),
        posts: [...site.posts],
        result: responseResult(result.steps[0]),
      })
    );
  });

  test('duplicates across shadow roots, competing alternatives and positional-only locators refuse', async () => {
    await open('/orders');
    const conflicting = await page.batch([save([`${order42} .save`, `${order17} .save`])]);
    expect(conflicting.steps[0]?.failureReason).toBe('ambiguous_target');
    const indexed = await page.batch([save('role:button:Save[2]')]);
    expect(indexed.steps[0]?.failureReason).toBe('ambiguous_target');
    const multipleScopes = await page.batch([save('.save', { within: '[data-order-id]' })]);
    expect(multipleScopes.steps[0]?.failureReason).toBe('ambiguous_target');
    expect(await log()).toEqual([]);
    expect([...site.posts]).toEqual([]);
    await page.evaluate(`document.body.innerHTML = '';
      for (let i=0;i<2;i++) {
        const host = document.createElement('div');
        host.id = 'host'+i;
        host.attachShadow({mode:'open'}).innerHTML = \x60<button class="save" onclick="log.push('shadow'+this.getRootNode().host.id)">Save</button>\x60;
        document.body.append(host);
      }`);
    expect((await page.elementState('role:button:Save')).count).toBe(2);
    expect((await page.elementState('text:=Save')).count).toBe(2);
    await expect(page.click('.save')).rejects.toThrow('more than one eligible element');
    await expect(page.click('role:button:Save', { strictTarget: true })).rejects.toThrow(
      'more than one eligible element'
    );
    expect(await log()).toEqual([]);
    await page.click(['#missing', 'role:button:Save[2]']);
    expect(await log()).toEqual(['shadowhost1']);
  });

  test('a legacy imported ref cannot authorize a strict action', async () => {
    await open('/orders');
    const snapshot = await page.snapshot();
    const ref = snapshot.interactiveElements.find((element) => element.name === 'Save')?.ref;
    expect(ref).toBeDefined();
    page.importRefMap(page.exportRefMap(), page.exportRefSemantics());
    const result = await page.batch([save(`ref:${ref}`, { within: order42 })]);
    expect(responseResult(result.steps[0])).toEqual({
      success: false,
      reason: 'replaced',
      state: 'not_dispatched',
      events: [],
      attempts: 1,
    });
    expect(await log()).toEqual([]);
    expect([...site.posts]).toEqual([]);
  });

  test('an outer iframe cover and a cover revealed on mouse move receive zero input', async () => {
    for (const path of ['/covered-frame', '/move']) {
      await open(path);
      if (path === '/covered-frame') await page.switchToFrame('#frame');
      const result = await page.batch([
        {
          action: 'click',
          selector: '#go',
          dangerous: true,
          timeout: 1500,
          expectAll: [positive('#result')],
        },
      ]);
      if (path === '/covered-frame') await page.switchToMain();
      expect(responseResult(result.steps[0])).toEqual({
        success: false,
        reason: 'covered',
        state: 'not_dispatched',
        events: path === '/move' ? ['mouseMoved'] : [],
        attempts: 1,
      });
      expect(result.steps[0]?.coveringElement?.id).toBe('cover');
      expect(await page.evaluate<{ id: string; trusted: boolean }[]>('window.presses')).toEqual([]);
      expect(await log()).toEqual([]);
      expect([...site.posts]).toEqual([]);
      console.log(
        path,
        JSON.stringify({
          handlers: await log(),
          posts: [...site.posts],
          result: responseResult(result.steps[0]),
        })
      );
    }
  });

  test('scaled nested frame, scrolled root and label deliver one trusted change', async () => {
    await open('/scaled');
    await page.evaluate('scrollTo(0,700)');
    expect(await page.evaluate<number>('scrollY')).toBe(700);
    await page.switchToFrame('#outer');
    await page.switchToFrame('#inner');
    try {
      expect(await page.check('#check', { strictTarget: true, timeout: 1500 })).toBe(true);
      expect(await log()).toEqual(['check:true']);
      expect(page.getLastActionReceipt()?.inputEventsSent).toEqual([
        'mouseMoved',
        'mousePressed',
        'mouseReleased',
      ]);
      console.log(
        'scaled frame',
        JSON.stringify({ handlers: await log(), point: page.getLastActionCoordinates() })
      );
    } finally {
      await page.switchToMain();
    }
  });

  test('revalidates scope and focus before fill and retains the original submit button', async () => {
    await open('/focus');
    const fill = await page.batch([
      {
        action: 'fill',
        selector: '.note',
        value: 'intended',
        strictTarget: { within: order42 },
        timeout: 1500,
        retry: 1,
      },
    ]);
    expect(responseResult(fill.steps[0])).toMatchObject({
      success: false,
      reason: 'replaced',
      state: 'not_dispatched',
      attempts: 1,
    });
    expect(fill.steps[0]?.receipt?.inputEventsSent).not.toContain('insertText');
    expect(await page.evaluate<string>('document.querySelector("#row42").dataset.orderId')).toBe(
      '18'
    );
    expect(await page.evaluate<string>('document.querySelector("#other").value')).toBe('');
    expect(await log()).toEqual([]);

    await open('/focus');
    const submit = await page.batch([
      {
        action: 'submit',
        selector: '.save',
        strictTarget: { within: order42 },
        waitForNavigation: false,
        dangerous: true,
        expectAll: [positive('#result')],
        timeout: 1500,
      },
    ]);
    expect(responseResult(submit.steps[0])).toMatchObject({
      success: false,
      reason: 'replaced',
      state: 'not_dispatched',
      attempts: 1,
    });
    expect(submit.steps[0]?.receipt?.inputEventsSent).not.toContain('mousePressed');
    expect(await page.evaluate<{ id: string; trusted: boolean }[]>('window.presses')).toEqual([]);
    expect(await log()).toEqual([]);
    expect([...site.posts]).toEqual([]);
  });

  test('scoped fill, native select and submit keep the proven control', async () => {
    await open('/focus');
    await page.evaluate(`document.querySelector('.note').removeAttribute('onfocus');
      document.querySelector('#row42 .save').removeAttribute('onfocus');
      document.querySelector('#row42').insertAdjacentHTML('beforeend', '<select id="native"><option value="no">No</option><option value="yes">Yes</option></select>');
      document.querySelector('#native').onchange = () => log.push('native');`);
    const strictTarget = { within: order42 };
    expect(await page.fill('.note', 'intended', { strictTarget, timeout: 1500 })).toBe(true);
    expect(await page.select('#native', 'yes', { strictTarget, timeout: 1500 })).toBe(true);
    expect(
      await page.submit('.save', { strictTarget, timeout: 1500, waitForNavigation: false })
    ).toBe(true);
    expect(await log()).toEqual(['note42', 'native', 'original']);
    await expectPosts(['?original', 1]);
    expect(await page.evaluate<{ id: string; trusted: boolean }[]>('window.presses')).toEqual([
      { id: '', trusted: true },
    ]);
  });

  test('a link revealed inside an associated label is refused after mouse move', async () => {
    await open('/label');
    const result = await page.batch([
      {
        action: 'check',
        selector: '#check',
        strictTarget: true,
        timeout: 1500,
      },
    ]);
    expect(responseResult(result.steps[0])).toEqual({
      success: false,
      reason: 'covered',
      state: 'not_dispatched',
      events: ['mouseMoved'],
      attempts: 1,
    });
    expect(result.steps[0]?.coveringElement?.id).toBe('link');
    expect(await log()).toEqual([]);
  });

  test('strict clicks on a label preserve its original associated control', async () => {
    await open('/label');
    await page.evaluate(`document.querySelector('#label').removeAttribute('onmousemove')`);
    expect(await page.click('#label', { strictTarget: true })).toBe(true);
    expect(await log()).toEqual(['check']);

    await open('/label');
    await page.evaluate(`document.querySelector('#label').setAttribute('onmousemove', 'this.htmlFor="different"');
      document.body.insertAdjacentHTML('beforeend', '<input id="different" type="checkbox">');
      document.querySelector('#different').onchange = () => log.push('wrong');`);
    await expect(page.click('#label', { strictTarget: true })).rejects.toThrow('pointer receiver');
    expect(await log()).toEqual([]);
    expect(await page.evaluate<Array<{ id: string; trusted: boolean }>>('window.presses')).toEqual(
      []
    );
  });

  test('custom select stays within the record and conflicting options stop after the trigger', async () => {
    await open('/widget');
    const config = { trigger: '.trigger', option: '.choice', value: 'Ready' };
    expect(await page.select(config, { strictTarget: { within: order42 }, timeout: 1500 })).toBe(
      true
    );
    expect(await log()).toEqual(['trigger', 'option42']);

    await open('/widget');
    await page.evaluate(
      `document.querySelector('#options').append(document.querySelector('.choice').cloneNode(true))`
    );
    await expect(
      page.select(config, { strictTarget: { within: order42 }, timeout: 1500 })
    ).rejects.toThrow('more than one eligible element');
    expect(await log()).toEqual(['trigger']);
    expect(page.getLastActionReceipt()?.inputEventsSent).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
  });

  test('default snapshot exposes only the verified nested modal', async () => {
    await open('/orders');
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<dialog id="outer-modal" aria-label="Outer"><button>Outer action</button><dialog id="inner-modal" aria-label="Inner"><button>Inner action</button></dialog></dialog>');
      document.querySelector('#outer-modal').showModal(); document.querySelector('#inner-modal').showModal()`);
    const snapshot = await page.snapshot();
    expect(snapshot.interactiveElements.map((item) => item.name)).toEqual(['Inner action']);
    expect(snapshot.text).toContain('Inner action');
    expect(snapshot.text).not.toContain('Outer action');
    expect(snapshot.text).not.toContain('Save');
  });

  test('a hidden tab receives one verified native click without activation', async () => {
    await open('/orders');
    const background = await harness!.browser.newPage('about:blank', { background: true });
    try {
      await background.goto(`${site.base}/orders`);
      const evidence = () =>
        background.evaluate<{ state: string; trusted: boolean[]; log: string[] }>(
          '({state:document.visibilityState, trusted:window.trusted, log:window.log})'
        );
      await background.evaluate(`window.trusted = [];
      document.addEventListener('click', event => window.trusted.push(event.isTrusted)); true`);
      expect((await evidence()).state).toBe('hidden');
      const result = await background.batch([
        { ...save('.save', { within: order42 }), timeout: 10000 },
      ]);
      expect(responseResult(result.steps[0])).toMatchObject({
        success: true,
        state: 'dispatched',
        events: ['mouseMoved', 'mousePressed', 'mouseReleased'],
      });
      expect(await evidence()).toEqual({ state: 'hidden', trusted: [true], log: ['42'] });
      expect([...site.posts]).toEqual([['42', 1]]);

      await background.goto(`${site.base}/move`);
      const covered = await background.batch([{ ...save('#go'), timeout: 10000 }]);
      expect(responseResult(covered.steps[0])).toMatchObject({
        success: false,
        reason: 'covered',
        state: 'not_dispatched',
        events: ['mouseMoved'],
      });
      expect(await background.evaluate<string[]>('window.log')).toEqual([]);
      expect(await background.evaluate<string>('document.visibilityState')).toBe('hidden');
      expect([...site.posts]).toEqual([['42', 1]]);
    } finally {
      await background.close();
      await harness!.browser.cdpClient.send(
        'Target.closeTarget',
        { targetId: background.targetId },
        null
      );
    }
  }, 25000);

  test('strict clicks in a real out-of-process frame refuse before any input', async () => {
    const profile = join(directory, 'cross-profile');
    await mkdir(profile);
    const cross = await createCrossOriginHarness({
      extraChromeFlags: [`--user-data-dir=${profile}`],
    });
    try {
      const framePage = await cross.browser.page();
      await framePage.goto(cross.parentUrl);
      expect(await framePage.switchToFrame('#xframe')).toBe(true);
      await framePage.evaluate(`window.clicks = 0;
        document.querySelector('[data-testid="xo-submit"]').onclick = event => {
          event.preventDefault();
          window.clicks++;
          document.querySelector('#xo-message').textContent = 'Saved';
        };
        document.querySelector('#xo-message').textContent = 'Idle';`);
      const result = await framePage.batch([
        {
          action: 'click',
          selector: '[data-testid="xo-submit"]',
          dangerous: true,
          timeout: 1500,
          expectAll: [positive('#xo-message')],
        },
      ]);
      expect(responseResult(result.steps[0])).toMatchObject({
        success: false,
        state: 'not_dispatched',
        events: [],
      });
      expect(result.steps[0]?.error).toContain('out-of-process frame');
      expect(await framePage.evaluate<number>('window.clicks')).toBe(0);
    } finally {
      await destroyCrossOriginHarness(cross);
    }
  }, 15000);

  test('approved owner receives a native click once and records movement on post-move refusal', async () => {
    for (const moves of [false, true]) {
      await open('/move');
      if (!moves)
        await page.evaluate('document.querySelector("#go").removeAttribute("onmousemove")');
      const service = createOwnerActionService({
        policy: {
          id: 'targeting-fixture',
          version: '1',
          mode: 'enforce',
          allowedActions: ['click'],
          evaluate: async () => ({ verdict: 'allow', reason: 'fixture' }),
        },
      });
      const native: string[] = [];
      const context: OwnerActionContext = {
        grant: { ownerEpoch: 'targeting', grantId: crypto.randomUUID(), sequence: 1 },
        send: (method, params, sessionId) => {
          if (method === 'Input.dispatchMouseEvent') native.push(String(params?.['type']));
          return page.cdpClient.send(method, params, sessionId ?? null);
        },
      };
      const call = (method: string, params: unknown) =>
        service.dispatch(`owner.action.${method}`, params, context);
      try {
        const p = (await call('prepare', {
          pageTargetId: page.targetId,
          action: { kind: 'click', selector: '#go' },
        })) as PreparedAction;
        const a = (await call('authorize', { preparedId: p.preparedId })) as OwnerApproval;
        expect(a.verdict).toBe('allow');
        const r = (await call('dispatch', { approvalId: a.approvalId })) as OwnerActionReceipt;
        expect(r.dispatchState).toBe('dispatched');
        expect(r.retrySafe).toBe(false);
        expect(r.reason).toBe(moves ? 'covered' : undefined);
        expect(native).toEqual(
          moves ? ['mouseMoved'] : ['mouseMoved', 'mousePressed', 'mouseReleased']
        );
        expect(r.inputEventsSent).toHaveLength(native.length);
        expect(await log()).toEqual(moves ? [] : ['go']);
        expect(await page.evaluate<{ id: string; trusted: boolean }[]>('window.presses')).toEqual(
          moves ? [] : [{ id: 'go', trusted: true }]
        );
        await expectPosts(...(moves ? [] : [['?go', 1] as [string, number]]));
        console.log(
          'owner',
          JSON.stringify({
            moves,
            native,
            handlers: await log(),
            posts: [...site.posts],
            receipt: r,
          })
        );
      } finally {
        await service.revoke(context.grant.grantId, context.send);
      }
    }
  });

  test('CLI JSON and saved workflow preflight run through bp exec and bp run', async () => {
    await open('/orders');
    const file = join(directory, 'workflow.json');
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, 'run', 'dev:bp', ...args], {
        env: {
          PATH: process.env['PATH'],
          HOME: directory,
          XDG_CONFIG_HOME: directory,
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
    const connection = await cli(
      'connect',
      '--name',
      'targeting',
      '--browser-url',
      await getBrowserWebSocketUrl(`localhost:${harness!.chrome.port}`),
      '--target-url',
      `${site.base}/orders`,
      '--no-daemon',
      '--json'
    );
    expect(connection.status, connection.stdout + connection.stderr).toBe(0);

    await writeFile(file, JSON.stringify([save('.save')]));
    const refused = await cli('exec', '-s', 'targeting', '--json', '-f', file);
    const output = await new Response(refused.stdout).json();
    expect(output.steps[0]).toMatchObject({
      targetId: page.targetId,
      success: false,
      failureReason: 'ambiguous_target',
      dispatchState: 'not_dispatched',
      retryDecisionReason: 'retry_unsafe',
      attempts: 1,
    });
    expect(await log()).toEqual([]);
    expect([...site.posts]).toEqual([]);

    await writeFile(
      file,
      JSON.stringify([
        { action: 'click', selector: 'role:button:Save[2]' },
        save('.save', { within: order42 }),
      ])
    );
    const preflight = await cli('run', '-s', 'targeting', '--json', file);
    expect(preflight.status).not.toBe(0);
    expect(preflight.stdout + preflight.stderr).toContain(
      'requires durable non-positional locators'
    );
    expect(await log()).toEqual([]);
    expect([...site.posts]).toEqual([]);

    await writeFile(
      file,
      JSON.stringify([{ action: 'click', selector: '.save' }, save('.save', { within: order42 })])
    );
    const invalidPrep = await cli(
      'run',
      '-s',
      'targeting',
      '--json',
      file,
      '--on-fail',
      'continue'
    );
    const workflow = await new Response(invalidPrep.stdout).json();
    expect(workflow.stoppedAtIndex).toBe(0);
    expect(workflow.steps).toHaveLength(1);
    expect(workflow.steps[0].failureReason).toBe('ambiguous_target');
    expect(await log()).toEqual([]);
    expect([...site.posts]).toEqual([]);

    await writeFile(file, JSON.stringify([save(['.missing', '.save'], { within: order42 })]));
    const accepted = await cli('exec', '-s', 'targeting', '--json', '-f', file);
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    const success = await new Response(accepted.stdout).json();
    expect(success.steps[0]).toMatchObject({
      success: true,
      dispatchState: 'dispatched',
      attempts: 1,
      retrySafe: false,
    });
    expect(await log()).toEqual(['42']);
    expect([...site.posts]).toEqual([['42', 1]]);
    console.log(
      'cli',
      JSON.stringify({
        refused: output.steps[0].failureReason,
        stoppedAtIndex: workflow.stoppedAtIndex,
        handlers: await log(),
        posts: [...site.posts],
        result: success.steps[0].dispatchState,
      })
    );
  }, 15000);
});
