import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionData } from '../../src/cli/session.ts';

describe('bp live', () => {
  let home: string;
  let record: string;
  let mock: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'bp-preview-'));
    const directory = join(home, '.browser-pilot', 'sessions');
    await mkdir(directory, { recursive: true });
    record = join(directory, 'shop.json');
    mock = join(home, 'mock-fetch.js');
    // Exercise the real CLI parser, dotenv loader and output without provider traffic.
    await writeFile(
      mock,
      `
      globalThis.fetch = async (url, init) => {
        if (url === 'https://api.browserbase.com/v1/sessions/remote/debug?expiresIn=300')
          return Response.json({ pages: [{ id: 'pinned', debuggerFullscreenUrl: 'https://viewer.test/browserbase' }] });
        if (url === 'https://api.browser-use.com/api/v2/browsers/remote')
          return Response.json({ id: 'remote', status: 'active', liveUrl: 'https://viewer.test/browser-use' });
        if (url !== 'https://api.cloudflare.com/client/v4/accounts/example/browser-run/devtools/browser/remote/live_view' ||
            init.method !== 'POST' || init.headers.Authorization !== 'Bearer fake-token') {
          throw new Error('Unexpected provider request');
        }
        const {targetId, mode, guardrails, expiresInMs} = JSON.parse(init.body);
        return Response.json({
          id: targetId, options: {mode, guardrails},
          devtoolsFrontendUrl: 'https://live.browser.run/ui/view?mode=' + mode + '&jwt=signed-' + targetId + '-' + expiresInMs,
          webSocketDebuggerUrl: 'wss://private-endpoint',
        });
      };
    `
    );
    await writeFile(
      join(home, '.env'),
      (await readFile('.env.example', 'utf8')) +
        '\nCLOUDFLARE_BROWSER_ACCOUNT_ID=example\nCLOUDFLARE_BROWSER_API_TOKEN=fake-token\n' +
        'BROWSERBASE_API_KEY=fake-bb\nBROWSER_USE_API_KEY=fake-bu\n'
    );
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function session(overrides: Partial<SessionData> = {}) {
    const data: SessionData = {
      id: 'shop',
      provider: 'cloudflare',
      providerSessionId: 'remote',
      targetId: 'pinned',
      wsUrl: 'wss://no-cdp.invalid',
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      currentUrl: 'about:blank',
      ...overrides,
    };
    await writeFile(record, JSON.stringify(data));
  }

  async function cli(...args: string[]) {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--preload',
        mock,
        process.env['BROWSER_PILOT_TEST_CLI_ENTRY'] ?? './src/cli/index.ts',
        '--env-file',
        join(home, '.env'),
        ...args,
      ],
      { env: { HOME: home, PATH: process.env['PATH'] }, stdout: 'pipe', stderr: 'pipe' }
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  }

  test('prints only the URL by default and never persists it or changes the binding', async () => {
    await session();
    const before = await readFile(record, 'utf8');
    expect(await cli('live', '--debug')).toEqual({
      code: 0,
      stderr: '',
      stdout: 'https://live.browser.run/ui/view?mode=tab&jwt=signed-pinned-300000\n',
    });
    const result = await cli(
      'live',
      '-s',
      'shop',
      '--json',
      '--mode',
      'devtools',
      '--interactive',
      '--expires-in',
      '90',
      '--target-id',
      'other'
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      success: true,
      sessionId: 'shop',
      provider: 'cloudflare',
      targetId: 'other',
      mode: 'devtools',
      access: 'interactive',
      expiresInSeconds: 90,
      url: 'https://live.browser.run/ui/view?mode=devtools&jwt=signed-other-90000',
    });
    expect(await readFile(record, 'utf8')).toBe(before);
  });

  test('reports the confirmed Cloudflare expiry in JSON without saving the link', async () => {
    await session();
    const before = await readFile(record, 'utf8');
    await writeFile(
      mock,
      `globalThis.fetch = async () => Response.json({
        id: 'pinned', options: {mode: 'tab', guardrails: {mode: 'readonly'}, expiresInMs: 60000},
        devtoolsFrontendUrl: 'https://live.browser.run/ui/view?mode=tab&jwt=synthetic'
      });`
    );
    const result = await cli('live', '-s', 'shop', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).expiresInSeconds).toBe(60);
    expect(await readFile(record, 'utf8')).toBe(before);
  });

  test('requires explicit permission for providers with interactive links', async () => {
    for (const provider of ['browserbase', 'browser-use'] as const) {
      await session({ provider });
      expect((await cli('live')).stderr).toContain('--interactive');
      expect((await cli('live', '--interactive')).stdout.trim()).toBe(
        `https://viewer.test/${provider}`
      );
    }
  });

  test('saving a session strips viewer links and preserves other metadata', async () => {
    await session();
    const script = `
      import { updateSession } from './src/cli/session.ts';
      await updateSession('shop', { metadata: { liveUrl: 'private', debugUrl: 'private', status: 'active' } });
    `;
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', script], {
      env: { HOME: home },
    });
    expect(await child.exited).toBe(0);
    expect(JSON.parse(await readFile(record, 'utf8')).metadata).toEqual({ status: 'active' });
  });

  test('keeps preview links and prompts out of routine session discovery', async () => {
    expect((await cli('help', 'live')).stdout).toContain('--interactive');
    const rootHelp = await cli('--help');
    expect(rootHelp.stdout.match(/\blive\b/g)).toHaveLength(1);
    expect(rootHelp.stdout).toContain(
      'Private viewer link on request for supported cloud sessions'
    );
    for (const result of await Promise.all([
      cli('quickstart'),
      cli('list', '--help'),
      cli('connect', '--help'),
    ])) {
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain('bp live');
    }
    await session({
      provider: 'browser-use',
      metadata: { liveUrl: 'https://old.invalid', debugUrl: 'https://old.invalid' },
    });
    const listings = await Promise.all([
      cli('list'),
      cli('list', '--json'),
      cli('list', '--info'),
      cli('list', '--info', '--json'),
    ]);
    // Resuming writes the session record, so these run one at a time.
    const resumed = [
      await cli('connect', '--resume', 'shop'),
      await cli('connect', '--resume', 'shop', '--json'),
    ];
    for (const result of [...listings, ...resumed]) {
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain('bp live');
      expect(result.stdout).not.toContain('liveViewCommand');
      expect(result.stdout).not.toContain('old.invalid');
      expect(result.stderr).toBe('');
    }
  }, 15000);

  test('rejects incomplete flags and unsupported sessions without using the last tab', async () => {
    await session();
    expect((await cli('trace', 'status', '-s')).code).toBe(0);
    for (const args of [
      ['-s'],
      ['--expires-in', '60s'],
      ['--mode', 'bad'],
      ['--target-id'],
      ['--unknown'],
    ]) {
      const result = await cli('live', ...args);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
    }
    await session({ provider: 'generic' });
    expect((await cli('live')).stderr).toContain('bp screenshot');
    await session({ metadata: { detectedEngine: 'kitesurf' }, providerSessionId: undefined });
    expect((await cli('live')).stderr).toContain('Kitesurf');
    expect((await cli('list', '--json')).stdout).not.toContain('bp live');
  });
});
