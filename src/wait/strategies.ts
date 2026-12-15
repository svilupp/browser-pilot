import { now as clockNow } from '../runtime/clock.ts';
import { randomId } from '../runtime/id.ts';
/**
 * Wait strategy implementations
 */

import { clientNetwork, NetworkResponseTracker } from '../actions/network-tracker.ts';
import { buildSpecialSelectorPredicateExpression } from '../browser/special-selectors.ts';
import type {
  NavigationMilestone,
  NetworkIdleDiagnostics,
  ReadinessDiagnostics,
  ReadyCondition,
  WaitForReadyOptions,
} from '../browser/types.ts';
import { NavigationError } from '../browser/types.ts';
import type { CDPClient, CDPSendOptions } from '../cdp/client.ts';
import {
  DEFAULT_POLL_INTERVAL_MS,
  readWithinDeadline,
  remainingTime,
  sleepWithinDeadline,
} from '../core/budget.ts';
import { CapabilityError } from '../core/ports.ts';

type CDPRead = Pick<CDPClient, 'send'>;

export type WaitState = 'visible' | 'hidden' | 'attached' | 'detached';

export interface WaitOptions {
  /** State to wait for */
  state?: WaitState;
  /** Timeout in milliseconds */
  timeout?: number;
  /** Polling interval in milliseconds */
  pollInterval?: number;
  /** Execution context ID for iframe evaluation */
  contextId?: number;
  /** Skip the remaining wait after a static-page probe, for optional discovery. */
  fastFail?: boolean;
  /** Parent operation deadline. */
  deadline?: number;
  signal?: AbortSignal;
}

export interface WaitResult {
  success: boolean;
  waitedMs: number;
  milestone?: NavigationMilestone;
  diagnostics?: ReadinessDiagnostics;
}

/**
 * Deep query script that pierces shadow DOM boundaries
 * Searches the document and all shadow roots recursively
 * Exported for use in page.ts and other modules
 */
export const DEEP_QUERY_SCRIPT = `
function deepQuery(selector, root = document) {
  // Try direct query first (fastest path)
  let el = root.querySelector(selector);
  if (el) return el;

  // Search in shadow roots recursively
  const searchShadows = (node) => {
    // Check if this node has a shadow root
    if (node.shadowRoot) {
      el = node.shadowRoot.querySelector(selector);
      if (el) return el;
      // Search children of shadow root
      for (const child of node.shadowRoot.querySelectorAll('*')) {
        el = searchShadows(child);
        if (el) return el;
      }
    }
    // Search children that might have shadow roots
    for (const child of node.querySelectorAll('*')) {
      if (child.shadowRoot) {
        el = searchShadows(child);
        if (el) return el;
      }
    }
    return null;
  };

  return searchShadows(root);
}
`;

/**
 * Shared visibility predicate, as a JS function declaration string so it can be
 * inlined into `Runtime.evaluate` expressions. Defines `bpElementVisible(el)`:
 * an element is visible when it exists AND its computed style is not
 * display:none / visibility:hidden / opacity:0 AND its bounding box has
 * non-zero width and height. Reused by the wait subsystem and
 * `Page.elementState` so the notion of "visible" stays identical across both.
 * Exported for use in page.ts and other modules.
 */
export const VISIBLE_PREDICATE_SCRIPT = `
function bpElementVisible(el) {
  if (!el) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none') return false;
  if (style.visibility === 'hidden') return false;
  if (parseFloat(style.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}
`;

/**
 * Diagnostic sibling of {@link VISIBLE_PREDICATE_SCRIPT}: instead of a boolean,
 * returns the SPECIFIC reason an element fails the visibility gate (or `null`
 * when it passes), so callers can tell "not found" apart from "found but not
 * visible" and report WHICH check failed (opacity / bbox / visibility /
 * display) instead of a generic "Element not found".
 *
 * `opts.allowOpacityZero` relaxes the opacity check. This exists because
 * secured/tokenized card-field widgets (Adyen, Stripe, Braintree) commonly
 * style their real `<input>` with `opacity: 0` (or a near-zero value) while
 * visually overlaying a styled proxy, to keep native autofill/paste/IME
 * behaviour on the real input while controlling its appearance themselves. An
 * ATTACHED, focusable form input in that state can still be focused and typed
 * into (that's the whole point of the technique), so treating opacity:0 as a
 * hard failure for FILL/FOCUS/TYPE would make those legitimate fields
 * unreachable. `click` intentionally does NOT use this relaxation (kept
 * strict elsewhere) because a real mouse click could otherwise land on
 * whatever visually overlays the invisible input.
 */
export const VISIBLE_REASON_PREDICATE_SCRIPT = `
function bpElementVisibleReason(el, opts) {
  opts = opts || {};
  if (!el) return 'not-found';
  const style = getComputedStyle(el);
  if (style.display === 'none') return 'display:none';
  if (style.visibility === 'hidden') return 'visibility:hidden';
  if (!opts.allowOpacityZero && parseFloat(style.opacity) === 0) return 'opacity:0';
  const rect = el.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return 'zero-size-bounding-box';
  return null;
}
`;

/**
 * True for elements the opacity relaxation above is intended for: native
 * focusable form controls (and contenteditable hosts) where an attached node
 * failing ONLY the opacity check can still legitimately receive focus/input.
 * Kept as a named predicate (rather than inlining the tag check at every call
 * site) so the "which elements qualify" decision lives in one place.
 */
export const FOCUSABLE_INPUT_PREDICATE_SCRIPT = `
function bpIsFocusableInput(el) {
  if (!el) return false;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (el.isContentEditable) return true;
  return false;
}
`;

/**
 * Check if an element is visible in the viewport
 * Pierces shadow DOM boundaries automatically
 */
async function isElementVisible(
  cdp: CDPRead,
  selector: string,
  contextId?: number,
  budget?: CDPSendOptions
): Promise<boolean> {
  const specialExpression = buildSpecialSelectorPredicateExpression(selector);
  const params: Record<string, unknown> = {
    expression:
      specialExpression ??
      `(() => {
        ${DEEP_QUERY_SCRIPT}
        ${VISIBLE_PREDICATE_SCRIPT}
        return bpElementVisible(deepQuery(${JSON.stringify(selector)}));
      })()`,
    returnByValue: true,
  };

  if (contextId !== undefined) {
    params['contextId'] = contextId;
  }

  return await evaluateBoolean(cdp, params, budget);
}

/**
 * Check if an element exists in the DOM
 * Pierces shadow DOM boundaries automatically
 */
async function isElementAttached(
  cdp: CDPRead,
  selector: string,
  contextId?: number,
  budget?: CDPSendOptions
): Promise<boolean> {
  const specialExpression = buildSpecialSelectorPredicateExpression(selector, {
    includeHidden: true,
  });
  const params: Record<string, unknown> = {
    expression:
      specialExpression ??
      `(() => {
        ${DEEP_QUERY_SCRIPT}
        return deepQuery(${JSON.stringify(selector)}) !== null;
      })()`,
    returnByValue: true,
  };

  if (contextId !== undefined) {
    params['contextId'] = contextId;
  }

  return await evaluateBoolean(cdp, params, budget);
}

async function evaluateBoolean(
  cdp: CDPRead,
  params: Record<string, unknown>,
  budget?: CDPSendOptions
): Promise<boolean> {
  const { result, exceptionDetails } = await cdp.send<{
    result: { value?: boolean };
    exceptionDetails?: unknown;
  }>('Runtime.evaluate', params, undefined, budget);
  if (exceptionDetails || typeof result.value !== 'boolean') {
    throw new Error('Could not evaluate element wait condition');
  }
  return result.value;
}

/**
 * Check if the page is likely static (no pending DOM changes).
 * Returns true if the page appears settled and no mutations are observed.
 * Returns false (= page is dynamic) if:
 * - document.readyState is not 'complete'
 * - DOM mutations are observed within the observation window
 * - Page has been loaded recently (within 500ms of DOMContentLoaded)
 */
async function isPageStatic(
  cdp: CDPClient,
  contextId: number | undefined,
  budget: CDPSendOptions
): Promise<boolean> {
  const params: Record<string, unknown> = {
    expression: `new Promise(resolve => {
      // If page is still loading, it's not static
      if (document.readyState !== 'complete') { resolve(false); return; }
      // Check for recent page load (navigationStart within last 1s = page just loaded)
      try {
        var nav = performance.getEntriesByType('navigation')[0];
        if (nav && (performance.now() - nav.loadEventEnd) < 500) { resolve(false); return; }
      } catch(e) {}
      // Observe for DOM mutations
      var seen = false;
      var obs = new MutationObserver(function() { seen = true; });
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      setTimeout(function() { obs.disconnect(); resolve(!seen); }, 200);
    })`,
    returnByValue: true,
    awaitPromise: true,
  };
  if (contextId !== undefined) params['contextId'] = contextId;

  try {
    return await evaluateBoolean(cdp, params, budget);
  } catch {
    return false; // Assume dynamic if we can't check
  }
}

/** Wait for one selector to reach a specific state. */
export async function waitForElement(
  cdp: CDPClient,
  selector: string,
  options: WaitOptions = {}
): Promise<WaitResult> {
  const { success, waitedMs } = await waitForAnyElement(cdp, [selector], options);
  return { success, waitedMs };
}

/**
 * Wait for any of the given selectors to match
 * Returns the selector that matched first
 */
export async function waitForAnyElement(
  cdp: CDPClient,
  selectors: string[],
  options: WaitOptions = {}
): Promise<{ success: boolean; selector?: string; waitedMs: number }> {
  const { state = 'visible', contextId, fastFail } = options;
  if (state !== 'visible' && state !== 'hidden' && state !== 'attached' && state !== 'detached') {
    throw new Error(`Unhandled wait state: ${state as string}`);
  }
  const check = state === 'visible' || state === 'hidden' ? isElementVisible : isElementAttached;
  const wantPresent = state === 'visible' || state === 'attached';
  return pollSelectors(
    selectors,
    options,
    async (selector, budget) => (await check(cdp, selector, contextId, budget)) === wantPresent,
    fastFail && wantPresent ? (budget) => isPageStatic(cdp, contextId, budget) : undefined
  );
}

/** Poll candidate selectors in author order within one deadline. */
export async function pollSelectors(
  selectors: string[],
  options: WaitOptions,
  matches: (selector: string, budget: CDPSendOptions) => Promise<boolean>,
  checkStatic?: (budget: CDPSendOptions) => Promise<boolean>
): Promise<{ success: boolean; selector?: string; waitedMs: number }> {
  const { timeout = 30000, pollInterval = DEFAULT_POLL_INTERVAL_MS, signal } = options;
  const startTime = clockNow();
  const deadline = Math.min(
    options.deadline ?? Infinity,
    startTime + (timeout === 0 ? DEFAULT_POLL_INTERVAL_MS : timeout)
  );
  const read = async (probe: (budget: CDPSendOptions) => Promise<boolean>) => {
    try {
      return await readWithinDeadline(probe, deadline, signal);
    } catch (error) {
      if (
        signal?.aborted ||
        remainingTime(deadline) === 0 ||
        (error instanceof CapabilityError && error.capability === 'deadline')
      )
        return false;
      throw error;
    }
  };
  let finalSample = timeout === 0;
  let firstSample = true;
  while (selectors.length > 0 && remainingTime(deadline) > 0 && !signal?.aborted) {
    for (const selector of selectors) {
      if (await read((budget) => matches(selector, budget))) {
        return { success: true, selector, waitedMs: clockNow() - startTime };
      }
    }
    if (finalSample) break;
    if (firstSample && checkStatic && remainingTime(deadline) >= 250 && timeout >= 300) {
      finalSample = await read(checkStatic);
      if (finalSample) continue;
    }
    firstSample = false;
    if (!(await sleepWithinDeadline(pollInterval, deadline, signal))) break;
  }
  return { success: false, waitedMs: clockNow() - startTime };
}

export interface NavigationOptions {
  /** Timeout in milliseconds */
  timeout?: number;
  /** Cancel the wait and any pending navigation commands. */
  signal?: AbortSignal;
  /** Include same-document navigation (pushState, anchors) */
  allowSameDocument?: boolean;
  /** Lifecycle milestone correlated to the main-frame navigation. */
  waitUntil?: NavigationMilestone;
  /** Snapshot refs can be checked by backend node ID when supplied by Page. */
  refMap?: Record<string, number>;
  /** Optional destination URL used to reject late events from the old document. */
  expectedUrl?: string;
}

interface NavigateResponse {
  frameId: string;
  loaderId?: string;
  errorText?: string;
  isDownload?: boolean;
}

type NavigationTrigger = (
  budget: { timeout: number; signal: AbortSignal },
  stopWaiting: () => void
) => Promise<NavigateResponse | void>;

type NavigationEvent =
  | { kind: 'start'; frameId: string; loaderId: string; url: string }
  | { kind: 'sameDocument'; frameId: string; url: string }
  | { kind: 'clientRedirect'; frameId: string; url?: string }
  | {
      kind: 'commit' | 'lifecycle';
      frameId: string;
      loaderId?: string;
      url?: string;
      milestone: NavigationMilestone;
      restored?: boolean;
      unreachableUrl?: string;
    };

const navigationMilestones = ['commit', 'domcontentloaded', 'load', 'networkidle'];

function matchesNavigationUrl(actual?: string, expected?: string): boolean {
  if (!expected || actual === expected) return true;
  if (!actual) return false;
  try {
    return new URL(actual).href === new URL(expected).href;
  } catch {
    return false;
  }
}

/** Arm before dispatch and correlate milestones to the active main-frame loader. */
export async function waitForNavigation(
  cdp: CDPClient,
  options: NavigationOptions & { targetId?: string; onCancel?: (timeout: number) => void } = {},
  trigger?: NavigationTrigger
): Promise<WaitResult> {
  const {
    timeout = 30000,
    allowSameDocument = true,
    waitUntil = 'load',
    expectedUrl,
    signal,
  } = options;
  signal?.throwIfAborted();
  if (timeout <= 0) return { success: false, waitedMs: 0 };
  const startedAt = clockNow();
  const controller = new AbortController();
  const commandOptions = () => ({
    signal: controller.signal,
    timeout: Math.max(0, timeout - (clockNow() - startedAt)),
  });
  let command: Promise<void> | undefined;

  const wait = new Promise<WaitResult>((resolve, reject) => {
    const buffered: NavigationEvent[] = [];
    const cleanup: (() => void)[] = [];
    let finished = false;
    let metadataReady = false;
    let commandReady = !trigger;
    let frameId: string | undefined;
    let initialLoader: string | undefined;
    let loaderId: string | undefined;
    let loaderObserved = false;
    let navigateReply: NavigateResponse | undefined;
    let sameDocument = false;
    let milestone: NavigationMilestone | undefined;
    let clientRedirectUrl: string | undefined;
    let commandDispatched = false;
    // null means the event stream no longer identifies one navigation we can stop.
    const observedStarts = new Map<string, { loaderId: string; url: string } | null>();

    const close = () => {
      if (finished) return false;
      finished = true;
      buffered.length = 0;
      for (const unsubscribe of cleanup) unsubscribe();
      controller.abort();
      return true;
    };
    const done = (success: boolean) => {
      if (close()) resolve({ success, waitedMs: clockNow() - startedAt, milestone });
    };
    const fail = (error: unknown) => {
      if (close()) reject(error);
    };
    const timer = setTimeout(() => done(false), timeout);
    cleanup.push(() => clearTimeout(timer));

    const accept = (event: NavigationEvent): NavigationError | undefined => {
      if (event.frameId !== frameId) return;
      if (event.kind === 'clientRedirect') {
        if (loaderId && milestone) clientRedirectUrl = event.url;
        return;
      }
      if (event.kind === 'sameDocument') {
        if (clientRedirectUrl && matchesNavigationUrl(event.url, clientRedirectUrl)) {
          clientRedirectUrl = undefined;
        }
        if (allowSameDocument && !loaderId && matchesNavigationUrl(event.url, expectedUrl)) {
          sameDocument = true;
          milestone = 'commit';
        }
        return;
      }
      if ((navigateReply && !navigateReply.loaderId) || !event.loaderId) return;
      const restored =
        event.kind === 'commit' &&
        (event.restored ||
          (!navigateReply &&
            !loaderId &&
            event.loaderId === initialLoader &&
            expectedUrl &&
            matchesNavigationUrl(event.url, expectedUrl)));
      // History announces a provisional loader before restoring the cached
      // document's original loader. This commit binds the history navigation.
      if (
        restored &&
        !navigateReply &&
        !milestone &&
        matchesNavigationUrl(event.url, expectedUrl)
      ) {
        loaderId = event.loaderId;
      }
      if (event.loaderId !== loaderId && event.loaderId === initialLoader && !restored) return;
      if (event.kind === 'start' && clientRedirectUrl) {
        // The committed document requested this navigation. The new loader
        // must reach the milestone itself, within the original wait budget.
        if (event.loaderId !== loaderId && matchesNavigationUrl(event.url, clientRedirectUrl)) {
          loaderId = event.loaderId;
          milestone = undefined;
        }
        clientRedirectUrl = undefined;
      }
      if (loaderId && event.loaderId !== loaderId) {
        // Late milestones from another document say nothing about this wait.
        // An older navigation may still commit while ours is starting. A new
        // start, or a different commit after ours, replaces the observed loader.
        if (
          loaderObserved &&
          (event.kind === 'start' || (event.kind === 'commit' && milestone && !sameDocument))
        ) {
          return new NavigationError('Navigation was superseded by a new document');
        }
        return;
      }
      if (!loaderId) {
        if (event.kind === 'lifecycle' || !matchesNavigationUrl(event.url, expectedUrl)) return;
        loaderId = event.loaderId;
      }
      loaderObserved = true;
      if (event.kind === 'start') return;
      if (event.kind === 'commit' && event.unreachableUrl) {
        return new NavigationError(
          `Navigation to ${event.unreachableUrl} reached a Chrome error page`
        );
      }
      const reached = restored ? 'load' : event.milestone;
      if (navigationMilestones.indexOf(reached) > navigationMilestones.indexOf(milestone ?? '')) {
        milestone = reached;
      }
      return undefined;
    };

    const replay = () => {
      if (finished || !commandReady || (!navigateReply && !metadataReady)) return;
      frameId ??= buffered.find((event) => event.kind === 'commit')?.frameId;
      if (!frameId) return;
      for (const event of buffered.splice(0)) {
        const error = accept(event);
        if (error) return fail(error);
      }
      if (
        sameDocument ||
        (milestone &&
          navigationMilestones.indexOf(milestone) >= navigationMilestones.indexOf(waitUntil))
      ) {
        done(true);
      }
    };
    const record = (event: NavigationEvent) => {
      if (frameId && frameId !== event.frameId) return;
      // Observe target-wide loader changes even while milestones are buffered
      // awaiting this attachment's command reply.
      const observedStart = observedStarts.get(event.frameId);
      if (options.onCancel && commandDispatched && observedStart !== null) {
        if (event.kind === 'start') {
          observedStarts.set(
            event.frameId,
            event.loaderId && (!observedStart || observedStart.loaderId === event.loaderId)
              ? event
              : null
          );
        } else if (
          event.kind === 'sameDocument' ||
          (event.kind === 'commit' && observedStart && event.loaderId !== observedStart.loaderId)
        ) {
          observedStarts.set(event.frameId, null);
        }
      }
      buffered.push(event);
      replay();
    };
    const listen = (method: string, handler: Parameters<CDPClient['on']>[1]) => {
      cdp.on(method, handler);
      cleanup.push(() => cdp.off(method, handler));
    };
    listen('Page.frameRequestedNavigation', (params) => {
      const { frameId, url, reason, disposition } = params as {
        frameId: string;
        url: string;
        reason: string;
        disposition: string;
      };
      if (
        disposition === 'currentTab' &&
        (reason === 'scriptInitiated' ||
          reason === 'metaTagRefresh' ||
          reason === 'httpHeaderRefresh')
      ) {
        record({ kind: 'clientRedirect', frameId, url });
      }
    });
    listen('Page.frameClearedScheduledNavigation', (params) => {
      record({ kind: 'clientRedirect', frameId: params['frameId'] as string });
    });
    listen('Page.frameStartedNavigating', (params) => {
      const { frameId, loaderId, url, navigationType } = params as {
        frameId: string;
        loaderId: string;
        url: string;
        navigationType?: string;
      };
      if (navigationType?.toLowerCase().includes('samedocument')) {
        if (options.onCancel && commandDispatched) observedStarts.set(frameId, null);
        return;
      }
      record({ kind: 'start', frameId, loaderId, url });
    });
    listen('Page.frameNavigated', (params) => {
      const frame = params['frame'] as
        | {
            id: string;
            parentId?: string;
            loaderId: string;
            url: string;
            urlFragment?: string;
            unreachableUrl?: string;
          }
        | undefined;
      if (!frame || frame.parentId) return;
      record({
        kind: 'commit',
        frameId: frame.id,
        loaderId: frame.loaderId,
        url: frame.url + (frame.urlFragment ?? ''),
        unreachableUrl: frame.unreachableUrl,
        milestone: 'commit',
        restored: params['type'] === 'BackForwardCacheRestore',
      });
    });
    listen('Page.lifecycleEvent', (params) => {
      const { frameId, loaderId, name } = params as {
        frameId: string;
        loaderId: string;
        name: string;
      };
      const milestone =
        name === 'DOMContentLoaded'
          ? 'domcontentloaded'
          : name === 'networkIdle'
            ? 'networkidle'
            : name;
      if (milestone === 'domcontentloaded' || milestone === 'load' || milestone === 'networkidle') {
        record({ kind: 'lifecycle', frameId, loaderId, milestone });
      }
    });
    listen('Page.navigatedWithinDocument', (params) => {
      const { frameId, url } = params as { frameId: string; url: string };
      record({ kind: 'sameDocument', frameId, url });
    });

    if (typeof cdp.onAny === 'function') {
      const sessionId = cdp.sessionId;
      const onTargetEvent: Parameters<CDPClient['onAny']>[0] = (method, params, eventSessionId) => {
        if (
          (method === 'Inspector.targetCrashed' && eventSessionId === sessionId) ||
          (method === 'Target.targetCrashed' &&
            options.targetId &&
            params['targetId'] === options.targetId)
        ) {
          fail(new NavigationError('Navigation target crashed'));
        } else if (
          (method === 'Inspector.detached' && eventSessionId === sessionId) ||
          (method === 'Target.detachedFromTarget' && sessionId && params['sessionId'] === sessionId)
        ) {
          fail(new NavigationError('Navigation session detached'));
        }
      };
      cdp.onAny(onTargetEvent);
      cleanup.push(() => cdp.offAny(onTargetEvent));
    }

    if (signal) {
      const onAbort = () => {
        // Chrome can announce a load before getFrameTree answers. Accept only a
        // start on the pinned page target in that interval, never a child frame.
        const mainFrame = frameId ?? options.targetId;
        const observedStart = mainFrame ? observedStarts.get(mainFrame) : undefined;
        const canStop =
          observedStart &&
          (navigateReply
            ? observedStart.loaderId === navigateReply.loaderId
            : expectedUrl &&
              observedStart.loaderId !== initialLoader &&
              matchesNavigationUrl(observedStart.url, expectedUrl));
        fail(signal.reason);
        const remaining = commandOptions().timeout;
        if (canStop && remaining > 0) options.onCancel?.(remaining);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cleanup.push(() => signal.removeEventListener('abort', onAbort));
      if (signal.aborted) return onAbort();
    }

    // This probe is queued before the trigger. Page.navigate supplies stronger
    // identity and can finish even if this probe is still outstanding.
    void cdp
      .send<{ frameTree?: { frame?: { id?: string; loaderId?: string } } }>(
        'Page.getFrameTree',
        undefined,
        undefined,
        commandOptions()
      )
      .catch(() => undefined)
      .then((result) => {
        const frame = result?.frameTree?.frame;
        frameId ??= frame?.id;
        initialLoader = frame?.loaderId;
        metadataReady = true;
        replay();
      });

    if (trigger) {
      command = Promise.resolve()
        .then(() => {
          if (finished) return;
          signal?.throwIfAborted();
          const budget = commandOptions();
          if (budget.timeout <= 0) return done(false);
          commandDispatched = true;
          return trigger(budget, () => done(false));
        })
        .then((reply) => {
          if (finished) return;
          if (reply?.isDownload) throw new NavigationError('Navigation started a download');
          if (reply?.errorText) throw new NavigationError(reply.errorText);
          if (reply) {
            navigateReply = reply;
            frameId = reply.frameId;
            loaderId = reply.loaderId;
          }
          commandReady = true;
          replay();
        })
        .catch(fail);
    }
  });

  // Even if the wait expires first, leave the caller's action deadline in
  // force until its trigger settles. Handle both promises from the outset.
  if (!command) return wait;
  const [outcome] = await Promise.allSettled([wait, command]);
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
}

interface ReadyCheckResult {
  matched: boolean;
  label: string;
}

async function evaluateReadyPredicate(
  cdp: CDPRead,
  predicate: string | (() => unknown),
  contextId?: number
): Promise<boolean> {
  const expression = typeof predicate === 'function' ? `(${predicate.toString()})()` : predicate;
  const params: Record<string, unknown> = { expression, returnByValue: true };
  if (contextId !== undefined) params['contextId'] = contextId;
  try {
    const result = await cdp.send<{ result: { value?: unknown } }>('Runtime.evaluate', params);
    return result.result.value === true;
  } catch {
    return false;
  }
}

async function checkReadyCondition(
  cdp: CDPRead,
  condition: ReadyCondition,
  options: { contextId?: number; refMap?: Record<string, number> }
): Promise<ReadyCheckResult> {
  if (typeof condition === 'string') {
    const selector = condition;
    if (selector.startsWith('ref:') && options.refMap) {
      const backendNodeId = options.refMap[selector.slice(4)];
      if (backendNodeId !== undefined) {
        try {
          const pushed = await cdp.send<{ nodeIds?: number[] }>(
            'DOM.pushNodesByBackendIdsToFrontend',
            { backendNodeIds: [backendNodeId] }
          );
          const nodeId = pushed.nodeIds?.[0];
          if (nodeId) {
            const resolved = await cdp.send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
              nodeId,
            });
            if (resolved.object?.objectId) {
              const checked = await cdp.send<{ result: { value?: boolean } }>(
                'Runtime.callFunctionOn',
                {
                  objectId: resolved.object.objectId,
                  functionDeclaration: `function() {
                    if (!this || !this.isConnected) return false;
                    var style = getComputedStyle(this);
                    var rect = this.getBoundingClientRect();
                    return style.display !== 'none' && style.visibility !== 'hidden' &&
                      parseFloat(style.opacity || '1') !== 0 && rect.width > 0 && rect.height > 0;
                  }`,
                  returnByValue: true,
                }
              );
              return { matched: checked.result.value === true, label: selector };
            }
          }
        } catch {
          // A stale ref remains unmet; callers can use a selector/role fallback.
        }
      }
      return { matched: false, label: selector };
    }
    try {
      const matched = await isElementVisible(cdp, selector, options.contextId);
      return { matched, label: `visible ${selector}` };
    } catch {
      return { matched: false, label: `visible ${selector}` };
    }
  }

  if (condition.selector !== undefined) {
    const selectors = Array.isArray(condition.selector) ? condition.selector : [condition.selector];
    for (const selector of selectors) {
      const result = await checkReadyCondition(cdp, selector, options);
      if (result.matched) return { matched: true, label: `visible ${selector}` };
    }
    return { matched: false, label: `visible ${selectors.join(' or ')}` };
  }
  if (condition.url !== undefined) {
    const result = await cdp
      .send<{ result: { value: string } }>('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true,
        contextId: options.contextId,
      })
      .catch(() => undefined);
    return {
      matched: result?.result.value?.includes(condition.url) === true,
      label: `url includes ${condition.url}`,
    };
  }
  if (condition.predicate !== undefined) {
    return {
      matched: await evaluateReadyPredicate(cdp, condition.predicate, options.contextId),
      label: 'predicate',
    };
  }
  return { matched: false, label: 'empty readiness condition' };
}

async function readDomQuietFor(cdp: CDPRead, key: string, contextId?: number): Promise<number> {
  const params: Record<string, unknown> = {
    expression: `(() => {
      const key = ${JSON.stringify(key)};
      const state = globalThis[key] || (globalThis[key] = { lastMutation: performance.now() });
      if (!state.observer && document.documentElement) {
        state.observer = new MutationObserver(() => { state.lastMutation = performance.now(); });
        state.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      }
      return performance.now() - state.lastMutation;
    })()`,
    returnByValue: true,
  };
  if (contextId !== undefined) params['contextId'] = contextId;
  try {
    const result = await cdp.send<{ result: { value?: number } }>('Runtime.evaluate', params);
    return typeof result.result.value === 'number' ? result.result.value : 0;
  } catch {
    return 0;
  }
}

async function clearDomQuietState(cdp: CDPClient, key: string, contextId?: number): Promise<void> {
  const params: Record<string, unknown> = {
    expression: `(() => {
      const key = ${JSON.stringify(key)};
      const state = globalThis[key];
      state?.observer?.disconnect?.();
      try { delete globalThis[key]; } catch {}
    })()`,
    returnByValue: true,
  };
  if (contextId !== undefined) params['contextId'] = contextId;
  try {
    await cdp.send('Runtime.evaluate', params, undefined, { timeout: DEFAULT_POLL_INTERVAL_MS });
  } catch {}
}

/** Wait for SPA/application conditions after a browser navigation milestone. */
export async function waitForReady(
  cdp: CDPClient,
  options: WaitForReadyOptions & { refMap?: Record<string, number>; deadline?: number } = {}
): Promise<WaitResult> {
  const timeout = options.timeout ?? 30000;
  const { pollInterval = DEFAULT_POLL_INTERVAL_MS, signal } = options;
  const startTime = clockNow();
  const deadline = Math.min(
    options.deadline ?? Infinity,
    startTime + (timeout === 0 ? DEFAULT_POLL_INTERVAL_MS : timeout)
  );
  const probe: CDPRead = {
    send: (method, params, sessionId) =>
      readWithinDeadline((budget) => cdp.send(method, params, sessionId, budget), deadline, signal),
  };
  const anyConditions = options.any ?? [];
  const allConditions = options.all ?? [];
  const loadingSelectors = options.loadingHidden
    ? Array.isArray(options.loadingHidden)
      ? options.loadingHidden
      : [options.loadingHidden]
    : [];
  const quietFor = options.domQuietForMs ?? options.stableForMs ?? 0;
  const quietKey = quietFor > 0 ? `__browserPilotReadinessState_${randomId()}` : undefined;
  let unmet: string[] = [];

  try {
    while (remainingTime(deadline) > 0 && !signal?.aborted) {
      const checks: ReadyCheckResult[] = [];
      if (options.url !== undefined)
        checks.push(await checkReadyCondition(probe, { url: options.url }, options));
      if (options.predicate !== undefined)
        checks.push(await checkReadyCondition(probe, { predicate: options.predicate }, options));
      if (anyConditions.length > 0) {
        const results = await Promise.all(
          anyConditions.map((condition) => checkReadyCondition(probe, condition, options))
        );
        checks.push({
          matched: results.some((result) => result.matched),
          label: `any(${results.map((r) => r.label).join(', ')})`,
        });
      }
      if (allConditions.length > 0)
        checks.push(
          ...(await Promise.all(
            allConditions.map((condition) => checkReadyCondition(probe, condition, options))
          ))
        );
      for (const selector of loadingSelectors) {
        const hidden =
          (await isElementVisible(probe, selector, options.contextId).catch(() => undefined)) ===
          false;
        checks.push({ matched: hidden, label: `loading hidden ${selector}` });
      }
      const missing = checks.filter((check) => !check.matched).map((check) => check.label);
      const quiet =
        quietKey === undefined ||
        (await readDomQuietFor(probe, quietKey, options.contextId)) >= quietFor;
      if (!quiet) missing.push(`DOM quiet for ${quietFor}ms`);
      unmet = missing;
      if (missing.length === 0 && remainingTime(deadline) > 0 && !signal?.aborted) {
        return { success: true, waitedMs: clockNow() - startTime };
      }
      if (timeout === 0 || !(await sleepWithinDeadline(pollInterval, deadline, signal))) break;
    }
    return {
      success: false,
      waitedMs: clockNow() - startTime,
      diagnostics: {
        ready: false,
        waitedMs: clockNow() - startTime,
        unmetConditions: unmet,
        checkedAt: new Date().toISOString(),
      },
    };
  } finally {
    if (quietKey !== undefined) void clearDomQuietState(cdp, quietKey, options.contextId);
  }
}

/**
 * Wait for network to be idle (no requests in flight for a given duration)
 */
export async function waitForNetworkIdle(
  cdp: CDPClient,
  options: { timeout?: number; idleTime?: number; deadline?: number; signal?: AbortSignal } = {}
): Promise<WaitResult & { networkIdle: NetworkIdleDiagnostics }> {
  const { timeout = 30000, idleTime = 500, signal } = options;
  const startTime = clockNow();
  const deadline = Math.min(startTime + timeout, options.deadline ?? Infinity);
  const existing = clientNetwork.get(cdp);
  const tracker = existing ?? new NetworkResponseTracker();
  const result = (success: boolean, unavailable = false) => ({
    success,
    waitedMs: clockNow() - startTime,
    networkIdle: {
      pendingRequests: tracker.activity.pendingRequests,
      incomplete: unavailable || tracker.activity.incomplete,
      networkHistoryUnavailable: true,
    },
  });

  try {
    if (!existing) {
      tracker.start(cdp);
      await readWithinDeadline(
        (budget) => cdp.send('Network.enable', undefined, undefined, budget),
        deadline,
        signal
      );
    }
    while (remainingTime(deadline) > 0 && !signal?.aborted) {
      // Target loss clears the pinned session's ledger. An empty ledger
      // after teardown is incomplete evidence, never a quiet page.
      if ((existing && clientNetwork.get(cdp) !== existing) || cdp.isConnected === false) {
        return result(false, true);
      }
      const activity = tracker.activity;
      const quietRemaining = remainingTime(Math.max(startTime, activity.lastActivity) + idleTime);
      const trackingIdle = activity.pendingRequests === 0 && !activity.incomplete;
      if (trackingIdle && quietRemaining === 0) return result(true);
      const delay = trackingIdle
        ? Math.min(quietRemaining, DEFAULT_POLL_INTERVAL_MS)
        : DEFAULT_POLL_INTERVAL_MS;
      if (!(await sleepWithinDeadline(delay, deadline, signal))) break;
    }
    return result(false);
  } catch {
    return result(false, true);
  } finally {
    if (!existing) tracker.stop(cdp);
  }
}
