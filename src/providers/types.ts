/**
 * Provider type definitions
 */

/**
 * Local Chrome release channel used for auto-discovery (generic provider).
 * Defined here (not in `local-discovery.ts`) so portable code can reference
 * the type without pulling Node-only discovery code into its import graph.
 */
export type ChromeChannel = 'stable' | 'beta' | 'dev' | 'canary';

export interface ProviderSession {
  /** WebSocket URL to connect to CDP */
  wsUrl: string;
  /** Ephemeral transport descriptor; never serialize headers or openers. */
  connection?: ProviderConnection;
  /** Lifecycle policy independent of engine identity. */
  lifecycle?: { reconnectable: boolean; ownership: 'owned' | 'borrowed' };
  /** Provider-specific session ID (for resumption) */
  sessionId?: string;
  /** Additional metadata from the provider */
  metadata?: Record<string, unknown>;
  /** Close the provider session. May resolve with release details for providers that support them. */
  close(): Promise<void | ProviderReleaseResult>;
}

/** Outcome of a provider session release/close attempt. */
export interface ProviderReleaseResult {
  /**
   * `released` — confirmed terminal state with the provider.
   * `already_released` — provider reports the session no longer exists (e.g. 404/410).
   * `cleanup_pending` — release was requested/attempted but terminal state was not
   *   confirmed within the deadline, or the request failed (see `error`).
   */
  status: 'released' | 'cleanup_pending' | 'already_released' | 'detached' | 'terminated';
  /** Provider-specific session ID this result pertains to. */
  sessionId: string;
  /** Evidence that this host terminated its connection. */
  localTerminated?: boolean;
  /** Remote allocation identity, when present. */
  allocationId?: string;
  /** Raw provider-reported status at the time of the last check, if known. */
  providerStatus?: string;
  /** Error detail when the release could not be confirmed. */
  error?: string;
}

export interface Provider {
  /** Provider name identifier */
  readonly name: string;
  /** Create a new browser session */
  createSession(options?: CreateSessionOptions): Promise<ProviderSession>;
  /** Resume an existing session by ID */
  resumeSession?(sessionId: string): Promise<ProviderSession>;
  /** Get a sensitive viewer URL for an existing allocation without connecting to CDP. */
  getLiveView?(sessionId: string, options: LiveViewOptions): Promise<LiveView>;
}

/** Viewer scope and permissions for an existing provider session. */
export interface LiveViewOptions {
  /** Exact CDP page target. Required by Cloudflare and Browserbase. */
  targetId?: string;
  /** Defaults to tab. Browser Use only offers a session-wide viewer. */
  mode?: 'tab' | 'full' | 'devtools';
  /** Allow a viewer with control. Otherwise require provider-enforced read-only access. */
  interactive?: boolean;
  /** Requested link lifetime in seconds. Does not extend the browser session. */
  expiresInSeconds?: number;
}

/** A private, provider-hosted browser preview. */
export interface LiveView {
  /** Treat as a credential. Never persist this URL in session metadata or logs. */
  url: string;
  /** Interactive links can grant control to anyone who has the link. */
  access: 'readonly' | 'interactive';
  /** Browser Use returns its session viewer. Other providers support page-specific modes. */
  mode: 'tab' | 'full' | 'devtools' | 'session';
  /** The requested CDP page, absent for a session-wide viewer. */
  targetId?: string;
  /** Link expiry in seconds. For Cloudflare, this is the window to start a viewer connection. */
  expiresInSeconds?: number;
}

export interface CreateSessionOptions {
  /** Viewport width */
  width?: number;
  /** Viewport height */
  height?: number;
  /** Enable recording (if provider supports) */
  recording?: boolean;
  /** Proxy configuration */
  proxy?: ProxyConfig;
  /** Additional provider-specific options */
  [key: string]: unknown;
}

export interface ProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

export interface ConnectOptionsBase {
  /** Provider type */
  provider: ProviderSelector;
  /** API key for hosted providers */
  apiKey?: string;
  /** Project ID (for BrowserBase) */
  projectId?: string;
  /** Direct WebSocket URL (for generic provider) */
  wsUrl?: string;
  /** WebSocket handshake headers (Bun only; use signed URLs in other runtimes). */
  wsHeaders?: Record<string, string>;
  /** Preferred local Chrome channel for auto-discovery (generic provider) */
  channel?: ChromeChannel;
  /** Explicit local Chrome user data dir for auto-discovery (generic provider) */
  userDataDir?: string;
  /** Session creation options */
  session?: CreateSessionOptions;
  /** Enable debug logging */
  debug?: boolean;
  /** Connection timeout in ms */
  timeout?: number;
  /** Proxy country code for Browser Use provider (default: 'uk'). Set null to disable. */
  proxyCountryCode?: string | null;
  /** Browser profile ID for Browser Use provider */
  profileId?: string;
  /** Session timeout in minutes for Browser Use provider (max 240) */
  cloudTimeout?: number;
  /**
   * Pre-created session for trusted in-process use. Its URL may contain credentials
   * and its close callback cannot cross RPC. Skips provider creation. connect()
   * takes ownership and attempts release if connection setup fails.
   */
  providerSession?: ProviderSession;
}

/** Canonical provider identity, independent of engine selection. */
export type ProviderId = 'browserbase' | 'browserless' | 'browser-use' | 'generic' | 'cloudflare';
export type CloudflareEngine = 'chromium' | 'kitesurf';
export type ProviderSelector = ProviderId | 'cloudflare:chromium' | 'cloudflare:kitesurf';
export interface CloudflareChromiumOptions {
  accountId?: string;
  keepAliveMs?: number;
  lab?: boolean;
  recording?: boolean;
  providerSessionId?: string;
  /** Explicitly take responsibility for releasing an attached allocation. */
  takeOwnership?: boolean;
}
export interface CloudflareKitesurfOptions {
  accountId?: string;
  keepAliveMs?: never;
  lab?: never;
  recording?: never;
  providerSessionId?: never;
  takeOwnership?: never;
}
/** Shared selection contract for direct connections and session owners. */
export type ProviderSelection =
  | { provider: 'cloudflare:kitesurf'; cloudflare?: CloudflareKitesurfOptions }
  | {
      provider: Exclude<ProviderSelector, 'cloudflare:kitesurf'>;
      cloudflare?: CloudflareChromiumOptions;
    };
export type ConnectOptions = Omit<ConnectOptionsBase, 'provider'> & ProviderSelection;

export type ProviderConnection =
  | { kind: 'url'; url: string; headers?: Record<string, string> }
  | { kind: 'opener'; open: import('../cdp/transport.ts').TransportFactory };
