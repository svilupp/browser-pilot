import { afterEach, describe, expect, test } from 'bun:test';
import { BrowserUseProvider } from '../../src/providers/browser-use.ts';
import { createProvider } from '../../src/providers/index.ts';

const FAKE_API_KEY = 'bu_test_key_123';
const BASE_URL = 'https://api.browser-use.com/api/v2';

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sess-abc-123',
    status: 'active',
    cdpUrl: 'wss://cdp.browser-use.com/sess-abc-123',
    liveUrl: 'https://live.browser-use.com/sess-abc-123',
    timeoutAt: '2026-03-22T12:00:00Z',
    startedAt: '2026-03-22T11:00:00Z',
    ...overrides,
  };
}

describe('BrowserUseProvider', () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl: string;
  let capturedInit: RequestInit;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(responseBody: unknown, status = 200) {
    // @ts-expect-error minimal mock
    globalThis.fetch = async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init ?? {};
      return new Response(JSON.stringify(responseBody), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    };
  }

  function mockFetchText(responseText: string, status: number) {
    // @ts-expect-error minimal mock
    globalThis.fetch = async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init ?? {};
      return new Response(responseText, { status });
    };
  }

  test('requests the current session-wide viewer with explicit opt-in', async () => {
    const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
    const session = makeSession();
    mockFetch(session);
    await expect(provider.getLiveView(' ', { interactive: true })).rejects.toThrow('session ID');
    await expect(provider.getLiveView(session.id, {})).rejects.toThrow('--interactive');
    for (const options of [
      { targetId: 'tab' },
      { mode: 'tab' as const },
      { expiresInSeconds: 60 },
    ]) {
      await expect(
        provider.getLiveView(session.id, { interactive: true, ...options })
      ).rejects.toThrow('session-wide');
    }
    expect(await provider.getLiveView(session.id, { interactive: true })).toEqual({
      access: 'interactive',
      mode: 'session',
      url: session.liveUrl,
    });
    expect(capturedUrl).toBe(`${BASE_URL}/browsers/${session.id}`);
    expect(capturedInit).toMatchObject({
      redirect: 'error',
      headers: { 'X-Browser-Use-API-Key': FAKE_API_KEY },
    });
    for (const changes of [
      { id: 'other' },
      { status: 'stopped' },
      { liveUrl: null },
      { liveUrl: 'javascript:alert(1)' },
    ]) {
      mockFetch(makeSession(changes));
      await expect(provider.getLiveView(session.id, { interactive: true })).rejects.toThrow(
        'live view'
      );
    }
  });

  // ── Session creation ────────────────────────────────────────────────

  describe('createSession', () => {
    test('sends POST to /api/v2/browsers', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      await provider.createSession();

      expect(capturedUrl).toBe(`${BASE_URL}/browsers`);
      expect(capturedInit.method).toBe('POST');
    });

    test('sends X-Browser-Use-API-Key header', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      await provider.createSession();

      const headers = capturedInit.headers as Record<string, string>;
      expect(headers['X-Browser-Use-API-Key']).toBe(FAKE_API_KEY);
      expect(headers['Content-Type']).toBe('application/json');
    });

    test('sends proxyCountryCode uk by default', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.proxyCountryCode).toBe('uk');
    });

    test('maps width/height to browserScreenWidth/browserScreenHeight', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      await provider.createSession({ width: 1920, height: 1080 });

      const body = JSON.parse(capturedInit.body as string);
      expect(body.browserScreenWidth).toBe(1920);
      expect(body.browserScreenHeight).toBe(1080);
    });

    test('returns wsUrl from cdpUrl, sessionId from id, liveUrl in metadata', async () => {
      const session = makeSession();
      mockFetch(session);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      const result = await provider.createSession();

      expect(result.wsUrl).toBe(session.cdpUrl);
      expect(result.sessionId).toBe(session.id);
      expect(result.metadata?.['liveUrl']).toBe(session.liveUrl);
    });
  });

  // ── Proxy behavior ──────────────────────────────────────────────────

  describe('proxy behavior', () => {
    test('default proxy is uk when no proxyCountryCode specified', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.proxyCountryCode).toBe('uk');
    });

    test('explicit proxyCountryCode de sends de', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY, proxyCountryCode: 'de' });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.proxyCountryCode).toBe('de');
    });

    test('explicit proxyCountryCode null sends null (disables proxy)', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY, proxyCountryCode: null });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.proxyCountryCode).toBeNull();
    });
  });

  // ── Custom proxy ────────────────────────────────────────────────────

  describe('custom proxy', () => {
    test('customProxy object is forwarded in request body', async () => {
      const customProxy = {
        host: 'proxy.example.com',
        port: 8080,
        username: 'user',
        password: 'pass',
      };
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY, customProxy });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.customProxy).toEqual(customProxy);
    });
  });

  // ── Profile and timeout ─────────────────────────────────────────────

  describe('profile and timeout', () => {
    test('profileId forwarded in request body', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY, profileId: 'prof-1' });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.profileId).toBe('prof-1');
    });

    test('timeout forwarded in request body', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY, timeout: 120 });
      await provider.createSession();

      const body = JSON.parse(capturedInit.body as string);
      expect(body.timeout).toBe(120);
    });
  });

  // ── Session resumption ──────────────────────────────────────────────

  describe('resumeSession', () => {
    test('calls GET /browsers/{id}', async () => {
      mockFetch(makeSession());
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      await provider.resumeSession('sess-abc-123');

      expect(capturedUrl).toBe(`${BASE_URL}/browsers/sess-abc-123`);
      // GET is the default method — no explicit method set
      expect(capturedInit.method).toBeUndefined();
    });

    test('returns correct wsUrl and sessionId', async () => {
      const session = makeSession();
      mockFetch(session);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      const result = await provider.resumeSession('sess-abc-123');

      expect(result.wsUrl).toBe(session.cdpUrl);
      expect(result.sessionId).toBe(session.id);
    });

    test('throws if session is stopped (no cdpUrl)', async () => {
      mockFetch(makeSession({ status: 'stopped', cdpUrl: null }));
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.resumeSession('sess-abc-123')).rejects.toThrow(
        'not active or does not have a cdpUrl'
      );
    });
  });

  // ── Session close ───────────────────────────────────────────────────

  describe('close', () => {
    test('close() calls PATCH /browsers/{id} with action stop', async () => {
      const session = makeSession();
      mockFetch(session);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
      const result = await provider.createSession();

      // Reset mock to capture the close call
      let closeUrl = '';
      let closeInit: RequestInit = {};
      // @ts-expect-error minimal mock
      globalThis.fetch = async (url: string, init?: RequestInit) => {
        closeUrl = url;
        closeInit = init ?? {};
        return Response.json(makeSession({ status: 'stopped' }));
      };

      expect(await result.close()).toEqual({
        status: 'released',
        sessionId: session.id,
        providerStatus: 'stopped',
      });

      expect(closeUrl).toBe(`${BASE_URL}/browsers/sess-abc-123`);
      expect(closeInit.method).toBe('PATCH');
      const body = JSON.parse(closeInit.body as string);
      expect(body.action).toBe('stop');
    });
  });

  // ── Error handling ──────────────────────────────────────────────────

  describe('error handling', () => {
    for (const operation of ['createSession', 'resumeSession'] as const) {
      test(`${operation} discards credential-bearing HTTP error bodies`, async () => {
        const reflected = {
          token: FAKE_API_KEY,
          authorization: `Bearer ${FAKE_API_KEY}`,
          detail: 'PRIVATE_BODY',
        };
        mockFetch(reflected, 403);
        const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
        const attempt =
          operation === 'createSession'
            ? provider.createSession()
            : provider.resumeSession('sess-abc-123');
        let message = '';
        try {
          await attempt;
        } catch (error) {
          message = String(error);
        }
        expect(message).toContain('HTTP 403');
        expect(message).toContain('invalid API key');
        expect(message).not.toContain(FAKE_API_KEY);
        expect(message).not.toContain('PRIVATE_BODY');
      });

      test(`${operation} discards credential-bearing network and JSON diagnostics`, async () => {
        const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });
        const attempt = () =>
          operation === 'createSession'
            ? provider.createSession()
            : provider.resumeSession('sess-abc-123');
        for (const jsonFailure of [false, true]) {
          // @ts-expect-error minimal mock
          globalThis.fetch = async () => {
            if (jsonFailure) return new Response(`invalid JSON ${FAKE_API_KEY}`);
            throw new Error(`request headers included ${FAKE_API_KEY}`);
          };
          let message = '';
          try {
            await attempt();
          } catch (error) {
            message = String(error);
          }
          expect(message).toContain('Browser Use');
          expect(message).not.toContain(FAKE_API_KEY);
        }
      });
    }

    test('402 → insufficient credits message', async () => {
      mockFetchText('balance too low', 402);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('insufficient credits');
    });

    test('403 → invalid API key message', async () => {
      mockFetchText('forbidden', 403);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('invalid API key');
    });

    test('422 → reports validation failure without the raw response', async () => {
      mockFetchText('{"detail":"width must be positive"}', 422);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('validation error');
    });

    test('429 → rate limit error', async () => {
      mockFetchText('too many requests', 429);
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('rate limit exceeded');
    });

    test('missing cdpUrl in response → throws', async () => {
      mockFetch(makeSession({ cdpUrl: null }));
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('does not have a cdpUrl');
    });

    test('missing cdpUrl after successful create → releases the leaked session', async () => {
      const session = makeSession({ cdpUrl: null });
      const requests: { url: string; init: RequestInit }[] = [];
      // @ts-expect-error minimal mock
      globalThis.fetch = async (url: string, init?: RequestInit) => {
        requests.push({ url, init: init ?? {} });
        if (requests.length === 1) {
          return Response.json(session);
        }
        return Response.json(makeSession({ status: 'stopped' }));
      };
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('does not have a cdpUrl');

      expect(requests.length).toBe(2);
      expect(requests[1]?.url).toBe(`${BASE_URL}/browsers/${session.id}`);
      expect(requests[1]?.init.method).toBe('PATCH');
      const body = JSON.parse(requests[1]?.init.body as string);
      expect(body.action).toBe('stop');
    });

    test('invalid session JSON after successful create → does not attempt a release (no id known)', async () => {
      const requests: { url: string; init: RequestInit }[] = [];
      // @ts-expect-error minimal mock
      globalThis.fetch = async (url: string, init?: RequestInit) => {
        requests.push({ url, init: init ?? {} });
        return new Response('not json', { status: 200 });
      };
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('invalid session JSON');

      // Only the createSession request was made; no id was recoverable to release.
      expect(requests.length).toBe(1);
    });

    test('network failure → throws', async () => {
      // @ts-expect-error minimal mock
      globalThis.fetch = async () => {
        throw new Error('Network error: ECONNREFUSED');
      };
      const provider = new BrowserUseProvider({ apiKey: FAKE_API_KEY });

      await expect(provider.createSession()).rejects.toThrow('Network error');
    });
  });

  // ── Factory integration ─────────────────────────────────────────────

  describe('factory integration', () => {
    test('createProvider with browser-use returns BrowserUseProvider', () => {
      const provider = createProvider({ provider: 'browser-use', apiKey: FAKE_API_KEY });
      expect(provider).toBeInstanceOf(BrowserUseProvider);
      expect(provider.name).toBe('browser-use');
    });

    test('missing API key and no env var → throws with helpful message', () => {
      expect(() => createProvider({ provider: 'browser-use' })).toThrow(
        'requires apiKey or BROWSER_USE_API_KEY through secrets'
      );
    });

    test('null proxyCountryCode passes through factory without defaulting to uk', async () => {
      mockFetch(makeSession());
      const provider = createProvider({
        provider: 'browser-use',
        apiKey: FAKE_API_KEY,
        proxyCountryCode: null,
      });
      await provider.createSession();
      const body = JSON.parse(capturedInit.body as string);
      expect(body.proxyCountryCode).toBeNull();
    });
  });
});
