import { REDACTED_VALUE } from '../recording/redaction.ts';
import { reportDiagnostic } from '../trace/tracer.ts';
/**
 * CDP Client implementation
 * Handles command/response correlation and event subscription
 */

import {
  decodeObject,
  isRecord,
  jsonNumber,
  jsonRecord,
  jsonString,
  optionalJson,
} from '../utils/json.ts';
import {
  CDPError,
  type CDPErrorData,
  type CDPEvent,
  type CDPRequest,
  type CDPResponse,
  type TargetInfo,
} from './protocol.ts';
import { decodeRuntimeResult } from './runtime-result.ts';
import { createTransport, type TransportOptions } from './transport.ts';

export const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 30_000;

/**
 * Payload delivered to `onTargetAttached` subscribers when a flat session is
 * attached (via auto-attach or an explicit `Target.attachToTarget`).
 * `sessionId` is the id of the NEWLY attached session — use it as the target
 * for subsequent `send(..., sessionId)` / `onSessionEvent(sessionId, ...)`.
 */
export interface TargetAttachedInfo {
  /** The flat session id of the newly attached target. */
  sessionId: string;
  /** Metadata about the attached target (frame/iframe/worker, url, etc.). */
  targetInfo: TargetInfo;
  /** True when the target is paused on start (waitForDebuggerOnStart). */
  waitingForDebugger: boolean;
}

export interface CDPClientOptions extends TransportOptions {
  transportFactory?: import('./transport.ts').TransportFactory;
  /** Default command budget after the connection handshake (defaults to timeout). */
  commandTimeout?: number;
  /** Enable debug logging */
  debug?: boolean;
}

/** Per-call options for {@link CDPClient.send}. */
export interface CDPSendOptions {
  signal?: AbortSignal;
  /**
   * Override the client-wide timeout (ms) for THIS call only. Use a short value
   * for probes that must not hang if the renderer is blocked (e.g. a frozen
   * print preview stalling every CDP call for the full default 30s).
   */
  timeout?: number;
}

export interface CDPClient {
  /** Send a CDP command and wait for response */
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string | null,
    options?: CDPSendOptions
  ): Promise<T>;

  /**
   * Subscribe to a CDP event on the DEFAULT session.
   *
   * Back-compat scope: a handler registered here fires for an event when the
   * event has NO sessionId (browser-level) OR its sessionId equals the current
   * default session (`currentSessionId`, i.e. the value returned by `sessionId`
   * / set by `attachToTarget` / `setSessionId`). Events belonging to other flat
   * sessions (e.g. OOPIF child sessions) are NOT delivered here — subscribe to
   * those with `onSessionEvent`. In the single-session world this is identical
   * to the previous "fire for every event" behavior.
   */
  on(event: string, handler: (params: Record<string, unknown>) => void): void;

  /** Unsubscribe from a default-session CDP event (pair of `on`). */
  off(event: string, handler: (params: Record<string, unknown>) => void): void;

  /**
   * Subscribe to a CDP event scoped to a SPECIFIC flat session. The handler
   * fires only for events whose sessionId matches `sessionId`. This is the
   * entry point for consuming events from OOPIF child sessions.
   * @returns an unsubscribe function.
   */
  onSessionEvent(
    sessionId: string,
    event: string,
    handler: (params: Record<string, unknown>) => void
  ): () => void;

  /**
   * Subscribe to ALL events (firehose, for debugging/logging). Fires for every
   * event on every session; the third argument is the event's sessionId (or
   * `undefined` for browser-level events).
   */
  onAny(
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void
  ): void;

  /** Unsubscribe from the all-event firehose (pair of `onAny`). */
  offAny(
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void
  ): void;

  /**
   * Subscribe to `Target.attachedToTarget` for newly attached flat sessions
   * (produced by `setAutoAttach` or explicit attaches). Use the `sessionId` in
   * the payload to drive the new session.
   * @returns an unsubscribe function.
   */
  onTargetAttached(handler: (info: TargetAttachedInfo) => void): () => void;

  /** Close the CDP connection */
  close(): Promise<void>;

  /** Attach to a target and return session ID */
  attachToTarget(targetId: string): Promise<string>;

  /**
   * Enable flat auto-attach so that child targets (e.g. cross-origin iframes /
   * OOPIFs) automatically attach as new flat sessions and pause on start
   * (`waitForDebuggerOnStart: true`, released via `runIfWaitingForDebugger`).
   * The target session defaults to the current default session; pass
   * `{ sessionId: null }` to configure it browser-level, or a specific session
   * id to configure a particular (e.g. child) session for nested auto-attach.
   */
  setAutoAttach(opts?: { sessionId?: string | null }): Promise<void>;

  /**
   * Release a session that is paused on start (from auto-attach's
   * `waitForDebuggerOnStart`) so it resumes executing.
   */
  runIfWaitingForDebugger(sessionId: string): Promise<void>;

  /**
   * Live set of flat session ids currently attached, maintained from
   * `Target.attachedToTarget` / `Target.detachedFromTarget` (and explicit
   * `attachToTarget` calls). Read-only view.
   */
  readonly sessions: ReadonlySet<string>;

  /** True if `sessionId` is currently in the live-session registry. */
  hasSession(sessionId: string): boolean;

  /** Get the current session ID (after attaching to target) */
  readonly sessionId: string | undefined;

  /** Override the current session ID when reusing an existing attached target */
  setSessionId(sessionId: string | undefined): void;

  /** Check if connection is open */
  readonly isConnected: boolean;
}

interface PendingRequest {
  cleanup?: () => void;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  sessionId?: string;
  timer: ReturnType<typeof setTimeout>;
}

type EventHandler = (params: Record<string, unknown>) => void;
type AnyEventHandler = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string
) => void;
type TargetAttachedHandler = (info: TargetAttachedInfo) => void;

/** Fields whose whole value is, or can contain, a credential. */
const SECRET_FIELDS = new Set([
  'binaryResponseHeaders',
  'cookieLine',
  'headersText',
  'password',
  'postData',
  'postDataEntries',
  'requestHeadersText',
  'username',
]);

const HEADER_FIELDS = new Set(['headers', 'requestHeaders', 'responseHeaders']);

/**
 * Headers logged with their value. All others are masked: a caller can put a
 * secret in any custom header, and Chrome echoes it back in network events.
 */
const LOGGED_HEADERS = new Set(
  `:authority :method :path :scheme :status accept accept-charset accept-encoding accept-language
  accept-ranges access-control-allow-credentials access-control-allow-headers
  access-control-allow-methods access-control-allow-origin access-control-expose-headers
  access-control-max-age access-control-request-headers access-control-request-method age allow
  alt-svc cache-control connection content-disposition content-encoding content-language
  content-length content-location content-range content-security-policy content-type
  cross-origin-embedder-policy cross-origin-opener-policy cross-origin-resource-policy date etag
  expires host if-match if-modified-since if-none-match if-range if-unmodified-since last-modified
  location origin pragma priority range referer referrer-policy retry-after sec-ch-ua
  sec-ch-ua-mobile sec-ch-ua-platform sec-fetch-dest sec-fetch-mode sec-fetch-site sec-fetch-user
  sec-websocket-extensions sec-websocket-version server server-timing strict-transport-security
  transfer-encoding upgrade upgrade-insecure-requests user-agent vary via www-authenticate
  x-content-type-options x-frame-options`.split(/\s+/)
);

/** Up to the last literal "@" of a URL, or the encoded "@" of a URL-encoded URL. */
const URL_USERINFO =
  /(\/\/)[^\s/?#"<>]+(@)|(%2f%2f)(?:(?!%2f|%3f|%23)[^\s/?#@"'`<>]){1,512}?(@|%40)/gi;
/** A query or fragment parameter name, also inside a URL-encoded URL. */
const URL_PARAM_NAME = /(?:[?&#]|%3f|%26|%23)([^=&#?\s"'`<>\\]{1,200}?)(?:=|%3d)/gi;
const URL_PARAM_VALUE = /[^&#\s"'`<>\\]*/y;
const SECRET_PARAM =
  /token|secret|passw(or)?d|pwd|credential|signature|jwt|assertion|authorization|auth(?!or)|key|^(sig|code|sid|session([-_]?id)?|ticket)$/i;

function isSecretParam(name: string): boolean {
  try {
    // The match can start before an encoded "?" or "&" inside the name.
    return SECRET_PARAM.test(decodeURIComponent(name).split(/[?&#]/).pop()!);
  } catch {
    return SECRET_PARAM.test(name);
  }
}

function redactUrlSecrets(text: string): string {
  let out = '';
  let copied = 0;
  for (const match of text.matchAll(URL_PARAM_NAME)) {
    const valueStart = match.index + match[0].length;
    if (match.index < copied || !isSecretParam(match[1]!)) continue;
    URL_PARAM_VALUE.lastIndex = valueStart;
    URL_PARAM_VALUE.exec(text);
    out += text.slice(copied, valueStart) + REDACTED_VALUE;
    copied = URL_PARAM_VALUE.lastIndex;
  }
  return (out + text.slice(copied)).replace(URL_USERINFO, `$1$3${REDACTED_VALUE}$2$4`);
}

function redactHeader(name: unknown, value: unknown, maskAll: boolean): unknown {
  return !maskAll && typeof name === 'string' && LOGGED_HEADERS.has(name.toLowerCase())
    ? redactValue(value)
    : REDACTED_VALUE;
}

/** CDP sends headers as a name-to-value record or as `{ name, value }` entries. */
function redactHeaders(headers: unknown, maskAll: boolean): unknown {
  if (Array.isArray(headers)) {
    return headers.map((entry: unknown) =>
      isRecord(entry) && 'value' in entry
        ? { ...entry, value: redactHeader(entry['name'], entry['value'], maskAll) }
        : redactValue(entry)
    );
  }
  if (!isRecord(headers)) return redactValue(headers);
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, redactHeader(name, value, maskAll)])
  );
}

function redactCookie(cookie: unknown): unknown {
  const out = redactValue(cookie);
  return isRecord(out) && 'value' in out ? { ...out, value: REDACTED_VALUE } : out;
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactUrlSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (SECRET_FIELDS.has(key)) return [key, REDACTED_VALUE];
      if (HEADER_FIELDS.has(key)) return [key, redactHeaders(field, false)];
      if (key === 'cookie') return [key, redactCookie(field)];
      if (key === 'cookies' && Array.isArray(field)) return [key, field.map(redactCookie)];
      return [key, redactValue(field)];
    })
  );
}

function maskText(text: unknown): unknown {
  return typeof text === 'string' ? `[REDACTED: ${text.length} characters]` : text;
}

/** Mask every string in a script value, or only those in its `value` fields. */
function maskStrings(value: unknown, onlyValueFields = false): unknown {
  if (Array.isArray(value)) return value.map((item) => maskStrings(item, onlyValueFields));
  if (!isRecord(value)) return onlyValueFields ? value : maskText(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      maskStrings(field, onlyValueFields && key !== 'value'),
    ])
  );
}

/** Mask each field that identifies a typed character. Named keys such as Enter stay. */
function redactKeyEvent(params: Record<string, unknown>): Record<string, unknown> {
  const named = typeof params['key'] === 'string' && /^[a-z][a-z0-9]+$/i.test(params['key']);
  return Object.fromEntries(
    Object.entries(params).map(([field, value]) => {
      if (field === 'text' || field === 'unmodifiedText') return [field, maskText(value)];
      if (named) return [field, value];
      if (field === 'key') return [field, maskText(value)];
      return [
        field,
        /^(code|keyIdentifier|.*VirtualKeyCode)$/.test(field) ? REDACTED_VALUE : value,
      ];
    })
  );
}

/**
 * Copy a parsed CDP message for a debug log or trace file with credentials
 * masked: cookies, header values, request bodies, HTTP auth and secrets in URLs.
 * Typed text, script arguments and field values read back by a script are
 * masked to their length. For a reply, pass the method of its request.
 * Page content, script source (with any values written into it) and WebSocket frames are only checked for URL secrets.
 */
export function redactCdpMessage(
  message: Record<string, unknown>,
  requestMethod?: string
): Record<string, unknown> {
  const out = redactValue(message) as Record<string, unknown>;
  const params = message['params'];
  if (isRecord(params)) {
    if (message['method'] === 'Network.setExtraHTTPHeaders') {
      out['params'] = { ...params, headers: redactHeaders(params['headers'], true) };
    } else if (message['method'] === 'Network.setCookie') {
      out['params'] = redactCookie(params);
    } else if (message['method'] === 'Input.insertText') {
      out['params'] = {
        ...(out['params'] as Record<string, unknown>),
        text: maskText(params['text']),
      };
    } else if (message['method'] === 'Input.dispatchKeyEvent') {
      out['params'] = redactKeyEvent(out['params'] as Record<string, unknown>);
    } else if (message['method'] === 'Runtime.bindingCalled') {
      // Recorder scripts report typed values this way.
      out['params'] = {
        ...(out['params'] as Record<string, unknown>),
        payload: maskText(params['payload']),
      };
    } else if (message['method'] === 'Runtime.callFunctionOn') {
      const call = out['params'] as Record<string, unknown>;
      if (Array.isArray(call['arguments'])) {
        call['arguments'] = call['arguments'].map((arg: unknown) => maskStrings(arg, true));
      }
    }
  }
  const reply = out['result'];
  const returned = isRecord(reply) ? reply['result'] : undefined;
  if (isRecord(reply) && isRecord(returned) && 'value' in returned) {
    // A string returned to an expression is page content; any other may be a field value.
    const { value } = returned;
    const isField = typeof value === 'string' && requestMethod !== 'Runtime.evaluate';
    out['result'] = { ...reply, result: { ...returned, value: maskStrings(value, !isField) } };
  }
  return out;
}

/**
 * Create a CDP client from an already-connected transport.
 * Used by the daemon fast-path (Unix socket transport).
 */
export function createCDPClientFromTransport(
  transport: import('./transport.ts').Transport,
  options: CDPClientOptions = {}
): CDPClient {
  return buildCDPClient(transport, options);
}

/**
 * Create a new CDP client connected to the given WebSocket URL
 */
export async function createCDPClient(
  wsUrl: string,
  options: CDPClientOptions = {}
): Promise<CDPClient> {
  const { timeout = 30000 } = options;

  const transport = await (options.transportFactory ?? createTransport)(wsUrl, {
    timeout,
    headers: options.headers,
    signal: options.signal,
  });
  return buildCDPClient(transport, options);
}

/**
 * Internal: build a CDPClient from a Transport instance.
 */
function buildCDPClient(
  transport: import('./transport.ts').Transport,
  options: CDPClientOptions = {}
): CDPClient {
  const { debug = false } = options;
  const timeout = options.commandTimeout ?? options.timeout ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;

  let messageId = 0;
  let currentSessionId: string | undefined;
  let connected = true;
  let failure: Error | undefined;

  const pending = new Map<number, PendingRequest>();
  // Legacy, default-session-scoped handlers keyed by event method.
  const eventHandlers = new Map<string, Set<EventHandler>>();
  // Session-scoped handlers: sessionId -> method -> handlers.
  const sessionEventHandlers = new Map<string, Map<string, Set<EventHandler>>>();
  const anyEventHandlers = new Set<AnyEventHandler>();
  const targetAttachedHandlers = new Set<TargetAttachedHandler>();
  // Live registry of attached flat session ids (auto-attach + explicit attach).
  const liveSessions = new Set<string>();
  const sessionTargets = new Map<string, string>();

  const rejectPending = (error: Error, matches: (request: PendingRequest) => boolean) => {
    for (const [id, request] of pending) {
      if (!matches(request)) continue;
      pending.delete(id);
      clearTimeout(request.timer);
      request.cleanup?.();
      request.reject(error);
    }
  };

  const endSession = (sessionId: string | undefined, reason: 'detached' | 'crashed') => {
    if (sessionId !== undefined) {
      liveSessions.delete(sessionId);
      sessionTargets.delete(sessionId);
      sessionEventHandlers.delete(sessionId);
    }
    const error = new Error(`CDP session ${reason}; outcome unknown`);
    rejectPending(error, (request) => request.sessionId === sessionId);
  };

  // A message that cannot be parsed cannot be redacted, so log only its size.
  const reportUnreadable = (problem: string, raw: string) => {
    if (debug) reportDiagnostic('error', 'cdp', `[CDP] ${problem} (${raw.length} characters)`);
  };

  const failConnection = (error: Error) => {
    failure = error;
    connected = false;
    rejectPending(error, () => true);
    void transport.close().catch(() => {});
    if (debug)
      reportDiagnostic('error', 'cdp', '[CDP] Transport error:', redactUrlSecrets(error.message));
  };

  // Handle incoming messages
  transport.onMessage((raw: string) => {
    if (failure) return;
    let msg: CDPResponse | CDPEvent;
    let parsed: unknown;

    try {
      parsed = JSON.parse(raw);
    } catch {
      // The stream is corrupt, so any reply may be lost. Never include the
      // message or the parser error: both can quote secrets.
      failConnection(new Error('CDP connection failed: received a message that is not valid JSON'));
      return;
    }

    try {
      if (!isRecord(parsed)) {
        reportUnreadable('Ignoring non-object message', raw);
        return;
      }
      if ('id' in parsed && typeof parsed['id'] === 'number') {
        msg = {
          ...parsed,
          ...decodeObject(parsed, {
            id: jsonNumber,
            result: (value) => value,
            error: optionalJson((value) =>
              decodeObject(value, {
                code: jsonNumber,
                message: jsonString,
                data: optionalJson(jsonString),
              })
            ),
            sessionId: optionalJson(jsonString),
          }),
        };
      } else if ('method' in parsed && typeof parsed['method'] === 'string') {
        msg = {
          ...parsed,
          ...decodeObject(parsed, {
            method: jsonString,
            params: optionalJson(jsonRecord),
            sessionId: optionalJson(jsonString),
          }),
        };
      } else {
        reportUnreadable('Ignoring invalid message shape', raw);
        return;
      }
    } catch {
      reportUnreadable('Failed to parse message', raw);
      return;
    }

    if (debug) {
      const redacted = redactCdpMessage(
        { ...msg },
        'id' in msg ? pending.get(msg.id)?.method : undefined
      );
      reportDiagnostic(
        'debug',
        'cdp',
        '[CDP] <--',
        JSON.stringify(redacted, null, 2).slice(0, 500)
      );
    }

    // Response to a command (has id)
    if ('id' in msg && typeof msg.id === 'number') {
      const response = msg;
      const request = pending.get(response.id);

      if (request) {
        pending.delete(response.id);
        clearTimeout(request.timer);
        request.cleanup?.();

        if (response.error) {
          const error: CDPErrorData =
            typeof response.error === 'string'
              ? { code: -32000, message: response.error }
              : response.error;
          request.reject(new CDPError(error));
        } else {
          if (
            request.method === 'Runtime.evaluate' ||
            request.method === 'Runtime.callFunctionOn'
          ) {
            try {
              decodeRuntimeResult(response.result);
            } catch (error) {
              request.reject(error as Error);
              return;
            }
          }
          request.resolve(response.result);
        }
      }
      return;
    }

    // Event (has method but no id)
    if ('method' in msg) {
      const event = msg;
      const params = event.params ?? {};
      // The session the event belongs to (undefined = browser-level / default).
      const eventSessionId = event.sessionId;
      // A session can receive its own final Inspector event before its scoped
      // subscribers are discarded.
      const sessionHandlers =
        eventSessionId === undefined
          ? undefined
          : sessionEventHandlers.get(eventSessionId)?.get(event.method);

      // Internal target lifecycle: keep the live-session registry accurate and
      // notify onTargetAttached subscribers. Handled independently of routing so
      // nested attaches (whose message-level sessionId is the PARENT) are still
      // tracked; the new session's id lives in params.sessionId.
      if (event.method === 'Target.attachedToTarget') {
        const attachedSessionId = params['sessionId'];
        if (typeof attachedSessionId === 'string') {
          liveSessions.add(attachedSessionId);
          const targetId = (params['targetInfo'] as TargetInfo | undefined)?.targetId;
          if (typeof targetId === 'string') sessionTargets.set(attachedSessionId, targetId);
          if (targetAttachedHandlers.size > 0) {
            const info: TargetAttachedInfo = {
              sessionId: attachedSessionId,
              targetInfo: params['targetInfo'] as TargetInfo,
              waitingForDebugger: params['waitingForDebugger'] === true,
            };
            for (const handler of targetAttachedHandlers) {
              try {
                handler(info);
              } catch (e) {
                if (debug)
                  reportDiagnostic('error', 'cdp', '[CDP] Error in onTargetAttached handler:', e);
              }
            }
          }
        }
      } else if (event.method === 'Target.detachedFromTarget') {
        const detachedSessionId = params['sessionId'];
        if (typeof detachedSessionId === 'string') {
          endSession(detachedSessionId, 'detached');
        }
      } else if (event.method === 'Inspector.detached') {
        endSession(eventSessionId, 'detached');
      } else if (event.method === 'Inspector.targetCrashed') {
        endSession(eventSessionId, 'crashed');
      } else if (event.method === 'Target.targetCrashed') {
        for (const [sessionId, targetId] of sessionTargets) {
          if (params['targetId'] === targetId) endSession(sessionId, 'crashed');
        }
      }

      // Firehose (debugging/logging): every event on every session, now with
      // the originating sessionId.
      for (const handler of anyEventHandlers) {
        try {
          handler(event.method, params, eventSessionId);
        } catch (e) {
          if (debug) reportDiagnostic('error', 'cdp', '[CDP] Error in any-event handler:', e);
        }
      }

      // Session-scoped subscribers (onSessionEvent): only when the event carries
      // a sessionId that someone is listening on.
      if (sessionHandlers) {
        for (const handler of sessionHandlers) {
          try {
            handler(params);
          } catch (e) {
            if (debug)
              reportDiagnostic(
                'error',
                'cdp',
                `[CDP] Error in session handler for ${eventSessionId}/${event.method}:`,
                e
              );
          }
        }
      }

      // Legacy default-session handlers (on): back-compat scope = events with no
      // sessionId (browser-level) OR belonging to the current default session.
      // This keeps single-session behavior identical while preventing child
      // (OOPIF) session events from leaking into main-page handlers.
      if (eventSessionId === undefined || eventSessionId === currentSessionId) {
        const handlers = eventHandlers.get(event.method);
        if (handlers) {
          for (const handler of handlers) {
            try {
              handler(params);
            } catch (e) {
              if (debug)
                reportDiagnostic('error', 'cdp', `[CDP] Error in handler for ${event.method}:`, e);
            }
          }
        }
      }
    }
  });

  transport.onClose(() => {
    connected = false;

    // Reject all pending requests
    rejectPending(new Error('WebSocket connection closed'), () => true);
  });

  transport.onError(failConnection);

  const client: CDPClient = {
    async send<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string | null,
      options?: CDPSendOptions
    ): Promise<T> {
      if (!connected) {
        throw new Error(`CDP client is not connected${failure ? `: ${failure.message}` : ''}`);
      }

      const effectiveTimeout = options?.timeout ?? timeout;

      const id = ++messageId;
      const effectiveSessionId = sessionId === null ? undefined : (sessionId ?? currentSessionId);

      const request: CDPRequest = { id, method };
      if (params !== undefined) {
        request.params = params;
      }
      if (effectiveSessionId !== undefined) {
        request.sessionId = effectiveSessionId;
      }

      const message = JSON.stringify(request);

      if (debug) {
        const redacted = redactCdpMessage({ ...request });
        reportDiagnostic('debug', 'cdp', '[CDP] -->', JSON.stringify(redacted).slice(0, 500));
      }

      if (options?.signal?.aborted || effectiveTimeout <= 0)
        throw Object.assign(
          new Error('CDP command cancelled or deadline exceeded before dispatch'),
          { dispatchState: 'not_dispatched' }
        );
      return new Promise<T>((resolve, reject) => {
        const cleanup = () => options?.signal?.removeEventListener('abort', onAbort);
        const onAbort = () => {
          pending.delete(id);
          clearTimeout(timer);
          cleanup();
          reject(
            Object.assign(new Error('CDP command cancelled after dispatch; outcome unknown'), {
              dispatchState: 'unknown',
            })
          );
        };
        const timer = setTimeout(() => {
          pending.delete(id);
          cleanup();
          reject(
            Object.assign(
              new Error(
                `CDP command ${method} timed out after ${effectiveTimeout}ms; outcome unknown`
              ),
              { dispatchState: 'unknown' }
            )
          );
        }, effectiveTimeout);

        pending.set(id, {
          resolve: resolve as (result: unknown) => void,
          reject,
          method,
          sessionId: effectiveSessionId,
          timer,
          cleanup,
        });
        options?.signal?.addEventListener('abort', onAbort, { once: true });

        try {
          transport.send(message, { timeoutMs: effectiveTimeout });
        } catch (e) {
          pending.delete(id);
          clearTimeout(timer);
          cleanup();
          reject(e);
        }
      });
    },

    on(event: string, handler: EventHandler) {
      let handlers = eventHandlers.get(event);
      if (!handlers) {
        handlers = new Set();
        eventHandlers.set(event, handlers);
      }
      handlers.add(handler);
    },

    off(event: string, handler: EventHandler) {
      const handlers = eventHandlers.get(event);
      if (handlers) {
        handlers.delete(handler);
        if (handlers.size === 0) {
          eventHandlers.delete(event);
        }
      }
    },

    onSessionEvent(sessionId: string, event: string, handler: EventHandler): () => void {
      let methodMap = sessionEventHandlers.get(sessionId);
      if (!methodMap) {
        methodMap = new Map();
        sessionEventHandlers.set(sessionId, methodMap);
      }
      let handlers = methodMap.get(event);
      if (!handlers) {
        handlers = new Set();
        methodMap.set(event, handlers);
      }
      handlers.add(handler);

      return () => {
        const map = sessionEventHandlers.get(sessionId);
        const set = map?.get(event);
        if (!set) return;
        set.delete(handler);
        if (set.size === 0) map?.delete(event);
        if (map && map.size === 0) sessionEventHandlers.delete(sessionId);
      };
    },

    onAny(handler: AnyEventHandler) {
      anyEventHandlers.add(handler);
    },

    offAny(handler: AnyEventHandler) {
      anyEventHandlers.delete(handler);
    },

    onTargetAttached(handler: TargetAttachedHandler): () => void {
      targetAttachedHandlers.add(handler);
      return () => {
        targetAttachedHandlers.delete(handler);
      };
    },

    async close() {
      connected = false;
      await transport.close();
    },

    async attachToTarget(targetId: string): Promise<string> {
      // Target attachment is a browser-level operation. Inheriting the
      // mutable default page session nests the new target beneath that page;
      // detaching the parent then tears down the supposedly independent tab.
      // A flat browser-level attach also works for OOPIF and popup target IDs.
      const result = await this.send<{ sessionId: string }>(
        'Target.attachToTarget',
        { targetId, flatten: true },
        null
      );
      currentSessionId = result.sessionId;
      // Register deterministically; a Target.attachedToTarget event may also
      // arrive, but adding to a Set is idempotent.
      liveSessions.add(result.sessionId);
      sessionTargets.set(result.sessionId, targetId);
      return result.sessionId;
    },

    async setAutoAttach(opts?: { sessionId?: string | null }): Promise<void> {
      // Default (no opts) targets the current default session via send()'s
      // sessionId=undefined semantics; an explicit `null` targets browser-level;
      // an explicit id targets that (e.g. child) session for nested auto-attach.
      const target = opts?.sessionId;
      await this.send(
        'Target.setAutoAttach',
        { autoAttach: true, flatten: true, waitForDebuggerOnStart: true },
        target
      );
    },

    async runIfWaitingForDebugger(sessionId: string): Promise<void> {
      await this.send('Runtime.runIfWaitingForDebugger', undefined, sessionId);
    },

    get sessions(): ReadonlySet<string> {
      return liveSessions;
    },

    hasSession(sessionId: string): boolean {
      return liveSessions.has(sessionId);
    },

    get sessionId() {
      return currentSessionId;
    },

    setSessionId(sessionId: string | undefined) {
      currentSessionId = sessionId;
    },

    get isConnected() {
      return connected;
    },
  };

  return client;
}

export { CDPError };
