/**
 * Condition evaluation for outcome-based execution
 */

import type { Page } from '../browser/page.ts';
import { captureStructureSignature } from '../browser/signature.ts';
import { buildSpecialSelectorLookupExpression } from '../browser/special-selectors.ts';
import type { DispatchState, SnapshotNode } from '../browser/types.ts';
import type { CDPSendOptions } from '../cdp/client.ts';
import type { AXNode, TargetInfo } from '../cdp/protocol.ts';
import { readWithinDeadline } from '../core/budget.ts';
import { globToRegex } from '../utils/strings.ts';
import { DEEP_QUERY_SCRIPT, VISIBLE_PREDICATE_SCRIPT } from '../wait/index.ts';
import {
  type NetworkResponseTracker,
  type NetworkWindow,
  pageObservation,
} from './network-tracker.ts';
import type {
  ActionEffect,
  AssertionScope,
  Condition,
  MatchedCondition,
  OutcomeStatus,
  RetryDecisionReason,
  TextMatchMode,
  UrlMatchMode,
} from './types.ts';

export { NetworkResponseTracker } from './network-tracker.ts';

export const POSITIVE_EXPECTATION_REQUIRED =
  'Dangerous actions require a positive expectation in expectAny or expectAll.';

interface ReadBudget {
  deadline: number;
  signal?: AbortSignal;
}

export interface ConditionContext {
  networkTracker?: NetworkResponseTracker;
  networkWindow?: NetworkWindow;
  beforeSignature?: string;
  beforeStructureSignature?: string;
  beforeState?: AssertionBeforeState;
  beforeMatches?: Map<Condition, boolean>;
  budget?: ReadBudget;
  /** HTTP rejection headers suffice even if the error body never finishes. */
  failureCheck?: boolean;
}

function read<T>(
  operation: (budget?: CDPSendOptions) => Promise<T>,
  budget?: ReadBudget
): Promise<T> {
  return budget ? readWithinDeadline(operation, budget.deadline, budget.signal) : operation();
}

function evaluate<T>(page: Page, expression: string, budget?: ReadBudget): Promise<T> {
  const source = pageObservation.get(page);
  return read(
    (cdpBudget) =>
      source ? source.evaluate<T>(expression, cdpBudget) : page.evaluate<T>(expression),
    budget
  );
}

function readUrl(page: Page, budget?: ReadBudget): Promise<string> {
  return pageObservation.has(page)
    ? evaluate(page, 'location.href', budget)
    : read(() => page.url(), budget);
}

export interface RetryDecision {
  retry: boolean;
  reason: RetryDecisionReason;
}

export interface ShouldRetryOptions {
  effect: ActionEffect;
  dangerous: boolean;
  dispatchState?: DispatchState;
  retrySafe?: boolean;
  cancelled?: boolean;
  deadlineExceeded?: boolean;
  outcomeStatus?: OutcomeStatus;
  /** Zero-based attempt number. */
  attempt: number;
  /** Total number of permitted attempts. */
  maxAttempts: number;
}

/**
 * The single retry-policy decision point for batch actions.
 *
 * A retry is a new dispatch, never a continuation of an uncertain one. The
 * only effectful retry permitted here is one with an explicit, proven
 * not-dispatched receipt and remaining attempts.
 */
export function shouldRetry(options: ShouldRetryOptions): RetryDecision {
  const { effect, dangerous, dispatchState, retrySafe, attempt, maxAttempts } = options;

  if (options.cancelled) return { retry: false, reason: 'cancelled' };
  if (options.deadlineExceeded) return { retry: false, reason: 'deadline_exceeded' };
  if (options.outcomeStatus === 'failed') return { retry: false, reason: 'terminal_failure' };

  if (attempt + 1 >= maxAttempts) {
    return { retry: false, reason: 'max_attempts_reached' };
  }

  if (retrySafe === false) {
    return { retry: false, reason: 'retry_unsafe' };
  }

  if (dispatchState === 'dispatched' || dispatchState === 'uncertain') {
    return {
      retry: false,
      reason: dangerous ? 'dangerous_dispatched' : 'dispatch_already_attempted',
    };
  }

  if (dispatchState === undefined) {
    // Observation-only actions can safely be retried without a dispatch
    // receipt. Effectful actions fail closed when their receipt is missing.
    if (dangerous) return { retry: false, reason: 'dangerous_pre_dispatch_not_explicit' };
    return effect === 'observe'
      ? { retry: true, reason: 'retry_allowed_pre_dispatch' }
      : { retry: false, reason: 'missing_retry_metadata' };
  }

  if (retrySafe !== true) {
    return {
      retry: false,
      reason: dangerous ? 'dangerous_pre_dispatch_not_explicit' : 'missing_retry_metadata',
    };
  }

  return { retry: true, reason: 'retry_allowed_pre_dispatch' };
}

/**
 * Capture a state signature for stateSignatureChanges condition.
 * Uses page URL + visible text content hash as a lightweight fingerprint.
 */
export async function captureStateSignature(page: Page, budget?: ReadBudget): Promise<string> {
  try {
    const url = await readUrl(page, budget);
    const text = await readScopedText(page, undefined, undefined, undefined, budget);
    // Simple hash: URL + first 2000 chars of text content
    const truncated = text.slice(0, 2000);
    return `${url}|${simpleHash(truncated)}`;
  } catch {
    return '';
  }
}

/** Capture the same role tree as snapshot() without publishing or invalidating refs. */
export async function readStructureSignature(page: Page, budget?: ReadBudget): Promise<string> {
  if (!pageObservation.has(page)) return read(() => captureStructureSignature(page), budget);
  const [url, ax] = await Promise.all([
    read(
      (options) =>
        page.cdpClient.send<{ result: { value?: string }; exceptionDetails?: unknown }>(
          'Runtime.evaluate',
          { expression: 'location.href', returnByValue: true },
          undefined,
          options
        ),
      budget
    ),
    read(
      (options) =>
        page.cdpClient.send<{ nodes: AXNode[] }>(
          'Accessibility.getFullAXTree',
          undefined,
          undefined,
          options
        ),
      budget
    ),
  ]);
  if (!url.result.value || url.exceptionDetails)
    throw new Error('Could not read the structure URL');
  const nodes = ax.nodes.filter((node) => !node.ignored);
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const build = (node: AXNode): SnapshotNode => ({
    ref: node.nodeId,
    role: typeof node.role?.value === 'string' ? node.role.value : 'generic',
    children: node.childIds?.flatMap((id) => {
      const child = byId.get(id);
      return child ? [build(child)] : [];
    }),
  });
  const accessibilityTree = nodes
    .filter((node) => !node.parentId || !byId.has(node.parentId))
    .map(build);
  return captureStructureSignature({
    url: url.result.value,
    accessibilityTree,
    title: '',
    text: '',
    timestamp: '',
    interactiveElements: [],
  });
}

function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash + char) | 0;
  }
  return hash.toString(36);
}

export interface AssertionBeforeState {
  url: string;
  targetIds: string[];
  targetsIncomplete?: boolean;
  fields: Record<string, string | null>;
  texts: Record<string, string>;
  capturedAt: string;
}

export function matchUrl(
  actual: string,
  expected: string,
  mode: UrlMatchMode = 'contains'
): boolean {
  if (mode === 'exact') return actual === expected;
  if (mode === 'glob') return globToRegex(expected).test(actual);
  if (mode === 'origin_path') {
    try {
      const normalize = (value: string): string => {
        const parsed = new URL(value);
        const path = parsed.pathname.replace(/\/$/, '') || '/';
        return `${parsed.origin}${path}`;
      };
      return normalize(actual) === normalize(expected);
    } catch {
      return actual === expected;
    }
  }
  return actual.includes(expected);
}

export function matchText(
  actual: string,
  expected: string,
  mode: TextMatchMode = 'contains'
): boolean {
  if (mode === 'exact') return actual === expected;
  if (mode === 'regex') {
    try {
      return new RegExp(expected).test(actual);
    } catch {
      return false;
    }
  }
  return actual.includes(expected);
}

function firstSelector(selector: string | string[] | undefined): string | undefined {
  return Array.isArray(selector) ? selector[0] : selector;
}

function landmarkSelector(landmark: string | undefined): string | undefined {
  if (!landmark) return undefined;
  const value = landmark.trim();
  if (!value) return undefined;
  if (value.startsWith('.') || value.startsWith('#') || value.startsWith('[')) return value;
  const safe = value.replace(/[^a-zA-Z0-9_-]/g, '');
  return safe ? `${safe},[role="${safe}"]` : undefined;
}

function scopeParts(
  scope: AssertionScope | undefined,
  landmark?: string
): {
  selector?: string;
  landmark?: string;
} {
  return {
    selector: firstSelector(scope?.selector),
    landmark: landmarkSelector(landmark ?? scope?.landmark),
  };
}

export async function readScopedText(
  page: Page,
  selector?: string | string[],
  scope?: AssertionScope,
  landmark?: string,
  budget?: ReadBudget
): Promise<string> {
  const parts = scopeParts(scope, landmark);
  const targetSelector = firstSelector(selector);
  const scopeSelector = parts.selector;
  const scoped = parts.landmark || scopeSelector;
  if (!scoped && (!pageObservation.has(page) || targetSelector?.startsWith('ref:'))) {
    return read(() => page.text(targetSelector), budget);
  }
  if (typeof page.evaluate !== 'function') return read(() => page.text(targetSelector), budget);
  const special =
    !scoped && targetSelector ? buildSpecialSelectorLookupExpression(targetSelector) : undefined;
  const value = await evaluate<unknown>(
    page,
    `(() => {
    ${DEEP_QUERY_SCRIPT}
    ${VISIBLE_PREDICATE_SCRIPT}
    const landmarkRoots = ${JSON.stringify(parts.landmark)}
      ? Array.from(document.querySelectorAll(${JSON.stringify(parts.landmark)}))
      : [document];
    const scopeSelector = ${JSON.stringify(scopeSelector ?? null)};
    const roots = scopeSelector
      ? landmarkRoots.flatMap((root) => Array.from(root.querySelectorAll(scopeSelector)))
      : landmarkRoots;
    const targetSelector = ${JSON.stringify(targetSelector ?? null)};
    const elements = ${
      special
        ? `[${special}]`
        : `targetSelector
      ? roots.flatMap((root) => ${scoped ? 'Array.from(root.querySelectorAll(targetSelector))' : '[deepQuery(targetSelector, root)]'})
      : roots.map(root => root.body ?? root)`
    };
    const text = elements.filter(${targetSelector && !scoped ? 'bpElementVisible' : 'Boolean'})
      .map((element) => element.innerText || element.textContent || '').join('\\n');
    return ${scoped ? 'text.trim()' : 'text'};
  })()`,
    budget
  );
  if (typeof value !== 'string') throw new Error('Could not read page text');
  return value;
}

export async function readScopedElementState(
  page: Page,
  selector: string | string[],
  landmark?: string,
  budget?: ReadBudget
): Promise<{
  value: string | null;
  checked: boolean | null;
  disabled: boolean;
  text: string;
  exists?: boolean;
}> {
  const parts = scopeParts(undefined, landmark);
  const candidate = firstSelector(selector);
  if (typeof page.evaluate !== 'function') {
    return {
      value: null,
      checked: null,
      disabled: false,
      text: await read(() => page.text(candidate), budget),
    };
  }
  const value = await evaluate<unknown>(
    page,
    `(() => {
    const roots = ${JSON.stringify(parts.landmark)}
      ? Array.from(document.querySelectorAll(${JSON.stringify(parts.landmark)}))
      : [document];
    const selector = ${JSON.stringify(candidate)};
    const element = roots.flatMap((root) => Array.from(root.querySelectorAll(selector)))[0];
    if (!element) return null;
    const input = element;
    const ariaChecked = input.getAttribute('aria-checked');
    return {
      value: 'value' in input ? String(input.value ?? '') : null,
      checked: 'checked' in input ? Boolean(input.checked) : ariaChecked === 'true' ? true : ariaChecked === 'false' ? false : null,
      disabled: Boolean(input.disabled) || input.getAttribute('aria-disabled') === 'true',
      text: String(input.innerText || input.textContent || '').trim(),
    };
  })()`,
    budget
  );
  if (value === null)
    return { value: null, checked: null, disabled: false, text: '', exists: false };
  if (typeof value !== 'object') throw new Error('Could not read field state');
  const state = value as Record<string, unknown>;
  return {
    value: typeof state['value'] === 'string' ? state['value'] : null,
    checked: typeof state['checked'] === 'boolean' ? state['checked'] : null,
    disabled: state['disabled'] === true,
    text: typeof state['text'] === 'string' ? state['text'] : '',
    exists: true,
  };
}

async function getTargetInfos(page: Page, budget?: ReadBudget): Promise<TargetInfo[]> {
  const result = await read(
    (cdpBudget) =>
      page.cdpClient.send<{ targetInfos?: TargetInfo[] }>(
        'Target.getTargets',
        undefined,
        null,
        cdpBudget
      ),
    budget
  );
  if (!result.targetInfos) throw new Error('Could not read browser targets');
  return result.targetInfos;
}

function scopedKey(
  selector?: string | string[],
  scope?: AssertionScope,
  landmark?: string
): string {
  const parts = scopeParts(scope, landmark);
  const target = firstSelector(selector) ?? '';
  return parts.selector || parts.landmark
    ? JSON.stringify([target, parts.selector, parts.landmark])
    : target;
}

/** Capture values used by transition conditions before a step dispatches. */
export async function captureBeforeState(
  page: Page,
  conditions: Condition[],
  budget?: ReadBudget
): Promise<AssertionBeforeState> {
  const url = conditions.some((c) => c.kind === 'urlChanged')
    ? await readUrl(page, budget).catch(() => '')
    : '';
  const targets = conditions.some((c) => c.kind === 'newTarget')
    ? await getTargetInfos(page, budget).catch(() => undefined)
    : [];
  const fields = new Map<string, string | null>();
  const texts = new Map<string, string>();
  for (const condition of new Set(conditions)) {
    if (condition.kind === 'textChanges') {
      const key = scopedKey(condition.selector, condition.scope, condition.landmark);
      if (texts.has(key)) continue;
      const text = await readScopedText(
        page,
        condition.selector,
        condition.scope,
        condition.landmark,
        budget
      ).catch(() => undefined);
      if (text !== undefined) texts.set(key, text);
    } else if (condition.kind === 'fieldChanged') {
      const key = scopedKey(condition.selector, undefined, condition.landmark);
      if (fields.has(key)) continue;
      const state = await readScopedElementState(
        page,
        condition.selector,
        condition.landmark,
        budget
      ).catch(() => undefined);
      if (state !== undefined) fields.set(key, state.value);
    }
  }
  return {
    url,
    targetIds: targets?.map((target) => target.targetId) ?? [],
    targetsIncomplete: targets === undefined,
    fields: Object.fromEntries(fields),
    texts: Object.fromEntries(texts),
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Evaluate a single condition against the current page state
 */
export async function evaluateCondition(
  condition: Condition,
  page: Page,
  context: ConditionContext = {}
): Promise<MatchedCondition> {
  try {
    context.budget?.signal?.throwIfAborted();
    return await sampleCondition(condition, page, context);
  } catch {
    return incomplete(condition, 'Could not read condition state');
  }
}

function incomplete(condition: Condition, detail: string): MatchedCondition {
  return { condition, matched: false, incomplete: true, detail };
}

async function isVisible(page: Page, selectors: string[], budget?: ReadBudget): Promise<boolean> {
  if (pageObservation.has(page)) {
    const predicates = selectors.map((selector) => {
      const special = buildSpecialSelectorLookupExpression(selector, { includeHidden: true });
      return `bpElementVisible(${special ?? `deepQuery(${JSON.stringify(selector)})`})`;
    });
    const visible = await evaluate<unknown>(
      page,
      `(() => {
      ${DEEP_QUERY_SCRIPT}
      ${VISIBLE_PREDICATE_SCRIPT}
      return ${predicates.join(' || ') || 'false'};
    })()`,
      budget
    );
    if (typeof visible !== 'boolean') throw new Error('Could not read visibility');
    return visible;
  }
  for (const selector of selectors) {
    if (
      await read(
        (options) =>
          page.waitFor(selector, {
            timeout: 0,
            optional: true,
            state: 'visible',
            signal: options?.signal,
          }),
        budget
      )
    )
      return true;
  }
  return false;
}

export function networkConditionMatcher(
  condition: Extract<Condition, { kind: 'networkResponse' }>
) {
  const url = globToRegex(condition.urlPattern);
  const method = condition.method?.toUpperCase();
  return (request: { method?: string; url: string }) =>
    (!method || method === request.method) && url.test(request.url);
}

function sampleNetworkCondition(
  condition: Extract<Condition, { kind: 'networkResponse' }>,
  context: ConditionContext,
  requireUnique = false
): MatchedCondition {
  const { networkWindow, networkTracker, failureCheck } = context;
  const tracker = networkWindow ?? networkTracker;
  if (!tracker) return incomplete(condition, 'No network tracker active');
  const matches = networkConditionMatcher(condition);
  const eligible = (networkWindow?.getResponses(failureCheck) ?? tracker.getResponses()).filter(
    matches
  );
  if (
    requireUnique &&
    (eligible.length > 1 || (eligible.length && networkWindow?.hasPending(matches)))
  ) {
    return incomplete(condition, 'Several requests could satisfy the same condition');
  }
  const matched = eligible.some(
    (response) => condition.status === undefined || response.status === condition.status
  );
  if (!matched && networkWindow?.incomplete)
    return incomplete(condition, 'Network observation incomplete');
  return {
    condition,
    matched,
    detail: matched ? 'Network response matches pattern' : 'No correlated network response matched',
  };
}

async function sampleCondition(
  condition: Condition,
  page: Page,
  context: ConditionContext
): Promise<MatchedCondition> {
  const { budget } = context;
  switch (condition.kind) {
    case 'urlMatches': {
      const currentUrl = await readUrl(page, budget);
      if (!currentUrl) return incomplete(condition, 'Could not read current URL');
      // Existing outcome conditions used glob semantics. Keep that default;
      // callers opt into exact/origin_path/contains explicitly.
      const matched = matchUrl(
        currentUrl,
        condition.pattern,
        condition.mode ?? condition.match ?? 'glob'
      );
      return {
        condition,
        matched,
        detail: matched ? 'URL matches pattern' : 'URL does not match pattern',
      };
    }

    case 'elementVisible':
    case 'elementHidden': {
      const selectors = Array.isArray(condition.selector)
        ? condition.selector
        : [condition.selector];
      const visible = await isVisible(page, selectors, budget);
      const wantVisible = condition.kind === 'elementVisible';
      return {
        condition,
        matched: visible === wantVisible,
        detail: visible
          ? wantVisible
            ? 'Element is visible'
            : 'Element is still visible'
          : 'Element is hidden or not found',
      };
    }

    case 'textAppears': {
      const text = await readScopedText(
        page,
        condition.selector,
        condition.scope,
        condition.landmark,
        budget
      );
      const matched = matchText(text, condition.text, condition.mode ?? condition.match);
      return {
        condition,
        matched,
        detail: matched ? 'Expected text found' : 'Expected text not found in page content',
      };
    }

    case 'textChanges': {
      const key = scopedKey(condition.selector, condition.scope, condition.landmark);
      const before = context.beforeState?.texts[key];
      if (typeof before !== 'string') return incomplete(condition, 'No before-text captured');
      const text = await readScopedText(
        page,
        condition.selector,
        condition.scope,
        condition.landmark,
        budget
      );
      const mode = condition.mode ?? condition.match;
      const matched =
        before !== text &&
        (condition.from === undefined || matchText(before, condition.from, mode ?? 'exact')) &&
        (condition.to === undefined ||
          (!matchText(before, condition.to, mode) && matchText(text, condition.to, mode)));
      return {
        condition,
        matched,
        detail: matched ? 'Text changed to expected state' : 'No matching text transition',
      };
    }

    case 'networkResponse': {
      return sampleNetworkCondition(condition, context);
    }

    case 'stateSignatureChanges': {
      const isStructure = condition.mode === 'structure';
      // Compare like-for-like: a structural condition must diff against the
      // structural before-signature (and text against the text one). Comparing
      // a structural "after" to a text "before" would always report a change.
      const beforeSignature = isStructure
        ? context.beforeStructureSignature
        : context.beforeSignature;
      if (!beforeSignature) {
        return incomplete(condition, 'No before-signature captured');
      }
      const afterSignature = isStructure
        ? await readStructureSignature(page, budget)
        : await captureStateSignature(page, budget);
      if (!afterSignature) return incomplete(condition, 'Could not read page signature');
      const matched = afterSignature !== beforeSignature;
      return {
        condition,
        matched,
        detail: matched ? 'Page state changed' : 'Page state unchanged',
      };
    }

    case 'selectedTab': {
      const selector =
        condition.selector ?? '[role="tab"][aria-selected="true"], [aria-current="page"]';
      const visible = await isVisible(page, [firstSelector(selector)!], budget);
      if (!visible) return { condition, matched: false, detail: 'No selected tab is visible' };
      if (condition.name) {
        const text = await readScopedText(page, selector, undefined, condition.landmark, budget);
        const matched = text.trim() === condition.name;
        return {
          condition,
          matched,
          detail: matched
            ? `Selected tab is "${condition.name}"`
            : `Selected tab is not "${condition.name}"`,
        };
      }
      return { condition, matched: true, detail: 'Selected tab is visible' };
    }

    case 'fieldValue': {
      const actual = await readScopedElementState(
        page,
        condition.selector,
        condition.landmark,
        budget
      );
      const matched = actual.value === condition.value;
      return {
        condition,
        matched,
        detail: matched ? 'Field value matches exactly' : 'Field value differs',
      };
    }

    case 'checkbox':
    case 'switch': {
      const actual = await readScopedElementState(
        page,
        condition.selector,
        condition.landmark,
        budget
      );
      const matched = actual.checked === condition.checked;
      return {
        condition,
        matched,
        detail: matched
          ? `${condition.kind} state matches`
          : `${condition.kind} is ${String(actual.checked)}`,
      };
    }

    case 'elementEnabled': {
      const actual = await readScopedElementState(
        page,
        condition.selector,
        condition.landmark,
        budget
      );
      const expected = condition.enabled ?? true;
      const matched = actual.exists !== false && !actual.disabled === expected;
      return {
        condition,
        matched,
        detail: matched
          ? `Element is ${expected ? 'enabled' : 'disabled'}`
          : `Element is ${actual.disabled ? 'disabled' : 'enabled'}`,
      };
    }

    case 'targetCount': {
      const targets = await getTargetInfos(page, budget);
      const count = targets.filter((target) => target.type === (condition.type ?? 'page')).length;
      const matched = count === condition.count;
      return {
        condition,
        matched,
        detail: `Target count is ${count}; expected ${condition.count}`,
      };
    }

    case 'newTarget': {
      if (!context.beforeState || context.beforeState.targetsIncomplete) {
        return incomplete(condition, 'No before-targets captured');
      }
      const targets = await getTargetInfos(page, budget);
      const before = new Set(context.beforeState.targetIds);
      const candidate = targets.find(
        (target) =>
          !before.has(target.targetId) &&
          (!condition.targetId || target.targetId === condition.targetId) &&
          (!condition.openerTargetId || target.openerId === condition.openerTargetId) &&
          (!condition.type || target.type === condition.type) &&
          (!condition.url || target.url.includes(condition.url))
      );
      return {
        condition,
        matched: candidate !== undefined,
        detail: candidate
          ? `New target ${candidate.targetId} exists`
          : 'No matching new target exists',
      };
    }

    case 'urlChanged': {
      const current = await readUrl(page, budget);
      const before = context.beforeState?.url;
      if (!current || !before)
        return incomplete(condition, 'Could not compare before and current URLs');
      const matched =
        before !== undefined &&
        current !== before &&
        (condition.from === undefined || matchUrl(before, condition.from, condition.mode));
      return {
        condition,
        matched,
        detail: matched
          ? 'URL changed from captured state'
          : 'URL did not change from captured state',
      };
    }

    case 'fieldChanged': {
      const key = scopedKey(condition.selector, undefined, condition.landmark);
      const before = context.beforeState?.fields[key];
      if (before === undefined) return incomplete(condition, 'No before-field value captured');
      const actual = await readScopedElementState(
        page,
        condition.selector,
        condition.landmark,
        budget
      );
      const matched =
        before !== undefined &&
        before !== actual.value &&
        (condition.from === undefined || before === condition.from) &&
        (condition.to === undefined || actual.value === condition.to);
      return {
        condition,
        matched,
        detail: matched ? 'Field changed' : 'Field did not change from captured state',
      };
    }

    default: {
      const _exhaustive: never = condition;
      return { condition: _exhaustive, matched: false, detail: 'Unknown condition kind' };
    }
  }
}

export interface OutcomeConditions {
  expectAny?: Condition[];
  expectAll?: Condition[];
  failIf?: Condition[];
  dangerous?: boolean;
}

export function hasPositiveExpectation(options: OutcomeConditions): boolean {
  return Boolean(options.expectAny?.length || options.expectAll?.length);
}

export function hasOutcomeConditions(options: OutcomeConditions): boolean {
  return hasPositiveExpectation(options) || Boolean(options.failIf?.length);
}

/** Conditions whose matching value can contribute fresh record evidence. */
export function hasScopedState(condition: Condition): boolean {
  switch (condition.kind) {
    case 'textAppears':
    case 'textChanges':
      return Boolean(
        condition.selector ||
          condition.scope?.selector ||
          condition.landmark ||
          condition.scope?.landmark
      );
    case 'elementVisible':
    case 'elementHidden':
    case 'fieldChanged':
    case 'fieldValue':
    case 'checkbox':
    case 'switch':
    case 'elementEnabled':
      return true;
    case 'urlMatches':
      return (
        condition.mode === 'exact' ||
        condition.mode === 'origin_path' ||
        condition.match === 'exact' ||
        condition.match === 'origin_path'
      );
    default:
      return false;
  }
}

function freshProof(result: MatchedCondition, context: ConditionContext): boolean {
  if (!result.matched) return false;
  const { condition } = result;
  if (condition.kind === 'networkResponse') {
    // A write response can prove a caller's exact endpoint. Generic status
    // matches and passive reads can only support another proof.
    const method = condition.method?.toUpperCase();
    if (
      !method ||
      !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
      condition.urlPattern.includes('*')
    )
      return false;
    const matches = networkConditionMatcher(condition);
    const responses = context.networkWindow?.getResponses().filter(matches) ?? [];
    const status = responses[0]?.status;
    return responses.length === 1 && status !== undefined && status >= 200 && status < 300;
  }
  return (
    hasScopedState(condition) &&
    (condition.kind === 'textChanges' ||
      condition.kind === 'fieldChanged' ||
      context.beforeMatches?.get(condition) === false)
  );
}

/** Evaluate one sample. Check explicit failures before looking for a success branch. */
export async function evaluateOutcome(
  page: Page,
  options: OutcomeConditions & ConditionContext
): Promise<{
  outcomeStatus: OutcomeStatus;
  matchedConditions: MatchedCondition[];
  retrySafe: boolean;
}> {
  const { expectAny = [], expectAll = [], failIf = [], dangerous = false } = options;
  const matchedConditions: MatchedCondition[] = [];
  const sample = new Map<string, MatchedCondition>();
  const result = (outcomeStatus: OutcomeStatus) => ({
    outcomeStatus,
    matchedConditions,
    retrySafe: !dangerous,
  });
  const check = async (condition: Condition, failureCheck = false) => {
    const key = JSON.stringify(condition);
    let checked = sample.get(key);
    if (!checked) {
      checked =
        condition.kind === 'networkResponse' && !options.budget?.signal?.aborted
          ? sampleNetworkCondition(
              condition,
              { ...options, failureCheck },
              dangerous && !failureCheck
            )
          : await evaluateCondition(condition, page, options);
      sample.set(key, checked);
    }
    const match = { ...checked, condition };
    matchedConditions.push(match);
    return match;
  };

  let incompleteFailure = false;
  for (const condition of failIf) {
    const failure = await check(condition, true);
    if (failure.matched) return result('failed');
    incompleteFailure ||= failure.incomplete === true;
  }

  const ambiguous = dangerous ? 'unsafe_to_retry' : 'ambiguous';
  const all = [];
  for (const condition of expectAll) all.push(await check(condition));
  if (all.some((match) => !match.matched)) return result(ambiguous);

  const any = [];
  for (const condition of expectAny) any.push(await check(condition));
  if ((any.length > 0 && !any.some((match) => match.matched)) || incompleteFailure) {
    return result(ambiguous);
  }
  if (dangerous && ![...all, ...any].some((match) => freshProof(match, options))) {
    return result('unsafe_to_retry');
  }
  return result('success');
}
