/**
 * Unit tests for createProvider's env-var fallback wiring.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createProvider } from '../../src/providers/index.ts';
import { clearEnvOverrides, setEnvOverrides } from '../../src/runtime/env.ts';

describe('createProvider', () => {
  beforeEach(() => {
    // Shadow any real credentials present in the ambient process.env (e.g. a
    // developer .env) so these tests deterministically exercise the
    // missing/present cases regardless of the host environment.
    setEnvOverrides({
      BROWSERBASE_API_KEY: undefined,
      BROWSERBASE_PROJECT_ID: undefined,
      BROWSERLESS_API_KEY: undefined,
    });
  });

  afterEach(() => {
    clearEnvOverrides();
  });

  /** Create a session and return the credentials that left the process. */
  async function sentCredentials(options: Parameters<typeof createProvider>[0]) {
    const originalFetch = globalThis.fetch;
    let request: RequestInit | undefined;
    // @ts-expect-error minimal mock
    globalThis.fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/projects')) {
        const authorized = new Headers(init?.headers).get('X-BB-API-Key') === 'env-key';
        return authorized
          ? Response.json([{ id: 'only-project' }])
          : new Response(null, { status: 401 });
      }
      request = init;
      return Response.json({ id: 'session', status: 'RUNNING', connectUrl: 'wss://bb.test/' });
    };
    try {
      const { wsUrl } = await createProvider(options).createSession();
      if (!request) return { key: new URL(wsUrl).searchParams.get('token') };
      return {
        key: new Headers(request.headers).get('X-BB-API-Key'),
        projectId: JSON.parse(String(request.body)).projectId,
      };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test.each([
    [
      'browserbase reads its key and project from env',
      { provider: 'browserbase' },
      { BROWSERBASE_API_KEY: 'env-key', BROWSERBASE_PROJECT_ID: 'env-project' },
      { key: 'env-key', projectId: 'env-project' },
    ],
    [
      'browserbase prefers explicit options over env',
      { provider: 'browserbase', apiKey: 'explicit-key', projectId: 'explicit-project' },
      { BROWSERBASE_API_KEY: 'env-key', BROWSERBASE_PROJECT_ID: 'env-project' },
      { key: 'explicit-key', projectId: 'explicit-project' },
    ],
    [
      'browserbase needs only a key and looks up the project',
      { provider: 'browserbase' },
      { BROWSERBASE_API_KEY: 'env-key' },
      { key: 'env-key', projectId: 'only-project' },
    ],
    [
      'browserless reads its token from env',
      { provider: 'browserless' },
      { BROWSERLESS_API_KEY: 'env-token' },
      { key: 'env-token' },
    ],
    [
      'browserless prefers the explicit token over env',
      { provider: 'browserless', apiKey: 'explicit-token' },
      { BROWSERLESS_API_KEY: 'env-token' },
      { key: 'explicit-token' },
    ],
  ] as const)('%s', async (_case, options, env, expected) => {
    setEnvOverrides(env);
    expect(await sentCredentials(options)).toEqual(expected);
  });

  test.each([
    ['browserbase', /BROWSERBASE_API_KEY/],
    ['browserless', /BROWSERLESS_API_KEY/],
  ] as const)('%s without a key names the missing variable', (provider, message) => {
    expect(() => createProvider({ provider })).toThrow(message);
  });
});
