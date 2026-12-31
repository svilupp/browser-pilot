# Browser API Reference

The `Browser` class manages the connection to a browser instance.

## Connecting

### connect(options)

Connect to a browser instance.

```typescript
import { connect } from 'browser-pilot';

const browser = await connect({
  provider: 'browser-use',
  apiKey: process.env.BROWSER_USE_API_KEY,
});
```

**Options:**

```typescript
import type { BrowserOptions } from 'browser-pilot';

const options: BrowserOptions = {
  provider: 'cloudflare:chromium',
  apiKey: process.env.CLOUDFLARE_API_TOKEN,
  cloudflare: {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    keepAliveMs: 60_000,
    // providerSessionId: savedAllocationId, // Attach: borrowed by default.
    // takeOwnership: true,                 // Explicit responsibility for release.
  },
  timeout: 20_000,
  signal: new AbortController().signal,
};
```

`provider` accepts `browserbase`, `browserless`, `browser-use`, `generic`,
`cloudflare`, `cloudflare:chromium` and `cloudflare:kitesurf`. Bare `cloudflare`
defaults to Chromium for new allocation. Kitesurf rejects keep-alive, lab,
recording and existing-allocation options before I/O.

`BrowserOptions` combines the provider selection union with connection options:
`wsUrl`, `wsHeaders`, `apiKey`, `projectId`, `session`, `timeout`, `signal` and
`debug`. Native discovery accepts `channel` and `userDataDir`; Browser Use accepts
`proxyCountryCode`, `profileId` and `cloudTimeout`. Trusted hosts can inject
`providerSession`, `secrets`, `transportFactory`, `idGenerator`, `recordingIo` or
`localEndpointResolver`. `transportFactory` supplies the host CDP transport;
`signal` cancels setup within its total connection budget. Node authenticated
sockets use the optional `ws` peer; imported Node use requires no Bun or daemon.
See the [types reference](types.md), [provider contracts](../providers.md#cloudflare-browser-run)
and [runtime/live validation](../cloudflare-validation.md).

**Returns:** `Promise<Browser>`

## Browser Methods

### page(name?, options?)

Get or create a page by name.

```typescript
const page = await browser.page();           // Default page
const page = await browser.page('main');     // Named page
const page = await browser.page('checkout'); // Another named page
```

`options` can pin selection to `targetId` or `targetUrl`. Explicit target selection is strict by
default; set `fallbackToBestTarget: true` only when best-effort fallback is intentional. Other
options include `minViewport` (or `false` to disable validation), `blockNativePrint`, and
`background`. When `page()` must create a page because no target exists, it uses
`background: true` by default; pass `background: false` to opt into foreground behavior.

If the page doesn't exist, it's created. If it exists, the cached instance is returned.

**Returns:** `Promise<Page>`

### expectNewPage(trigger, options?)

Arm a target listener, run a trigger that opens a tab or popup, and attach to the matching page.

```typescript
const popup = await browser.expectNewPage(
  () => page.click('a[target=_blank]'),
  { openerTargetId: page.targetId, url: '/receipt', timeout: 10000 },
);
```

URL and title constraints may be strings or regular expressions; `about:blank` and empty titles
remain pending when those constraints are supplied.

### newPage(url?, options?)

Create a new page (tab).

```typescript
const page = await browser.newPage();
const page = await browser.newPage('https://example.com');
const foregroundPage = await browser.newPage('https://example.com', { background: false });
```

New pages are created in the background by default so connecting to a non-headless or
attached Chrome does not change the user's active tab. Pass `{ background: false }` only when
foreground behavior is intentional.

**Returns:** `Promise<Page>`

### closePage(name)

Close a Chrome tab by its registered name. `Page.close()` releases the page's
client-side listeners and leaves the Chrome tab open.

```typescript
await browser.closePage('checkout');
```

### disconnect()

Detach the browser connection. Browserbase sessions require `keepAlive: true` at creation to remain available for reconnection until expiry.

```typescript
// browser was created with session: { keepAlive: true }.
const sessionId = browser.sessionId;
await browser.disconnect();

// Later: reconnect using the same session
const browser2 = await connect({
  provider: 'browserbase',
  apiKey,
  session: { sessionId },
});
```

### close()

Close the CDP connection and release the provider session.

```typescript
const cleanup = await browser.close();
// Promise<ProviderReleaseResult | undefined>
// Browserbase and Browser Use: released | cleanup_pending | already_released.
// Cloudflare also reports detached (borrowed) or terminated (connection-bound).
// Providers without a release result return undefined.
```

`cleanup_pending` requires reconciliation or a later `close()` retry. It can mean
request failure or expiry of the cleanup budget. See [provider lifecycle](../providers.md#disconnect-vs-close).

## Properties

### wsUrl

Get the WebSocket URL for this connection. It may contain credentials and should remain in trusted code.

```typescript
console.log(browser.wsUrl);
// "wss://connect.browserbase.com/..."
```

### sessionId

Get the provider session ID (for resumption).

```typescript
const sessionId = browser.sessionId;
// Save this to resume later
```

### metadata

Get provider-specific metadata. It can include sensitive viewer URLs. Keep
these out of logs.

```typescript
const status = browser.metadata?.['status'];
```

### isConnected

Check if still connected.

```typescript
if (browser.isConnected) {
  await page.goto('https://example.com');
}
```

### cdpClient

Get the underlying CDP client for advanced usage.

```typescript
const cdp = browser.cdpClient;

// Send any CDP command
await cdp.send('Network.enable');
await cdp.send('Network.getCookies');
```

For extra HTTP headers specifically, prefer the first-class `page.setExtraHTTPHeaders()`
(see [Page API](./page.md#setextrahttpheadersheaders)) over calling
`Network.setExtraHTTPHeaders` through `cdpClient` directly — it's the same CDP call, just
documented and stable across versions.

## Session Management

### Saving Sessions

```typescript
const browser = await connect({
  provider: 'browserbase', apiKey, session: { keepAlive: true, timeout: 300 },
});

// Persist the provider session ID in trusted storage, not the connection URL.
await saveSession({ sessionId: browser.sessionId });
await browser.disconnect();
```

### Resuming Sessions

```typescript
const saved = await loadSession();
const browser = await connect({
  provider: 'browserbase', apiKey, session: { sessionId: saved.sessionId },
});
const page = await browser.page();
```

Resumption can fail if the session expired. Reconcile the existing session before
allocating a replacement after a connection failure.

## Examples

### Basic Usage

```typescript
import { connect, getBrowserWebSocketUrl } from 'browser-pilot';

const browser = await connect({
  provider: 'generic',
  wsUrl: await getBrowserWebSocketUrl(),
});

const page = await browser.page();
await page.goto('https://example.com');

console.log(await page.title());

await browser.close();
```

### Multiple Pages

```typescript
const browser = await connect({ provider: 'browserbase', apiKey });

const page1 = await browser.page('search');
const page2 = await browser.page('checkout');

await page1.goto('https://example.com/search');
await page2.goto('https://example.com/cart');

// Work with both pages
await page1.fill('#query', 'laptops');
await page2.click('#proceed');

await browser.close();
```

### Direct CDP Access

```typescript
import { connect, getBrowserWebSocketUrl } from 'browser-pilot';

const browser = await connect({
  provider: 'generic',
  wsUrl: await getBrowserWebSocketUrl(),
});
const cdp = browser.cdpClient;

// Emulate mobile device
await cdp.send('Emulation.setDeviceMetricsOverride', {
  width: 375,
  height: 812,
  deviceScaleFactor: 3,
  mobile: true,
});

// Set geolocation
await cdp.send('Emulation.setGeolocationOverride', {
  latitude: 37.7749,
  longitude: -122.4194,
  accuracy: 100,
});

// Listen to CDP events
cdp.on('Network.requestWillBeSent', (params) => {
  console.log('Request:', params.request.url);
});

const page = await browser.page();
await page.goto('https://example.com');

await browser.close();
```
