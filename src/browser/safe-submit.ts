import { now as clockNow } from '../runtime/clock.ts';
/**
 * Safe submit — submit with verification and outcome classification
 */

import { hasPositiveExpectation, POSITIVE_EXPECTATION_REQUIRED } from '../actions/conditions.ts';
import {
  observationConfigError,
  observationNotStarted,
  prepareObservation,
} from '../actions/observation.ts';
import type {
  Condition,
  MatchedCondition,
  OutcomeStatus,
  StepObservation,
} from '../actions/types.ts';
import { remainingTime } from '../core/budget.ts';
import { actionObservers } from './action-dispatch.ts';
import type { Page } from './page.ts';
import type { ActionReceipt, SubmitOptions } from './types.ts';

export interface SubmitAndVerifyOptions {
  /** Form selector to submit */
  selector: string | string[];
  /** Submit method */
  method?: 'enter' | 'click' | 'enter+click';
  /** Conditions that indicate success (any match) */
  expectAny?: Condition[];
  /** Conditions that all must match for success */
  expectAll?: Condition[];
  /** Conditions that indicate failure */
  failIf?: Condition[];
  /** Whether this is a dangerous/irreversible action */
  dangerous?: boolean;
  /** Require a stable submit target, optionally inside a unique CSS scope. */
  strictTarget?: SubmitOptions['strictTarget'];
  /** Input timeout, independent of the verification budget */
  timeout?: number;
  /** Verification timeout. Zero takes one immediate sample. */
  observeTimeoutMs?: number;
  pollInterval?: number;
  /** Absolute host deadline in epoch milliseconds. */
  deadline?: number;
  signal?: AbortSignal;
  /** Whether to wait for navigation after submit */
  waitForNavigation?: boolean | 'auto';
}

export interface SubmitAndVerifyResult {
  /** Whether submit was mechanically successful */
  submitted: boolean;
  /** Outcome classification */
  outcomeStatus: OutcomeStatus;
  /** Condition evaluation details */
  matchedConditions: MatchedCondition[];
  /** Whether safe to retry */
  retrySafe: boolean;
  /** Total time taken */
  durationMs: number;
  /** Error if submit failed mechanically */
  error?: string;
  receipt?: ActionReceipt;
  observation?: StepObservation;
}

/**
 * Submit a form and verify the outcome using conditions.
 * Never auto-retries — returns the outcome for the caller to decide.
 */
export async function submitAndVerify(
  page: Page,
  options: SubmitAndVerifyOptions
): Promise<SubmitAndVerifyResult> {
  const {
    selector,
    method = 'enter+click',
    dangerous = false,
    timeout = 30000,
    waitForNavigation = 'auto',
    deadline: hostDeadline = Infinity,
    signal,
  } = options;

  const startTime = clockNow();
  const actionDeadline = Math.min(startTime + timeout, hostDeadline);
  const refusal = (error: string): SubmitAndVerifyResult => ({
    submitted: false,
    outcomeStatus: 'failed',
    matchedConditions: [],
    retrySafe: !dangerous,
    durationMs: clockNow() - startTime,
    error,
    receipt: { dispatchState: 'not_dispatched', retrySafe: !dangerous, inputEventsSent: [] },
    observation: observationNotStarted(
      options,
      signal?.aborted || remainingTime(actionDeadline) === 0
    ),
  });
  if (dangerous && !hasPositiveExpectation(options)) return refusal(POSITIVE_EXPECTATION_REQUIRED);
  if (!Number.isFinite(timeout) || timeout < 0)
    return refusal('timeout must be a non-negative finite number.');
  const invalidObservation = observationConfigError(options);
  if (invalidObservation) return refusal(invalidObservation);
  if (signal?.aborted || remainingTime(actionDeadline) === 0)
    return refusal('Submit cancelled or timed out before dispatch');

  const prepared = await prepareObservation(page, options, actionDeadline, signal);
  try {
    const remaining = remainingTime(actionDeadline);
    if (signal?.aborted || remaining === 0)
      return refusal('Submit cancelled or timed out before dispatch');
    const submitOptions: SubmitOptions = {
      timeout: remaining,
      method,
      waitForNavigation,
      strictTarget: options.strictTarget ?? (dangerous ? true : undefined),
      signal,
    };
    if (prepared) actionObservers.set(submitOptions, prepared.arm);
    let submitted = false;
    let error: string | undefined;
    page.resetLastActionReceipt?.();
    try {
      submitted = await page.submit(selector, submitOptions);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    const receipt = page.getLastActionReceipt?.();
    const dispatched = receipt && receipt.dispatchState !== 'not_dispatched';
    const verified = await prepared?.observe(hostDeadline, submitted || Boolean(dispatched));
    return {
      submitted,
      outcomeStatus:
        verified?.outcome?.outcomeStatus ??
        (submitted ? 'success' : dangerous && dispatched ? 'unsafe_to_retry' : 'failed'),
      matchedConditions: verified?.outcome?.matchedConditions ?? [],
      retrySafe: receipt?.retrySafe ?? !dangerous,
      durationMs: clockNow() - startTime,
      error,
      receipt,
      observation: verified?.observation,
    };
  } finally {
    prepared?.close();
  }
}
