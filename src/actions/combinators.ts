import { now as clockNow } from '../runtime/clock.ts';
/**
 * Condition combinators for multi-path waits
 */

import type { Page } from '../browser/page.ts';
import { DEFAULT_POLL_INTERVAL_MS, sleepWithinDeadline } from '../core/budget.ts';
import { type ConditionContext, evaluateCondition } from './conditions.ts';
import type { Condition, MatchedCondition } from './types.ts';

export interface CombinatorResult {
  matched: boolean;
  matchedConditions: MatchedCondition[];
  /** Which path won (for race/any) */
  winnerIndex?: number;
}

/**
 * any() — succeeds if ANY condition matches
 */
export async function conditionAny(
  conditions: Condition[],
  page: Page,
  context?: ConditionContext
): Promise<CombinatorResult> {
  const results: MatchedCondition[] = [];
  let winnerIndex: number | undefined;

  for (let i = 0; i < conditions.length; i++) {
    const result = await evaluateCondition(conditions[i]!, page, context);
    results.push(result);
    if (result.matched && winnerIndex === undefined) {
      winnerIndex = i;
    }
  }

  return {
    matched: winnerIndex !== undefined,
    matchedConditions: results,
    winnerIndex,
  };
}

/**
 * all() — succeeds only if ALL conditions match
 */
export async function conditionAll(
  conditions: Condition[],
  page: Page,
  context?: ConditionContext
): Promise<CombinatorResult> {
  const results: MatchedCondition[] = [];
  let allMatched = true;

  for (const condition of conditions) {
    const result = await evaluateCondition(condition, page, context);
    results.push(result);
    if (!result.matched) allMatched = false;
  }

  return {
    matched: allMatched,
    matchedConditions: results,
  };
}

/**
 * not() — inverts a single condition
 */
export async function conditionNot(
  condition: Condition,
  page: Page,
  context?: ConditionContext
): Promise<CombinatorResult> {
  const result = await evaluateCondition(condition, page, context);
  if (result.incomplete) return { matched: false, matchedConditions: [result] };
  return {
    matched: !result.matched,
    matchedConditions: [
      {
        condition: result.condition,
        matched: !result.matched,
        detail: result.matched
          ? `NOT: condition was true (inverted to false): ${result.detail}`
          : `NOT: condition was false (inverted to true): ${result.detail}`,
      },
    ],
  };
}

/**
 * race() — evaluates conditions with polling until one matches or timeout.
 * Returns the first condition to match.
 */
export async function conditionRace(
  conditions: Condition[],
  page: Page,
  options: ConditionContext & {
    timeout?: number;
    pollInterval?: number;
    signal?: AbortSignal;
  } = {}
): Promise<CombinatorResult> {
  const { timeout = 10000, pollInterval = DEFAULT_POLL_INTERVAL_MS } = options;
  const signal = options.signal ?? options.budget?.signal;
  const deadline = Math.min(
    clockNow() + (timeout === 0 ? DEFAULT_POLL_INTERVAL_MS : timeout),
    options.budget?.deadline ?? Infinity
  );
  const context = { ...options, budget: { deadline, signal } };
  let result: CombinatorResult;
  do {
    result = await conditionAny(conditions, page, context);
    if (result.matched || timeout === 0) break;
  } while (await sleepWithinDeadline(pollInterval, deadline, signal));
  return result;
}
