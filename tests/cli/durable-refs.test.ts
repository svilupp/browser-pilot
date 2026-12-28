import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BatchResult, Step } from '../../src/actions/types.ts';
import { SnapshotRefConflict } from '../../src/browser/refs.ts';
import type { InteractiveElement, PageSnapshot } from '../../src/browser/types.ts';
import type { CDPClient } from '../../src/cdp/client.ts';
import type { SessionData } from '../../src/cli/session.ts';
import { acquireFileLock } from '../../src/runtime/file-lock.ts';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';
import { reliabilityFixtures } from '../utils/reliability-fixtures.ts';
import { type CLIResult, runCLI } from './setup.ts';

const modes = ['direct', 'daemon'] as const;
const scopes = ['library', ...modes];
const buttons = ['Alpha', 'Bravo', 'Replay'];

function pageHtml(scope: string): string {
  return buttons
    .map(
      (name) =>
        `<button id="${name}" onclick="log.push('${name}');fetch('/save/${scope}/${name}',{method:'POST'})">${name}</button>`
    )
    .join('');
}

const reorder = 'document.body.insertBefore(Bravo, Alpha).id';
const click = (ref: string): Step => ({
  action: 'click',
  selector: `ref:${ref}`,
  retry: 0,
  timeout: 1500,
});

function count(scope: string, name: string): number {
  return fixtures.posts.get(`?${scope}/${name}`) ?? 0;
}

function refFor(snapshot: { interactiveElements: InteractiveElement[] }, name: string): string {
  const ref = snapshot.interactiveElements.find((element) => element.name === name)?.ref;
  if (!ref) throw new Error(`Snapshot did not include ${name}`);
  return ref;
}

function json<T>(result: CLIResult): T {
  if (result.exitCode !== 0 || !result.json) throw new Error(JSON.stringify(result));
  return result.json as T;
}

async function until(condition: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fixture checkpoint');
    await Bun.sleep(15);
  }
}

let scratch: string;
let harness: TestHarness;
let fixtures: ReturnType<typeof reliabilityFixtures>;
let wsUrl: string;
const cleanup: Array<() => Promise<void>> = [];

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'br'));
  cleanup.push(() => rm(scratch, { recursive: true, force: true }));
  const profile = join(scratch, 'profile');
  await mkdir(profile);
  harness = await createTestHarness({ userDataDir: profile });
  cleanup.push(() => destroyHarness(harness));
  const pages = new Map(scopes.map((scope) => [`/${scope}`, pageHtml(scope)]));
  pages.set(
    '/large',
    Array.from(
      { length: 5000 },
      (_, i) => `<button onclick="log.push(${i})">Item ${i + 1}</button>`
    ).join('')
  );
  fixtures = reliabilityFixtures(pages);
  cleanup.push(() => fixtures.server.stop(true));
  fixtures.response.delay = 0;
  const version = await fetch(`http://127.0.0.1:${harness.chrome.port}/json/version`);
  wsUrl = ((await version.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
}, 180000);

afterAll(async () => {
  for (const dispose of cleanup.reverse()) await dispose();
});

test('a 5,000-button snapshot keeps the last ref clickable across CLI processes', async () => {
  const dir = join(scratch, 'large');
  await mkdir(dir);
  const env = { HOME: dir, TMPDIR: dir, BROWSER_PILOT_NO_DAEMON: '1' };
  const cli = (command: string, ...args: string[]) =>
    runCLI([command, '-s', 'large', '--json', ...args], { env });
  const connected = await runCLI(
    ['connect', '--provider', 'generic', '--browser-url', wsUrl, '--name', 'large', '--json'],
    { env }
  );
  expect(json(connected)).toMatchObject({ success: true });
  expect(
    json<BatchResult>(
      await cli('exec', JSON.stringify([{ action: 'goto', url: `${fixtures.base}/large` }]))
    ).success
  ).toBe(true);
  const snapshot = json<PageSnapshot>(await cli('snapshot'));
  expect(snapshot.interactiveElements).toHaveLength(5000);
  const first = refFor(snapshot, 'Item 1');
  const last = refFor(snapshot, 'Item 5000');
  expect(
    json<BatchResult>(await cli('exec', JSON.stringify([click(first), click(last)]))).success
  ).toBe(true);
  expect(json(await cli('eval', 'log'))).toMatchObject({ result: [0, 4999] });
}, 60000);

test('Page keeps refs through filtered, enriched, delta and diagnostic captures', async () => {
  const page = await harness.browser.newPage(`${fixtures.base}/library`, { background: true });
  const before = await page.snapshot();
  const alpha = refFor(before, 'Alpha');
  const bravo = refFor(before, 'Bravo');
  await page.evaluate(reorder);
  const filtered = await page.snapshot({ roles: ['button'], attributes: true });
  expect(refFor(filtered, 'Alpha')).toBe(alpha);
  expect(refFor(filtered, 'Bravo')).toBe(bravo);
  expect(filtered.removedRefs).toEqual([]);
  expect(filtered.refRevision).toBe(before.refRevision! + 1);
  expect(
    filtered.interactiveElements.find((element) => element.ref === alpha)?.attributes?.['id']
  ).toBe('Alpha');
  await page.delta();
  expect(await page.diagnose(`ref:${alpha}`)).toMatchObject({ matched: true, ref: alpha });
  expect(await page.click(`ref:${alpha}`)).toBe(true);
  expect(await page.evaluate<string[]>('log')).toEqual(['Alpha']);
  await until(() => count('library', 'Alpha') === 1);
  expect(count('library', 'Bravo')).toBe(0);

  await page.evaluate('Alpha.textContent = "Renamed"');
  const changed = await page
    .resolveRefSelector(`ref:${alpha}`, true)
    .catch((error: unknown) => error);
  expect(changed).toMatchObject({ capability: 'STALE_REF' });
  const renamed = await page.snapshot();
  expect(renamed.removedRefs).toContain(alpha);
  expect(refFor(renamed, 'Bravo')).toBe(bravo);
  const replacementRef = refFor(renamed, 'Renamed');
  expect(replacementRef).not.toBe(alpha);

  await page.evaluate('Alpha.replaceWith(Alpha.cloneNode(true))');
  const detached = await page
    .resolveRefSelector(`ref:${replacementRef}`, true)
    .catch((error: unknown) => error);
  expect(detached).toMatchObject({ capability: 'STALE_REF' });
  const replaced = await page.snapshot();
  expect(replaced.removedRefs).toContain(replacementRef);
  expect(refFor(replaced, 'Renamed')).not.toBe(replacementRef);
  expect(await page.click(`ref:${replacementRef}`, { optional: true })).toBe(false);

  // Return a real AX result from before a same-URL reload.
  const cdp = page.cdpClient;
  const send = cdp.send.bind(cdp);
  cdp.send = async <T>(...args: Parameters<CDPClient['send']>): Promise<T> => {
    const result = await send<T>(...args);
    if (args[0] === 'Accessibility.getFullAXTree') {
      cdp.send = send;
      await page.reload();
    }
    return result;
  };
  try {
    const interrupted = await page.snapshot().catch((error: unknown) => error);
    expect(interrupted).toBeInstanceOf(SnapshotRefConflict);
  } finally {
    cdp.send = send;
  }
  const loaded = await page.snapshot();
  expect(refFor(loaded, 'Alpha')).not.toBe(alpha);
  expect(loaded.removedRefs).toContain(refFor(replaced, 'Renamed'));
  expect(count('library', 'Alpha')).toBe(1);
  expect(count('library', 'Bravo')).toBe(0);
  console.log('R1 library POSTs', {
    Alpha: count('library', 'Alpha'),
    Bravo: count('library', 'Bravo'),
  });
}, 60000);

async function refProbe(
  env: Record<string, string>,
  mode: 'strict' | 'observe' | 'invalidate' | 'handback',
  session: string,
  argument = ''
): Promise<Record<string, unknown>> {
  const proc = Bun.spawn(
    [
      'bun',
      '-e',
      `import { loadSession, invalidateSessionRefs } from './src/cli/session.ts';
       import { attachSession } from './src/cli/attach.ts';
       import { observeSession } from './src/adapters/node/observe-session.ts';
       import { borrowNamedSession } from './src/adapters/node/named-session.ts';
       const [mode, session, value] = process.argv.slice(1);
       if (mode === 'invalidate') {
         await invalidateSessionRefs(await loadSession(session));
         console.log(JSON.stringify({ invalidated: true }));
       } else if (mode === 'observe') {
         const observed = await observeSession({ session, targetId: value });
         try {
           console.log(JSON.stringify({ snapshot: await observed.page.snapshot() }));
         } finally { await observed.disconnect(); }
       } else if (mode === 'handback') {
         const borrow = await borrowNamedSession({ session, targetPolicy: 'selected' });
         try { console.log(JSON.stringify(await borrow.handback({ targetId: value }))); }
         finally { await borrow.detach(); }
       } else {
         const attached = await attachSession(await loadSession(session));
         try {
           const resolved = await attached.page.resolveRefSelector('ref:' + value, true);
           console.log(JSON.stringify({ backendNodeId: resolved?.backendNodeId }));
         } finally { await attached.browser.disconnect(); }
       }`,
      mode,
      session,
      argument,
    ],
    { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' }
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(stderr);
  return JSON.parse(stdout) as Record<string, unknown>;
}

for (const mode of modes) {
  test(`separate ${mode} CLI processes publish and fence durable refs`, async () => {
    const dir = join(scratch, mode === 'direct' ? 'd' : 'm');
    await mkdir(dir);
    const env = { HOME: dir, TMPDIR: dir, BROWSER_PILOT_NO_DAEMON: mode === 'direct' ? '1' : '0' };
    const url = `${fixtures.base}/${mode}`;
    const cli = (command: string, ...args: string[]) =>
      runCLI([command, '-s', 'r', '--json', ...args], { env });
    const sessionFile = (name: string) => join(dir, '.browser-pilot', 'sessions', `${name}.json`);
    const read = async (name = 'r'): Promise<SessionData> =>
      JSON.parse(await readFile(sessionFile(name), 'utf8')) as SessionData;
    const connect = (name: string, ...args: string[]) =>
      runCLI(
        [
          'connect',
          '--provider',
          'generic',
          '--browser-url',
          wsUrl,
          '--name',
          name,
          '--json',
          ...args,
        ],
        { env }
      );
    const exec = (...steps: Step[]) => cli('exec', JSON.stringify(steps));
    const snapshot = async () => json<PageSnapshot>(await cli('snapshot'));
    const expectedFailure = async (ref: string) => {
      const result = await exec(click(ref));
      expect(result.exitCode).toBe(0);
      expect(result.json).toMatchObject({
        success: false,
        steps: [{ success: false, dispatchState: 'not_dispatched' }],
      });
    };

    try {
      json(await connect('r', '--new-tab', '--page-url', url));
      const initial = await read();
      expect(initial.transport?.mode).toBe(mode);
      const first = await snapshot();
      const alpha = refFor(first, 'Alpha');
      const bravo = refFor(first, 'Bravo');
      json(await cli('eval', reorder));

      const outputPaths = [join(dir, 'a.json'), join(dir, 'b.json')];
      const unlock = await acquireFileLock(`${sessionFile('r')}.lock`);
      const racing = outputPaths.map((path) => cli('snapshot', '--output', path));
      try {
        // A stalled commit must leave both output files absent.
        await Bun.sleep(250);
        expect(await Promise.all(outputPaths.map((path) => Bun.file(path).exists()))).toEqual([
          false,
          false,
        ]);
        expect((await read()).snapshotRefs?.revision).toBe(first.refRevision);
      } finally {
        await unlock();
      }
      const concurrent = await Promise.all(racing);
      let published = 0;
      for (const [i, result] of concurrent.entries()) {
        if (result.exitCode !== 0) {
          expect(mode).toBe('daemon');
          expect(result.stderr).toContain('session_busy');
          expect(result.stdout).toBe('');
          continue;
        }
        ++published;
        const report = (await Bun.file(outputPaths[i]!).json()) as PageSnapshot;
        expect(refFor(report, 'Alpha')).toBe(alpha);
        expect(refFor(report, 'Bravo')).toBe(bravo);
        expect((await read()).snapshotRefs!.revision).toBeGreaterThanOrEqual(report.refRevision!);
      }
      expect(published).toBeGreaterThanOrEqual(mode === 'direct' ? 2 : 1);

      const summary = json<PageSnapshot>(await cli('page'));
      expect(refFor(summary, 'Alpha')).toBe(alpha);
      expect((await read()).snapshotRefs?.revision).toBe(summary.refRevision);
      const diagnostic = json<{ query: string; candidates: { ref: string }[] }>(
        await cli('diagnose', 'Alpha')
      );
      expect(diagnostic.candidates[0]?.ref).toBe(alpha);
      expect((await read()).snapshotRefs?.revision).toBe(summary.refRevision! + 1);
      expect(await refProbe(env, 'strict', 'r', alpha)).toMatchObject({
        backendNodeId: (await read()).snapshotRefs?.entries[alpha]?.backendNodeId,
      });
      json(await exec(click(alpha)));

      const runFile = join(dir, 'run.json');
      await writeFile(runFile, JSON.stringify([click(alpha), { action: 'snapshot' }]));
      const ran = json<{ steps: Array<{ result?: PageSnapshot }> }>(await cli('run', runFile));
      expect(refFor(ran.steps[1]!.result!, 'Alpha')).toBe(alpha);
      expect((await read()).snapshotRefs?.revision).toBe(ran.steps[1]!.result!.refRevision);
      expect(json(await cli('eval', 'log'))).toMatchObject({ result: ['Alpha', 'Alpha'] });
      await until(() => count(mode, 'Alpha') === 2);
      expect(count(mode, 'Bravo')).toBe(0);

      const targetId = initial.targetId!;
      const actual = await harness.browser.page(mode, { targetId, minViewport: false });
      const document = await actual.documentIdentity();
      json(await cli('eval', 'setTimeout(() => location.reload(), 20)'));
      await until(async () => (await actual.documentIdentity()) !== document);
      expect(await actual.url()).toBe(url);
      const previousRevision = (await read()).snapshotRefs!.revision;
      await expectedFailure(alpha);
      const implicit = (await read()).snapshotRefs!;
      expect(implicit.revision).toBeGreaterThan(previousRevision);
      expect(implicit.entries[alpha]).toBeUndefined();
      const reloaded = await snapshot();
      const afterReload = refFor(reloaded, 'Alpha');
      expect(afterReload).not.toBe(alpha);

      const other = await harness.browser.newPage(url, { background: true });
      const preBorrow = await readFile(sessionFile('r'), 'utf8');
      const observed = await refProbe(env, 'observe', 'r', other.targetId);
      expect(refFor(observed['snapshot'] as PageSnapshot, 'Alpha')).toMatch(/^e\d+$/);
      expect(await readFile(sessionFile('r'), 'utf8')).toBe(preBorrow);

      json(await cli('use-target', other.targetId));
      await expectedFailure(afterReload);
      const fromOther = await snapshot();
      expect(refFor(fromOther, 'Alpha')).not.toBe(afterReload);
      json(await cli('use-target', targetId));
      await expectedFailure(refFor(fromOther, 'Alpha'));
      const returned = await snapshot();
      const returnedRef = refFor(returned, 'Alpha');
      expect(returnedRef).not.toBe(afterReload);

      if (mode === 'daemon') {
        json(await connect('a', '--target-url', url));
        json(await runCLI(['snapshot', '-s', 'a', '--json'], { env }));
        const alias = (await read('a')).snapshotRefs!;
        const handback = await refProbe(env, 'handback', 'r', targetId);
        expect(handback).toMatchObject({ confirmed: true, refsInvalidated: true });
        const invalidatedAlias = (await read('a')).snapshotRefs!;
        expect(invalidatedAlias.entries).toEqual({});
        expect(invalidatedAlias.highWater).toBe(alias.highWater);
        expect(invalidatedAlias.revision).toBeGreaterThan(alias.revision);
        await expectedFailure(returnedRef);
        const rebound = await snapshot();
        expect(refFor(rebound, 'Alpha')).not.toBe(returnedRef);

        const oldPid = (await read()).daemon!.pid;
        process.kill(oldPid, 'SIGKILL');
        const recovered = await snapshot();
        const newPid = (await read()).daemon?.pid;
        expect(newPid).toBeDefined();
        expect(newPid).not.toBe(oldPid);
        expect(refFor(recovered, 'Alpha')).toBe(refFor(rebound, 'Alpha'));
      }

      // Hold a live batch after a real POST while another process invalidates refs.
      const batch = exec(
        { ...click(refFor(await snapshot(), 'Replay')), retry: 0 },
        { action: 'evaluate', value: 'new Promise(resolve => { window.releaseBatch = resolve })' },
        { action: 'snapshot', retry: 2 },
        { action: 'click', selector: '#Bravo' }
      );
      try {
        await until(
          async () => (await actual.evaluate('typeof window.releaseBatch')) === 'function'
        );
        expect(count(mode, 'Replay')).toBe(1);
        if (mode === 'direct') {
          // ABA changes the binding even though the persisted target returns to A.
          json(await cli('use-target', other.targetId));
          json(await cli('use-target', targetId));
          json(await cli('page'));
        } else {
          expect(await refProbe(env, 'invalidate', 'r')).toEqual({ invalidated: true });
        }
      } finally {
        await actual.evaluate('window.releaseBatch?.(true)');
      }
      const failedBatch = await batch;
      expect(failedBatch.exitCode).toBe(0);
      const failed = failedBatch.json as BatchResult;
      expect(failed).toMatchObject({
        success: false,
        steps: [
          { success: true, dispatchState: 'dispatched' },
          { success: true },
          { success: false, attempts: 1 },
        ],
      });
      expect(failed.steps[2]?.error).toContain('changed during capture');
      expect(json(await cli('eval', 'log'))).toMatchObject({ result: ['Replay'] });
      expect(count(mode, 'Replay')).toBe(1);
      expect(count(mode, 'Alpha')).toBe(2);
      expect(count(mode, 'Bravo')).toBe(0);
      console.log('R2 CLI counters', {
        mode,
        concurrentPublications: published,
        Alpha: count(mode, 'Alpha'),
        Bravo: count(mode, 'Bravo'),
        Replay: count(mode, 'Replay'),
      });

      if (mode === 'direct') {
        const record = await read();
        // An earlier allocator has no trustworthy high-water mark.
        const refs = record.snapshotRefs!;
        const otherBackend = Object.values(refs.entries).find((entry) => entry.name === 'Bravo')!;
        const oldDocument = (JSON.parse(refs.document!) as unknown[])[3];
        const legacy = { ...record, snapshotRefs: undefined, incarnation: undefined };
        await writeFile(
          sessionFile('r'),
          JSON.stringify({
            ...legacy,
            metadata: {
              ...legacy.metadata,
              refCache: {
                url,
                documentIdentity: `${record.targetId}:${String(oldDocument)}`,
                refMap: { [alpha]: otherBackend.backendNodeId },
              },
            },
          })
        );
        await expectedFailure(alpha);
        const refused = await cli('snapshot');
        expect(refused.exitCode).toBe(1);
        expect(refused.stdout).toBe('');
        expect(refused.stderr).toContain('Start a fresh session');
        expect((await read()).metadata?.['refCache']).toBeUndefined();
        try {
          json(await connect('fresh', '--target-url', url));
          const fresh = json<PageSnapshot>(
            await runCLI(['snapshot', '-s', 'fresh', '--json'], { env })
          );
          expect(refFor(fresh, 'Alpha')).toMatch(/^e\d+$/);
        } finally {
          await runCLI(['close', '-s', 'fresh', '--json'], { env });
        }
      }
    } finally {
      if (mode === 'daemon') {
        await cli('daemon', 'stop');
        await runCLI(['close', '-s', 'a', '--json'], { env });
      }
      await cli('close');
    }
  }, 60000);
}
