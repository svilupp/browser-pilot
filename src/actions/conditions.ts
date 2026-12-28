/**
 * Condition evaluation for outcome-based execution
 */

import type { Page } from '../browser/page.ts';
import { captureStructureSignature } from '../browser/signature.ts';
import { buildSpecialSelectorLookupExpression } from '../browser/special-selectors.ts';
import type { DispatchState, SnapshotNode } from '../browser/types.ts';
import type { CDPSendOptions } from '../cdp/client.ts';
import type { AXNode, TargetInfo } from '../cdp/protocol.ts';
import { readWithinDeadline, remainingTime } from '../core/budget.ts';
import { CapabilityError } from '../core/ports.ts';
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
  /** Elements each selector could read before the action. Unreadable selectors are left out. */
  matchCounts?: Record<string, number>;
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

/** One selector alternative. Condition selector arrays are read in author order. */
interface ReadTarget {
  selector?: string;
  scope?: string;
}

function readTargets(selector?: string | string[], scope?: AssertionScope): ReadTarget[] {
  const list = (value?: string | string[]) =>
    Array.isArray(value) ? (value.length > 0 ? value : [undefined]) : [value];
  return list(scope?.selector).flatMap((scopeSelector) =>
    list(selector).map((target) => ({ selector: target, scope: scopeSelector }))
  );
}

/** The selector cannot be read here, so another alternative may still answer. */
class UnreadableSelectorError extends Error {}

/**
 * Read alternatives in order until one finds its element. Without a hit, an
 * alternative that could not be read leaves the state unknown, not absent.
 */
async function readFirst<T extends { found: boolean }>(
  targets: ReadTarget[],
  readTarget: (target: ReadTarget) => Promise<T>
): Promise<{ target?: ReadTarget; state: T }> {
  let first: T | undefined;
  let unreadable: UnreadableSelectorError | undefined;
  for (const target of targets) {
    try {
      const state = await readTarget(target);
      if (state.found) return { target, state };
      first ??= state;
    } catch (error) {
      if (!(error instanceof UnreadableSelectorError)) throw error;
      unreadable ??= error;
    }
  }
  if (unreadable || !first) throw unreadable ?? new Error('No selector to read');
  return { state: first };
}

function rejectInvalidSelector(value: unknown): void {
  if (typeof value === 'object' && value !== null && 'invalidSelector' in value)
    throw new UnreadableSelectorError(String(value.invalidSelector));
}

function targetName({ scope, selector }: ReadTarget): string {
  return [scope, selector].filter(Boolean).join(' >> ');
}

/** Name the alternative that answered an array condition. */
function usedSelector(targets: ReadTarget[], target?: ReadTarget): { selectorUsed?: string } {
  return targets.length > 1 && target ? { selectorUsed: targetName(target) } : {};
}

function landmarkSelector(landmark: string | undefined): string | undefined {
  if (!landmark) return undefined;
  const value = landmark.trim();
  if (!value) return undefined;
  if (value.startsWith('.') || value.startsWith('#') || value.startsWith('[')) return value;
  const safe = value.replace(/[^a-zA-Z0-9_-]/g, '');
  return safe ? `${safe},[role="${safe}"]` : undefined;
}

interface TextRead {
  text: string;
  /** An element supplied this text. */
  found: boolean;
  /** Nothing is left to read, unlike an element whose text was cleared. */
  gone: boolean;
  count: number;
}

async function readTextAt(
  page: Page,
  { selector: targetSelector, scope: scopeSelector }: ReadTarget,
  landmark?: string,
  budget?: ReadBudget
): Promise<TextRead> {
  const landmarkCss = landmarkSelector(landmark);
  const scoped = landmarkCss || scopeSelector;
  const isRef = targetSelector?.startsWith('ref:');
  if (typeof page.evaluate !== 'function' || (!scoped && (!pageObservation.has(page) || isRef))) {
    const text = await read(() => page.text(targetSelector), budget).catch((error: unknown) => {
      if (error instanceof CapabilityError && error.capability === 'STALE_REF')
        throw new UnreadableSelectorError(error.message);
      throw error;
    });
    const found = targetSelector === undefined || text !== '';
    return { text, found, gone: !found, count: found ? 1 : 0 };
  }
  const special =
    !scoped && targetSelector ? buildSpecialSelectorLookupExpression(targetSelector) : undefined;
  const value = await evaluate<unknown>(
    page,
    `(() => {
    ${DEEP_QUERY_SCRIPT}
    ${VISIBLE_PREDICATE_SCRIPT}
    try {
      const landmarkRoots = ${JSON.stringify(landmarkCss)}
        ? Array.from(document.querySelectorAll(${JSON.stringify(landmarkCss)}))
        : [document];
      const scopeSelector = ${JSON.stringify(scopeSelector ?? null)};
      const roots = scopeSelector
        ? landmarkRoots.flatMap((root) => Array.from(root.querySelectorAll(scopeSelector)))
        : landmarkRoots;
      const targetSelector = ${JSON.stringify(targetSelector ?? null)};
      const elements = (${
        special
          ? `[${special}]`
          : `targetSelector
        ? roots.flatMap((root) => ${scoped ? 'Array.from(root.querySelectorAll(targetSelector))' : '[deepQuery(targetSelector, root)]'})
        : roots.map(root => root.body ?? root)`
      }).filter(Boolean);
      const readable = elements${targetSelector && !scoped ? '.filter(bpElementVisible)' : ''};
      if (readable.length === 0)
        return { count: elements.length, gone: !elements.some((element) =>
          !(element.textContent || '').trim() &&
          element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) };
      const text = readable
        .map((element) => element.innerText || element.textContent || '').join('\\n');
      return ${
        scoped
          ? '{ text: text.trim(), count: readable.length }'
          : !targetSelector || special
            ? 'text'
            : '{ text, count: Math.max(1, document.querySelectorAll(targetSelector).length) }'
      };
    } catch (error) {
      if (error?.name === 'SyntaxError') return { invalidSelector: String(error.message) };
      throw error;
    }
  })()`,
    budget
  );
  if (typeof value === 'string') return { text: value, found: true, gone: false, count: 1 };
  rejectInvalidSelector(value);
  const state = (value ?? {}) as { text?: unknown; count?: unknown; gone?: unknown };
  if (typeof state.text === 'string')
    return { text: state.text, found: true, gone: false, count: Number(state.count) };
  if (typeof state.gone !== 'boolean') throw new Error('Could not read page text');
  return { text: '', found: false, gone: state.gone, count: Number(state.count) };
}

export async function readScopedText(
  page: Page,
  selector?: string | string[],
  scope?: AssertionScope,
  landmark?: string,
  budget?: ReadBudget
): Promise<string> {
  const { state } = await readFirst(readTargets(selector, scope), (target) =>
    readTextAt(page, target, landmark ?? scope?.landmark, budget)
  );
  return state.text;
}

interface ElementStateRead {
  value: string | null;
  checked: boolean | null;
  disabled: boolean;
  text: string;
  exists?: boolean;
}

async function readElementStateAt(
  page: Page,
  { selector }: ReadTarget,
  landmark?: string,
  budget?: ReadBudget
): Promise<ElementStateRead & { found: boolean; count: number }> {
  if (typeof page.evaluate !== 'function') {
    const text = await read(() => page.text(selector), budget);
    return { value: null, checked: null, disabled: false, text, found: true, count: 1 };
  }
  const landmarkCss = landmarkSelector(landmark);
  const value = await evaluate<unknown>(
    page,
    `(() => {
    const roots = ${JSON.stringify(landmarkCss)}
      ? Array.from(document.querySelectorAll(${JSON.stringify(landmarkCss)}))
      : [document];
    const selector = ${JSON.stringify(selector ?? '')};
    let elements;
    try {
      elements = roots.flatMap((root) => Array.from(root.querySelectorAll(selector)));
    } catch (error) {
      if (error?.name === 'SyntaxError') return { invalidSelector: String(error.message) };
      throw error;
    }
    const input = elements[0];
    if (!input) return null;
    const ariaChecked = input.getAttribute('aria-checked');
    return {
      count: elements.length,
      value: 'value' in input ? String(input.value ?? '') : null,
      checked: 'checked' in input ? Boolean(input.checked) : ariaChecked === 'true' ? true : ariaChecked === 'false' ? false : null,
      disabled: Boolean(input.disabled) || input.getAttribute('aria-disabled') === 'true',
      text: String(input.innerText || input.textContent || '').trim(),
    };
  })()`,
    budget
  );
  if (value === null) {
    return {
      value: null,
      checked: null,
      disabled: false,
      text: '',
      exists: false,
      found: false,
      count: 0,
    };
  }
  rejectInvalidSelector(value);
  if (typeof value !== 'object') throw new Error('Could not read field state');
  const state = value as Record<string, unknown>;
  return {
    value: typeof state['value'] === 'string' ? state['value'] : null,
    checked: typeof state['checked'] === 'boolean' ? state['checked'] : null,
    disabled: state['disabled'] === true,
    text: typeof state['text'] === 'string' ? state['text'] : '',
    exists: true,
    found: true,
    count: typeof state['count'] === 'number' ? state['count'] : 1,
  };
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
  const { state } = await readFirst(readTargets(selector), (target) =>
    readElementStateAt(page, target, landmark, budget)
  );
  const { found: _found, count: _count, ...result } = state;
  return result;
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

function targetKey({ selector = '', scope }: ReadTarget, landmark?: string): string {
  const landmarkCss = landmarkSelector(landmark);
  return scope || landmarkCss ? JSON.stringify([selector, scope, landmarkCss]) : selector;
}

function countKey(kind: 'text' | 'field', target: ReadTarget, landmark?: string): string {
  return JSON.stringify([kind, targetKey(target, landmark)]);
}

/** Marks a match that the action may only have revealed. Never serialized. */
const REVEALED = Symbol('revealed');

/** The deadline cut this read off, so it says nothing about the page. */
export const INTERRUPTED = Symbol('interrupted');

export interface SampledCondition extends MatchedCondition {
  [REVEALED]?: true;
  [INTERRUPTED]?: true;
}

/** The selector that answered before is gone and one that already had an element took over. */
function tookOver(
  kind: 'text' | 'field',
  targets: ReadTarget[],
  target: ReadTarget | undefined,
  landmark: string | undefined,
  before: AssertionBeforeState | undefined
): boolean {
  if (!target || targets.indexOf(target) === 0) return false;
  const count = (candidate: ReadTarget) =>
    before?.matchCounts?.[countKey(kind, candidate, landmark)];
  if (count(target) === 0) return false;
  return (
    !before?.matchCounts ||
    targets.slice(0, targets.indexOf(target)).some((candidate) => (count(candidate) ?? 0) > 0)
  );
}

/** The same selector lost an element, so it may now read a different one. */
function lostMatch(
  kind: 'text' | 'field',
  target: ReadTarget | undefined,
  count: number,
  landmark: string | undefined,
  before: AssertionBeforeState | undefined
): boolean {
  return Boolean(target && count < (before?.matchCounts?.[countKey(kind, target, landmark)] ?? 0));
}

function revealed(
  kind: 'text' | 'field',
  targets: ReadTarget[],
  target: ReadTarget | undefined,
  count: number,
  landmark: string | undefined,
  { beforeState }: ConditionContext
): { [REVEALED]?: true } {
  return tookOver(kind, targets, target, landmark, beforeState) ||
    lostMatch(kind, target, count, landmark, beforeState)
    ? { [REVEALED]: true }
    : {};
}

function conditionTargets(condition: Condition) {
  switch (condition.kind) {
    case 'textAppears':
    case 'textChanges':
      return {
        kind: 'text' as const,
        targets: readTargets(condition.selector, condition.scope),
        landmark: condition.landmark ?? condition.scope?.landmark,
      };
    case 'fieldChanged':
    case 'fieldValue':
    case 'checkbox':
    case 'switch':
    case 'elementEnabled':
      return {
        kind: 'field' as const,
        targets: readTargets(condition.selector),
        landmark: condition.landmark,
      };
    default:
      return undefined;
  }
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
  const matchCounts = new Map<string, number>();
  for (const condition of new Set(conditions)) {
    const reads = conditionTargets(condition);
    const transition = condition.kind === 'textChanges' || condition.kind === 'fieldChanged';
    if (!reads || (!transition && !hasScopedState(condition))) continue;
    const { kind, targets: alternatives, landmark } = reads;
    // Read every alternative: a later one may answer after the action.
    for (const target of alternatives) {
      const key = targetKey(target, landmark);
      if (kind === 'text') {
        const state = await readTextAt(page, target, landmark, budget).catch(() => undefined);
        if (!state) continue;
        if (transition && !texts.has(key)) texts.set(key, state.text);
        matchCounts.set(countKey(kind, target, landmark), state.found ? state.count : 0);
      } else {
        const state = await readElementStateAt(page, target, landmark, budget).catch(
          () => undefined
        );
        if (!state) continue;
        if (transition && !fields.has(key)) fields.set(key, state.value);
        matchCounts.set(countKey(kind, target, landmark), state.count);
      }
    }
  }
  return {
    url,
    targetIds: targets?.map((target) => target.targetId) ?? [],
    targetsIncomplete: targets === undefined,
    fields: Object.fromEntries(fields),
    texts: Object.fromEntries(texts),
    ...(matchCounts.size > 0 ? { matchCounts: Object.fromEntries(matchCounts) } : {}),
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
  } catch (error) {
    const result: SampledCondition = incomplete(condition, 'Could not read condition state');
    const { budget } = context;
    if (
      budget &&
      !budget.signal?.aborted &&
      (remainingTime(budget.deadline) === 0 ||
        (error instanceof CapabilityError && error.capability === 'deadline'))
    )
      result[INTERRUPTED] = true;
    return result;
  }
}

function incomplete(condition: Condition, detail: string): MatchedCondition {
  return { condition, matched: false, incomplete: true, detail };
}

async function isVisible(page: Page, selectors: string[], budget?: ReadBudget): Promise<boolean> {
  if (pageObservation.has(page)) {
    const predicates = selectors.map((selector) => {
      const special = buildSpecialSelectorLookupExpression(selector, { includeHidden: true });
      return `() => bpElementVisible(${special ?? `deepQuery(${JSON.stringify(selector)})`})`;
    });
    const visible = await evaluate<unknown>(
      page,
      `(() => {
      ${DEEP_QUERY_SCRIPT}
      ${VISIBLE_PREDICATE_SCRIPT}
      let invalid;
      for (const visible of [${predicates.join(', ')}]) {
        try {
          if (visible()) return true;
        } catch (error) {
          if (error?.name !== 'SyntaxError') throw error;
          invalid ??= { invalidSelector: String(error.message) };
        }
      }
      return invalid ?? false;
    })()`,
      budget
    );
    rejectInvalidSelector(visible);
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

export function sampleNetworkCondition(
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
): Promise<SampledCondition> {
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
      const targets = readTargets(condition.selector, condition.scope);
      const { target, state } = await readFirst(targets, (candidate) =>
        readTextAt(page, candidate, condition.landmark ?? condition.scope?.landmark, budget)
      );
      const matched = matchText(state.text, condition.text, condition.mode ?? condition.match);
      return {
        condition,
        matched,
        ...usedSelector(targets, target),
        ...revealed(
          'text',
          targets,
          target,
          state.count,
          condition.landmark ?? condition.scope?.landmark,
          context
        ),
        detail: matched ? 'Expected text found' : 'Expected text not found in page content',
      };
    }

    case 'textChanges': {
      const landmark = condition.landmark ?? condition.scope?.landmark;
      const targets = readTargets(condition.selector, condition.scope);
      const beforeText = (candidate: ReadTarget) =>
        context.beforeState?.texts[targetKey(candidate, landmark)];
      if (!targets.some((candidate) => typeof beforeText(candidate) === 'string'))
        return incomplete(condition, 'No before-text captured');
      const { target, state } = await readFirst(targets, async (candidate) => {
        const current = await readTextAt(page, candidate, landmark, budget);
        // An element whose text was cleared still answers, even if it collapsed.
        return { ...current, found: current.found || (!current.gone && !!beforeText(candidate)) };
      });
      // With nothing left to read, compare with the alternative that had text.
      const before = beforeText(target ?? targets.find(beforeText) ?? targets[0]!);
      if (typeof before !== 'string') return incomplete(condition, 'No before-text captured');
      const { text } = state;
      const mode = condition.mode ?? condition.match;
      const matched =
        before !== text &&
        (condition.from === undefined || matchText(before, condition.from, mode ?? 'exact')) &&
        (condition.to === undefined ||
          (!matchText(before, condition.to, mode) && matchText(text, condition.to, mode)));
      if (matched && !target)
        return incomplete(condition, 'Element disappeared, so its text cannot be compared');
      if (
        ((condition.to === undefined || matchText(text, condition.to, mode)) &&
          tookOver('text', targets, target, landmark, context.beforeState)) ||
        (matched && lostMatch('text', target, state.count, landmark, context.beforeState))
      )
        return incomplete(condition, 'The selector may now read a different element');
      return {
        condition,
        matched,
        ...usedSelector(targets, target),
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
      const targets = readTargets(selector);
      const { target } = await readFirst(targets, async (candidate) => ({
        found: await isVisible(page, [candidate.selector!], budget),
      }));
      if (!target) return { condition, matched: false, detail: 'No selected tab is visible' };
      const used = usedSelector(targets, target);
      if (condition.name) {
        const { text } = await readTextAt(page, target, condition.landmark, budget);
        const matched = text.trim() === condition.name;
        return {
          condition,
          matched,
          ...used,
          detail: matched
            ? `Selected tab is "${condition.name}"`
            : `Selected tab is not "${condition.name}"`,
        };
      }
      return { condition, matched: true, ...used, detail: 'Selected tab is visible' };
    }

    case 'fieldValue': {
      const targets = readTargets(condition.selector);
      const { target, state: actual } = await readFirst(targets, (candidate) =>
        readElementStateAt(page, candidate, condition.landmark, budget)
      );
      const matched = actual.value === condition.value;
      return {
        condition,
        matched,
        ...usedSelector(targets, target),
        ...revealed('field', targets, target, actual.count, condition.landmark, context),
        detail: matched ? 'Field value matches exactly' : 'Field value differs',
      };
    }

    case 'checkbox':
    case 'switch': {
      const targets = readTargets(condition.selector);
      const { target, state: actual } = await readFirst(targets, (candidate) =>
        readElementStateAt(page, candidate, condition.landmark, budget)
      );
      const matched = actual.checked === condition.checked;
      return {
        condition,
        matched,
        ...usedSelector(targets, target),
        ...revealed('field', targets, target, actual.count, condition.landmark, context),
        detail: matched
          ? `${condition.kind} state matches`
          : `${condition.kind} is ${String(actual.checked)}`,
      };
    }

    case 'elementEnabled': {
      const targets = readTargets(condition.selector);
      const { target, state: actual } = await readFirst(targets, (candidate) =>
        readElementStateAt(page, candidate, condition.landmark, budget)
      );
      const expected = condition.enabled ?? true;
      const matched = actual.exists !== false && !actual.disabled === expected;
      return {
        condition,
        matched,
        ...usedSelector(targets, target),
        ...revealed('field', targets, target, actual.count, condition.landmark, context),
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
      const targets = readTargets(condition.selector);
      const beforeValue = (candidate: ReadTarget) =>
        context.beforeState?.fields[targetKey(candidate, condition.landmark)];
      if (!targets.some((candidate) => beforeValue(candidate) !== undefined))
        return incomplete(condition, 'No before-field value captured');
      const { target, state: actual } = await readFirst(targets, (candidate) =>
        readElementStateAt(page, candidate, condition.landmark, budget)
      );
      const before = beforeValue(
        target ??
          targets.find((candidate) => typeof beforeValue(candidate) === 'string') ??
          targets[0]!
      );
      if (before === undefined) return incomplete(condition, 'No before-field value captured');
      const matched =
        before !== actual.value &&
        (condition.from === undefined || before === condition.from) &&
        (condition.to === undefined || actual.value === condition.to);
      // A field that appeared or disappeared has no value on one side to compare.
      if (matched && (before === null || actual.value === null)) {
        return incomplete(
          condition,
          before === null ? 'Field had no value before the action' : 'Field no longer has a value'
        );
      }
      const { landmark } = condition;
      if (
        ((condition.to === undefined || actual.value === condition.to) &&
          tookOver('field', targets, target, landmark, context.beforeState)) ||
        (matched && lostMatch('field', target, actual.count, landmark, context.beforeState))
      )
        return incomplete(condition, 'The selector may now read a different element');
      return {
        condition,
        matched,
        ...usedSelector(targets, target),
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
  if (!hasScopedState(condition)) return false;
  if (condition.kind === 'textChanges' || condition.kind === 'fieldChanged') return true;
  return context.beforeMatches?.get(condition) === false && !(result as SampledCondition)[REVEALED];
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
