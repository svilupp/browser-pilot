import { withinBudget } from '../core/budget.ts';
import { isRecord } from '../utils/json.ts';
import type { LiveViewOptions } from './types.ts';

export function validateLiveViewSession(sessionId: string): void {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId === '.' || sessionId === '..')
    throw new Error('Live view requires a provider session ID');
}

export function liveViewPage(options: LiveViewOptions, maxSeconds: number) {
  const { targetId, mode = 'tab', expiresInSeconds = 300 } = options;
  if (typeof targetId !== 'string' || !targetId.trim()) {
    throw new Error('Live view requires an exact page target. Choose a tab with "bp targets".');
  }
  if (mode !== 'tab' && mode !== 'full' && mode !== 'devtools') {
    throw new Error('Invalid live view mode. Choose tab, full, or devtools.');
  }
  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds < 60 ||
    expiresInSeconds > maxSeconds
  ) {
    throw new Error(`Live view expiry must be an integer from 60 to ${maxSeconds} seconds.`);
  }
  return { targetId, mode, expiresInSeconds };
}

export function requireInteractive(provider: string, options: LiveViewOptions): void {
  if (options.interactive !== true) {
    throw new Error(
      `${provider} cannot enforce read-only access. Set interactive to true (--interactive) only if the viewer may control the browser.`
    );
  }
}

/** Never include a response body, signed URL or transport exception in diagnostics. */
export async function requestLiveView(
  provider: string,
  url: string,
  init: RequestInit,
  timeout = 30_000,
  http = fetch
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  async function read() {
    let response: Response;
    try {
      response = await http(url, { ...init, redirect: 'error', signal: controller.signal });
    } catch {
      throw new Error(`${provider} live view request failed`);
    }
    if (!response.ok) throw new Error(`${provider} live view failed (HTTP ${response.status})`);
    const data: unknown = await response.json().catch(() => null);
    if (!isRecord(data)) throw new Error(`${provider} returned an invalid live view response`);
    return data;
  }
  try {
    return await withinBudget(read(), { timeout });
  } finally {
    controller.abort();
  }
}

export function viewerUrl(value: unknown, apiKey: string, origin?: string): string {
  const invalid = new Error('Provider returned an invalid live view URL');
  if (typeof value !== 'string' || !value.startsWith('https://') || /[\s\p{Cc}]/u.test(value))
    throw invalid;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  if (
    url.username ||
    url.password ||
    (origin && url.origin !== origin) ||
    value.includes(apiKey) ||
    value.includes(encodeURIComponent(apiKey))
  )
    throw invalid;
  return value;
}
