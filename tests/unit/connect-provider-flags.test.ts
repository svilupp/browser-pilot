import { afterEach, expect, test } from 'bun:test';
import { connectCommand } from '../../src/cli/commands/connect.ts';
import { withEnv } from '../../src/runtime/env.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Run `bp connect` against a provider that refuses every request. Returns those requests. */
async function requestsFor(...args: string[]): Promise<Array<{ url: string; body: unknown }>> {
  const requests: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    return new Response('refused', { status: 403 });
  }) as unknown as typeof fetch;
  await withEnv(
    { BROWSERBASE_API_KEY: '', BROWSERBASE_PROJECT_ID: '', BROWSER_PILOT_AUTH: '' },
    () => expect(connectCommand([...args, '--api-key', 'synthetic-key'], {})).rejects.toThrow()
  );
  return requests;
}

test('browser-use receives the proxy country, profile and timeout flags', async () => {
  for (const [flags, body] of [
    [[], { proxyCountryCode: 'uk' }],
    [['--proxy-country', 'null'], { proxyCountryCode: null }],
    [
      ['--proxy-country', 'de', '--profile-id', 'profile-1', '--cloud-timeout', '240'],
      { proxyCountryCode: 'de', profileId: 'profile-1', timeout: 240 },
    ],
  ] as const) {
    const requests = await requestsFor('--provider', 'browser-use', ...flags);
    expect(requests.map((request) => request.body)).toEqual([body]);
  }
});

test('--cloud-timeout outside 1-240 minutes fails before any provider request', async () => {
  for (const minutes of ['0', '241', 'abc']) {
    const requests = await requestsFor('--provider', 'browser-use', '--cloud-timeout', minutes);
    expect(requests).toEqual([]);
  }
});

test('browserbase works without --project-id by asking the API for the project', async () => {
  const requests = await requestsFor('--provider', 'browserbase');
  expect(requests[0]?.url).toEndWith('/v1/projects');
});
