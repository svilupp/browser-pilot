import type { Page } from '../browser/page.ts';
import type { CDPClient, CDPSendOptions } from '../cdp/client.ts';
import { redactRecordingURL } from '../recording/redaction.ts';
import { now as clockNow } from '../runtime/clock.ts';
import { isHttpMethod, readString } from '../utils/strings.ts';
import type { ObservationFailure, ObservationPageError } from './types.ts';

const MAX_REQUESTS = 256;
const MAX_FAILURES = 5;
const MAX_PAGE_ERRORS = 3;

export interface NetworkFrame {
  sessionId?: string;
  frameId?: string;
}

interface Request extends NetworkFrame {
  url: string;
  method: string;
  loaderId?: string;
  status?: number;
  finished?: boolean;
  failed?: boolean;
  incomplete?: boolean;
}

interface Response {
  url: string;
  method: string;
  status: number;
}

function safeOrigin(url: string): string | undefined {
  try {
    const redacted = new URL(redactRecordingURL(url));
    return redacted.origin === 'null' ? undefined : redacted.origin.slice(0, 200);
  } catch {
    return undefined;
  }
}

/** Started requests and diagnostics for one attempt. Only complete correlations can match. */
export class NetworkWindow {
  private readonly requests = new Set<Request>();
  private readonly pageErrors: ObservationPageError[] = [];
  private pageErrorCount = 0;
  private overflow = false;
  private missingEvents = false;
  started = false;

  constructor(private readonly frame?: NetworkFrame) {}

  arm(): void {
    this.started = true;
  }

  get incomplete(): boolean {
    if (this.overflow || this.missingEvents || (this.frame && !this.frame.frameId)) return true;
    for (const request of this.requests) {
      if (request.incomplete) return true;
    }
    return false;
  }

  private accepts({ sessionId, frameId }: NetworkFrame): boolean {
    return (
      this.started &&
      (!this.frame ||
        (this.frame.sessionId === sessionId &&
          this.frame.frameId !== undefined &&
          (frameId === this.frame.frameId || frameId === undefined)))
    );
  }

  add(request: Request, redirectFrom?: Request): void {
    if (!this.accepts(request) || (redirectFrom && !this.requests.has(redirectFrom))) return;
    if (this.requests.size >= MAX_REQUESTS) {
      this.overflow = true;
      return;
    }
    this.requests.add(request);
  }

  markMissing(frame: NetworkFrame): void {
    if (this.accepts(frame)) this.missingEvents = true;
  }

  markOverflow(frame: NetworkFrame): void {
    if (this.accepts(frame)) this.overflow = true;
  }

  addError(frame: NetworkFrame, url: string): void {
    if (!this.accepts(frame)) return;
    this.pageErrorCount++;
    if (this.pageErrors.length >= MAX_PAGE_ERRORS) return;
    this.pageErrors.push({ kind: 'exception', origin: safeOrigin(url) });
  }

  getResponses(includeHttpErrors = false): Response[] {
    const responses: Response[] = [];
    for (const request of this.requests) {
      if (
        !request.incomplete &&
        request.status !== undefined &&
        ((request.finished && !request.failed) || (includeHttpErrors && request.status >= 400))
      ) {
        responses.push({ url: request.url, method: request.method, status: request.status });
      }
    }
    return responses;
  }

  hasPending(matches: (request: { url: string; method: string }) => boolean): boolean {
    for (const request of this.requests) {
      if (!request.finished && matches(request)) return true;
    }
    return false;
  }

  diagnostics() {
    let pendingRequests = 0;
    let failedRequests = 0;
    const failures: ObservationFailure[] = [];
    for (const request of this.requests) {
      if (!request.finished) pendingRequests++;
      if (!request.failed && (request.status ?? 0) < 400) continue;
      failedRequests++;
      if (failures.length < MAX_FAILURES) {
        failures.push({
          kind: request.failed ? 'network' : 'http',
          origin: safeOrigin(request.url),
          status: request.status,
          method: request.method.slice(0, 32),
        });
      }
    }
    return {
      incomplete: this.incomplete,
      overflow: this.overflow,
      pendingRequests,
      failedRequests,
      failures,
      pageErrorCount: this.pageErrorCount,
      pageErrors: [...this.pageErrors],
    };
  }
}

type EventHandler = Parameters<CDPClient['onAny']>[0];
export const clientNetwork = new WeakMap<CDPClient, NetworkResponseTracker>();
const EVENTS = [
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Runtime.exceptionThrown',
] as const;

/** Page-lifetime request accounting, shared by idle waits and observation windows. */
export class NetworkResponseTracker {
  private readonly requests = new Map<string, Request>();
  private readonly windows = new Set<NetworkWindow>();
  private history?: NetworkWindow;
  private unsubscribe?: () => void;
  private lostActiveRequests = false;
  private lastActivity = 0;

  get activity() {
    return {
      pendingRequests: this.requests.size,
      lastActivity: this.lastActivity,
      incomplete: this.lostActiveRequests,
    };
  }

  start(
    cdp: CDPClient,
    ownsChildSession?: (sessionId: string) => boolean,
    frameForContext?: (sessionId: string | undefined, contextId: number) => string | undefined
  ): void {
    if (this.unsubscribe) return;
    if (ownsChildSession) clientNetwork.set(cdp, this);
    else this.reset();
    const handle: EventHandler = (event, params, sessionId) => {
      if (sessionId !== cdp.sessionId && !(sessionId && ownsChildSession?.(sessionId))) return;
      if (event === 'Runtime.exceptionThrown') {
        const details = params['exceptionDetails'] as
          | {
              executionContextId?: number;
              url?: string;
            }
          | undefined;
        if (!details) return;
        const frameId =
          details.executionContextId === undefined
            ? undefined
            : frameForContext?.(sessionId, details.executionContextId);
        for (const window of this.windows) {
          window.addError({ sessionId, frameId }, details.url ?? '');
        }
      } else if (event.startsWith('Network.')) {
        this.record(event, params, sessionId);
      }
    };
    if (typeof cdp.onAny === 'function' && typeof cdp.offAny === 'function') {
      cdp.onAny(handle);
      this.unsubscribe = () => cdp.offAny(handle);
    } else {
      const handlers = EVENTS.map((event) => ({
        event,
        handler: (params: Record<string, unknown>) => handle(event, params, cdp.sessionId),
      }));
      for (const { event, handler } of handlers) cdp.on(event, handler);
      this.unsubscribe = () => {
        for (const { event, handler } of handlers) cdp.off(event, handler);
      };
    }
  }

  stop(cdp: CDPClient): void {
    if (clientNetwork.get(cdp) === this) clientNetwork.delete(cdp);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.requests.clear();
    this.windows.clear();
    this.lostActiveRequests = false;
  }

  open(frame?: NetworkFrame): NetworkWindow {
    const window = new NetworkWindow(frame);
    this.windows.add(window);
    return window;
  }

  close(window: NetworkWindow): void {
    this.windows.delete(window);
  }

  detach(sessionId: string): void {
    for (const [key, request] of this.requests) {
      if (request.sessionId !== sessionId) continue;
      request.finished = request.failed = request.incomplete = true;
      this.requests.delete(key);
      this.lastActivity = clockNow();
    }
    this.markMissing({ sessionId });
  }

  getResponses(): Array<{ url: string; status: number; method?: string }> {
    return this.history?.getResponses() ?? [];
  }

  reset(): void {
    if (this.history) this.close(this.history);
    this.history = this.open();
    this.history.arm();
  }

  private markMissing(frame: NetworkFrame): void {
    for (const window of this.windows) window.markMissing(frame);
  }

  private record(event: string, params: Record<string, unknown>, sessionId?: string): void {
    if (
      event !== 'Network.requestWillBeSent' &&
      event !== 'Network.responseReceived' &&
      event !== 'Network.loadingFinished' &&
      event !== 'Network.loadingFailed'
    )
      return;
    const requestId = readString(params['requestId']);
    const frame = { sessionId, frameId: readString(params['frameId']) };
    if (!requestId) {
      this.markMissing(frame);
      return;
    }
    const key = JSON.stringify([sessionId, requestId]);
    const current = this.requests.get(key);
    this.lastActivity = clockNow();

    if (event === 'Network.requestWillBeSent') {
      const start = params['request'] as { url?: string; method?: string } | undefined;
      const url = readString(start?.url);
      const method = readString(start?.method)?.toUpperCase();
      const redirect = params['redirectResponse'];
      if (current) {
        this.recordResponse(current, redirect);
        current.finished = true;
      }
      if (!url || !isHttpMethod(method)) {
        this.markMissing(frame);
        this.lostActiveRequests = true;
        this.requests.delete(key);
        return;
      }
      if (!current && this.requests.size >= MAX_REQUESTS) {
        for (const window of this.windows) window.markOverflow(frame);
        this.lostActiveRequests = true;
        return;
      }
      const request: Request = {
        ...frame,
        url,
        method,
        loaderId: readString(params['loaderId']),
        incomplete: !frame.frameId || (current?.incomplete ?? false),
      };
      this.requests.set(key, request);
      // A redirect from an unseen request might belong to an earlier action.
      if (!current && redirect) this.markMissing(frame);
      else for (const window of this.windows) window.add(request, current);
      return;
    }

    if (!current) {
      if (event === 'Network.responseReceived') this.markMissing(frame);
      return;
    }
    if (event === 'Network.responseReceived') {
      if (
        (frame.frameId && frame.frameId !== current.frameId) ||
        (current.loaderId && params['loaderId'] && params['loaderId'] !== current.loaderId)
      ) {
        current.incomplete = true;
      }
      this.recordResponse(current, params['response']);
      return;
    }
    this.requests.delete(key);
    current.finished = true;
    current.failed = event === 'Network.loadingFailed';
    if (!current.failed && current.status === undefined) current.incomplete = true;
  }

  private recordResponse(request: Request, value: unknown): void {
    const response = value as { url?: string; status?: number } | undefined;
    if (
      response?.url !== request.url ||
      !Number.isFinite(response.status) ||
      (request.status !== undefined && request.status !== response.status)
    ) {
      request.incomplete = true;
      return;
    }
    request.status = response.status;
  }
}

export const pageObservation = new WeakMap<
  Page,
  {
    tracker: NetworkResponseTracker;
    frame: () => NetworkFrame;
    evaluate: <T>(expression: string, options?: CDPSendOptions) => Promise<T>;
  }
>();
