import { afterAll, beforeAll, expect, test } from 'bun:test';
import { getBrowserWebSocketUrl, type Page } from '../../src/index.ts';
import {
  type CrossOriginHarness,
  createCrossOriginHarness,
  destroyCrossOriginHarness,
} from '../utils/cross-origin-harness.ts';
import { waitUntil } from '../utils/retry.ts';
import { checkFillDeadline } from '../utils/review-deadline.ts';

let h: CrossOriginHarness;
beforeAll(async () => {
  h = await createCrossOriginHarness();
});
afterAll(async () => {
  if (h) await destroyCrossOriginHarness(h);
});

async function closeOwnedPage(page: Page): Promise<void> {
  await page.close();
  if (!page.cdpClient.isConnected) return;
  if (!(await h.browser.listTargets()).some((t) => t.targetId === page.targetId)) return;
  await page.cdpClient.send('Target.closeTarget', { targetId: page.targetId }, null);
  await waitUntil(
    async () => !(await h.browser.listTargets()).some((t) => t.targetId === page.targetId),
    { interval: 20, message: 'Owned review target failed to disappear' }
  );
}

/** newPage(url) returns before the document has loaded, so navigate explicitly. */
async function openLeaf(): Promise<Page> {
  const page = await h.browser.newPage();
  await page.goto(`${h.parentOrigin}/review-frame-leaf.html`);
  return page;
}

/** Remove the selected frame, and return once Chrome has reported it gone. */
async function detachSelectedFrame(page: Page): Promise<void> {
  const cdp = h.browser.cdpClient;
  const detached = Promise.withResolvers<string | undefined>();
  const onEvent: Parameters<typeof cdp.onAny>[0] = (method, params, sessionId) => {
    if (method === 'Page.frameDetached' && params['reason'] === 'remove')
      detached.resolve(sessionId);
  };
  cdp.onAny(onEvent);
  try {
    // Reply first: removing the frame destroys the context this runs in.
    await page.evaluate<unknown>('setTimeout(() => frameElement.remove()); true');
    // Children detach before the selected frame. Chrome sends every removal event
    // before it answers a later command on the same session.
    await cdp.send('Page.getFrameTree', undefined, await detached.promise);
  } finally {
    cdp.offAny(onEvent);
  }
}

test('review nested OOPIF and delayed frame identity and isolation', async () => {
  const p = await h.browser.newPage();
  try {
    await p.goto(`${h.parentOrigin}/review-frame-parent.html`);
    await p.switchToFrame('#cross');
    expect(await p.text('#identity')).toBe('review child');
    await p.switchToFrame('#nested');
    expect(await p.evaluate<string>('document.querySelector("#identity").textContent')).toBe(
      'review leaf'
    );
    await p.fill('#value', 'leaf written');
    await p.switchToMain();
    expect(await p.evaluate<string>('document.querySelector("#value").value')).toBe(
      'parent original'
    );
    // Selecting a frame while its first document commits can fail identity verification.
    await waitUntil(() =>
      p.evaluate<boolean>(
        '!!document.querySelector("#late")?.contentDocument?.querySelector("#identity")'
      )
    );
    // Expose the selector only after the first lookup has missed.
    await p.evaluate<unknown>(`(() => {
      const frame = document.querySelector('#late');
      frame.removeAttribute('id');
      setTimeout(() => { frame.id = 'late'; }, 300);
    })()`);
    await p.switchToFrame('#late', { timeout: 3000 });
    expect(await p.text('#identity')).toBe('review child');
  } finally {
    await closeOwnedPage(p);
  }
}, 20000);

test('review detached same-origin selected evaluate must fail closed', async () => {
  const p = await h.browser.newPage();
  try {
    // newPage attaches immediately. Wait for the child's initial load before detaching it.
    await p.goto(`${h.parentOrigin}/review-frame-parent.html`);
    await p.switchToFrame('#same');
    expect(await p.evaluate<string>('document.querySelector("#identity").textContent')).toBe(
      'review child'
    );
    await detachSelectedFrame(p);
    await expect(
      p.evaluate<unknown>('document.querySelector("#value").value = "WRONG PARENT"')
    ).rejects.toThrow();
    await p.switchToMain();
    expect(await p.evaluate<string>('document.querySelector("#value").value')).toBe(
      'parent original'
    );
  } finally {
    await closeOwnedPage(p);
  }
}, 15000);

test('review storage reload history and simultaneous target isolation', async () => {
  const a = await openLeaf();
  const b = await openLeaf();
  try {
    await Promise.all([a.fill('#value', 'target A'), b.fill('#value', 'target B')]);
    expect(await a.evaluate<string>('document.querySelector("#value").value')).toBe('target A');
    expect(await b.evaluate<string>('document.querySelector("#value").value')).toBe('target B');
    await a.evaluate<unknown>(
      'localStorage.setItem("review", "shared");sessionStorage.setItem("review", "tab-a");document.cookie="review=shared;path=/";true'
    );
    expect(
      await b.evaluate<unknown>(
        '[localStorage.getItem("review"),sessionStorage.getItem("review"),document.cookie.includes("review=shared")]'
      )
    ).toEqual(['shared', null, true]);
    await a.evaluate<unknown>('history.pushState({}, "", "?spa=1");true');
    await a.reload({ timeout: 5000 });
    expect(
      await a.evaluate<unknown>('[localStorage.getItem("review"),sessionStorage.getItem("review")]')
    ).toEqual(['shared', 'tab-a']);
    await a.goto(`${h.parentOrigin}/review-frame-child.html`);
    await a.goBack({ timeout: 5000 });
    expect(await a.text('#identity')).toBe('review leaf');
    expect(await b.evaluate<string>('document.querySelector("#value").value')).toBe('target B');
  } finally {
    await closeOwnedPage(a);
    await closeOwnedPage(b);
  }
}, 20000);

test('review detached nested document within OOPIF fails closed and recovers explicitly', async () => {
  const p = await h.browser.newPage();
  try {
    await p.goto(`${h.parentOrigin}/review-frame-parent.html`);
    await p.switchToFrame('#cross');
    await p.switchToFrame('#nested');
    await detachSelectedFrame(p);
    await expect(
      p.evaluate<unknown>('document.querySelector("#value").value = "WRONG CHILD"')
    ).rejects.toThrow();
    await expect(p.fill('#value', 'WRONG CHILD', { timeout: 500 })).rejects.toThrow();
    await p.switchToMain();
    await p.switchToFrame('#cross');
    expect(await p.evaluate<string>('document.querySelector("#value").value')).toBe(
      'child original'
    );
  } finally {
    await closeOwnedPage(p);
  }
}, 15000);

// Explicit diagnostic probes preserve Bun 1.3.10's compression failure without making the baseline red.
(process.env['BP_REVIEW_NATIVE_WS'] === '1' ? test : test.skip)(
  'review stale refs after SPA URL transition fail before changing input',
  async () => {
    const p = await openLeaf();
    try {
      const snapshot = await p.snapshot();
      const ref = snapshot.interactiveElements.find((e) => e.role === 'textbox')?.ref;
      expect(ref).toBeDefined();
      await p.evaluate<unknown>('history.pushState({}, "", "?new-document-evidence=1");true');
      await expect(p.fill(`ref:${ref}`, 'wrong stale', { timeout: 500 })).rejects.toThrow();
      expect(await p.evaluate<string>('document.querySelector("#value").value')).toBe(
        'leaf original'
      );
    } finally {
      await closeOwnedPage(p);
    }
  },
  15000
);

(process.env['BP_REVIEW_NATIVE_WS'] === '1' ? test : test.skip)(
  'review slow DOM action stays within total action deadline',
  async () => {
    const p = await openLeaf();
    try {
      await checkFillDeadline(p);
    } finally {
      await closeOwnedPage(p);
    }
  },
  15000
);

// This direct-source control needs Node's TypeScript transform support; older supported
// package runtimes are covered by the packed runtime matrix instead.
const nodeTypeTransformAvailable =
  Bun.spawnSync(['node', '--experimental-transform-types', '-e', ''], {
    stdout: 'ignore',
    stderr: 'ignore',
  }).exitCode === 0;
(nodeTypeTransformAvailable ? test : test.skip)(
  'review Node real ws control stale refs and deadline',
  async () => {
    const proc = Bun.spawn(
      [
        'node',
        '--experimental-transform-types',
        'tests/integration/review-node-control.mjs',
        await getBrowserWebSocketUrl(`127.0.0.1:${h.chrome.port}`),
        `${h.parentOrigin}/review-frame-leaf.html`,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    const [output, error, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, `${output}\n${error}`).toBe(0);
    console.log(output.trim());
  },
  15000
);

test('review IndexedDB survives reload and separate targets; exact close removes only owned target', async () => {
  const a = await openLeaf();
  const b = await openLeaf();
  const read = `new Promise((resolve,reject)=>{const r=indexedDB.open('review-storage',1);r.onsuccess=()=>{const db=r.result;const g=db.transaction('values').objectStore('values').get('key');g.onsuccess=()=>{resolve(g.result);db.close()};g.onerror=()=>reject(g.error)};r.onerror=()=>reject(r.error)})`;
  try {
    await a.evaluate<unknown>(
      `new Promise((resolve,reject)=>{const r=indexedDB.open('review-storage',1);r.onupgradeneeded=()=>r.result.createObjectStore('values');r.onsuccess=()=>{const db=r.result;const tx=db.transaction('values','readwrite');tx.objectStore('values').put('persisted','key');tx.oncomplete=()=>{db.close();resolve(true)};tx.onerror=()=>reject(tx.error)};r.onerror=()=>reject(r.error)})`
    );
    expect(await b.evaluate<string>(read)).toBe('persisted');
    await a.reload({ timeout: 5000 });
    expect(await a.evaluate<string>(read)).toBe('persisted');
    const closedId = a.targetId;
    await h.browser.page('review-storage-owner', { targetId: closedId });
    await a.close();
    expect((await h.browser.listTargets()).some((t) => t.targetId === closedId)).toBe(true);
    await h.browser.closePage('review-storage-owner');
    const targets = await b.cdpClient.send<{ targetInfos: Array<{ targetId: string }> }>(
      'Target.getTargets',
      {},
      null
    );
    expect(targets.targetInfos.some((t) => t.targetId === closedId)).toBe(false);
    expect(targets.targetInfos.some((t) => t.targetId === b.targetId)).toBe(true);
    expect(await b.text('#identity')).toBe('review leaf');
  } finally {
    await closeOwnedPage(a);
    await closeOwnedPage(b);
  }
}, 20000);
