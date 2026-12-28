import type { DeltaChange } from '../browser/delta.ts';
import type { Page } from '../browser/page.ts';
import { DEFAULT_POLL_INTERVAL_MS, remainingTime, sleepWithinDeadline } from '../core/budget.ts';
import { now as clockNow } from '../runtime/clock.ts';
import { isHttpMethod } from '../utils/strings.ts';
import {
  type ConditionContext,
  captureBeforeState,
  captureStateSignature,
  evaluateCondition,
  evaluateOutcome,
  hasOutcomeConditions,
  hasScopedState,
  INTERRUPTED,
  networkConditionMatcher,
  type OutcomeConditions,
  readStructureSignature,
  type SampledCondition,
  sampleNetworkCondition,
} from './conditions.ts';
import { pageObservation } from './network-tracker.ts';
import type { Condition, StepObservation } from './types.ts';

type ObservationOptions = OutcomeConditions & { observeTimeoutMs?: number; pollInterval?: number };

type Outcome = Awaited<ReturnType<typeof evaluateOutcome>>;

function conditionsFor(options: OutcomeConditions): Condition[] {
  return [...(options.expectAll ?? []), ...(options.expectAny ?? []), ...(options.failIf ?? [])];
}

function emptyDiagnostics() {
  return {
    incomplete: false,
    overflow: false,
    pendingRequests: 0,
    failedRequests: 0,
    failures: [],
    pageErrorCount: 0,
    pageErrors: [],
  };
}

export function observationNotStarted(
  options: ObservationOptions,
  incomplete = false
): StepObservation | undefined {
  if (!hasOutcomeConditions(options) && options.observeTimeoutMs === undefined) return undefined;
  return {
    ...emptyDiagnostics(),
    elapsedMs: 0,
    samples: 0,
    incomplete,
    networkHistoryUnavailable: true,
  };
}

export function observationConfigError(options: ObservationOptions): string | undefined {
  for (const field of ['observeTimeoutMs', 'pollInterval'] as const) {
    const value = options[field];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      return `${field} must be a non-negative finite number.`;
    }
  }
  for (const condition of conditionsFor(options)) {
    if (
      condition.kind === 'networkResponse' &&
      condition.method !== undefined &&
      !isHttpMethod(condition.method)
    ) {
      return 'networkResponse method must be an HTTP method.';
    }
  }
  return undefined;
}

export function prepareObservation(
  page: Page,
  options: ObservationOptions,
  deadline: number,
  signal?: AbortSignal
) {
  const conditions = conditionsFor(options);
  if (conditions.length === 0 && options.observeTimeoutMs === undefined) return undefined;

  const source = pageObservation.get(page);
  const window = source?.tracker.open(source.frame());
  const context: ConditionContext = { networkWindow: window };
  return {
    observer: {
      capture: async () => {
        const budget = { deadline, signal };
        const beforeMatches = new Map<Condition, boolean>();
        const beforeState = await captureBeforeState(page, conditions, budget);
        const beforeSignature = conditions.some(
          (c) => c.kind === 'stateSignatureChanges' && c.mode !== 'structure'
        )
          ? await captureStateSignature(page, budget)
          : undefined;
        const beforeStructureSignature = conditions.some(
          (c) => c.kind === 'stateSignatureChanges' && c.mode === 'structure'
        )
          ? await readStructureSignature(page, budget).catch(() => undefined)
          : undefined;
        if (options.dangerous) {
          const seen = new Map<string, boolean | undefined>();
          for (const condition of [...(options.expectAll ?? []), ...(options.expectAny ?? [])]) {
            if (
              !hasScopedState(condition) ||
              condition.kind === 'textChanges' ||
              condition.kind === 'fieldChanged'
            )
              continue;
            const key = JSON.stringify(condition);
            if (!seen.has(key)) {
              const before = await evaluateCondition(condition, page, { budget });
              seen.set(key, before.incomplete ? undefined : before.matched);
            }
            const matched = seen.get(key);
            if (matched !== undefined) beforeMatches.set(condition, matched);
          }
        }
        Object.assign(context, {
          beforeState,
          beforeSignature,
          beforeStructureSignature,
          beforeMatches,
        });
      },
      arm: () => window?.arm(),
    },
    close: () => {
      if (window) source?.tracker.close(window);
    },
    observe: async (
      hostDeadline: number,
      sample: boolean
    ): Promise<{
      outcome?: Outcome;
      observation: StepObservation;
    }> => {
      const start = clockNow();
      const hasConditions = hasOutcomeConditions(options);
      const timeout = options.observeTimeoutMs ?? (hasConditions ? 2000 : 0);
      const deadline = Math.min(
        hostDeadline,
        start + (timeout === 0 ? DEFAULT_POLL_INTERVAL_MS : timeout)
      );
      const interval = options.pollInterval ?? DEFAULT_POLL_INTERVAL_MS;
      const failIf = options.failIf ?? [];
      let samples = 0;
      const ambiguous = options.dangerous ? 'unsafe_to_retry' : 'ambiguous';
      let completedReadMs = 0;
      let guardReadMs = 1;
      let outcome: Outcome | undefined;
      let cutOff = false;
      const networkMayChangeVerdict = (conditions: Condition[]) => {
        const network = conditions.filter((c) => c.kind === 'networkResponse');
        return (
          network.length > 0 &&
          (!window ||
            window.incomplete ||
            network.some((condition) => window.hasPending(networkConditionMatcher(condition))))
        );
      };

      if (sample && !hasConditions && timeout > 0) {
        await sleepWithinDeadline(timeout, deadline, signal);
      }
      while (sample && hasConditions && remainingTime(deadline) > 0 && !signal?.aborted) {
        // Keep polling rejection guards after success, even if there is no
        // longer time to repeat a slower positive read. Network events stay
        // buffered through expiry, including while the last poll sleeps.
        const remaining = remainingTime(deadline);
        const guardsOnly = outcome?.outcomeStatus === 'success' && remaining <= completedReadMs;
        if (guardsOnly && remaining <= guardReadMs) {
          await sleepWithinDeadline(remaining, deadline, signal);
          continue;
        }
        samples++;
        const sampleStart = clockNow();
        const result = await evaluateOutcome(page, {
          ...(guardsOnly ? { failIf } : options),
          ...context,
          budget: { deadline, signal },
        });
        const readMs = Math.max(1, clockNow() - sampleStart);
        // A page read cut off by the deadline says nothing against the last complete proof.
        // A completed contradiction or ambiguous network evidence in this sample still does.
        const unread = result.matchedConditions.filter((match) => match.incomplete);
        const unmet = result.matchedConditions
          .slice(failIf.length)
          .filter((match) => !match.matched);
        if (
          outcome?.outcomeStatus === 'success' &&
          result.outcomeStatus !== 'failed' &&
          unread.length > 0 &&
          unread.every((match) => (match as SampledCondition)[INTERRUPTED]) &&
          unmet.every((match) => match.incomplete) &&
          !signal?.aborted
        ) {
          cutOff = true;
          break;
        }
        if (guardsOnly) {
          guardReadMs = Math.max(guardReadMs, readMs);
          // A clean guard check preserves the last complete positive proof.
          if (result.outcomeStatus !== 'success') {
            outcome = {
              ...result,
              outcomeStatus: result.outcomeStatus === 'failed' ? 'failed' : ambiguous,
              retrySafe: !options.dangerous,
            };
            break;
          }
        } else {
          outcome = result;
          if (
            outcome.outcomeStatus === 'failed' ||
            (outcome.outcomeStatus === 'success' && failIf.length === 0) ||
            timeout === 0
          )
            break;
          if (outcome.outcomeStatus === 'success')
            completedReadMs = Math.max(completedReadMs, readMs);
        }
        if (!(await sleepWithinDeadline(interval, deadline, signal))) break;
      }

      // Network evidence can arrive between the last browser read and the deadline.
      // Checking the buffered events requires no new browser reads.
      if (
        sample &&
        outcome?.outcomeStatus !== 'failed' &&
        timeout > 0 &&
        !signal?.aborted &&
        remainingTime(deadline) === 0
      ) {
        for (const condition of failIf) {
          if (condition.kind !== 'networkResponse') continue;
          const verdict = await evaluateCondition(condition, page, {
            ...context,
            failureCheck: true,
          });
          if (verdict.matched) {
            outcome = {
              outcomeStatus: 'failed',
              matchedConditions: [verdict],
              retrySafe: !options.dangerous,
            };
            break;
          }
        }
        // A second matching request makes it unclear which one the action caused.
        const repeated =
          options.dangerous && outcome?.outcomeStatus === 'success'
            ? outcome.matchedConditions.flatMap(({ condition, matched }) => {
                if (condition.kind !== 'networkResponse' || !matched) return [];
                const verdict = sampleNetworkCondition(condition, context, true);
                return verdict.incomplete ? [verdict] : [];
              })
            : [];
        if (repeated.length > 0) {
          outcome = {
            outcomeStatus: ambiguous,
            matchedConditions: repeated,
            retrySafe: false,
          };
        }
      }

      const diagnostics = window?.diagnostics() ?? emptyDiagnostics();
      const observationIncomplete =
        cutOff ||
        diagnostics.incomplete ||
        signal?.aborted === true ||
        (sample && hasConditions && samples === 0) ||
        outcome?.matchedConditions.some((result) => result.incomplete) === true ||
        (sample && networkMayChangeVerdict(conditions));
      if (
        sample &&
        hasConditions &&
        (!outcome ||
          (outcome.outcomeStatus === 'success' &&
            (signal?.aborted ||
              networkMayChangeVerdict(failIf) ||
              (diagnostics.incomplete && conditions.some((c) => c.kind === 'networkResponse')))))
      ) {
        outcome = {
          outcomeStatus: ambiguous,
          matchedConditions: outcome?.matchedConditions ?? [],
          retrySafe: !options.dangerous,
        };
      }
      const changes = new Set<DeltaChange['kind']>();
      for (const match of outcome?.matchedConditions ?? []) {
        if (!match.matched) continue;
        if (match.condition.kind === 'textChanges') changes.add('text_changed');
        if (match.condition.kind === 'fieldChanged') changes.add('field_changed');
        if (match.condition.kind === 'urlChanged') changes.add('url');
      }
      return {
        outcome,
        observation: {
          ...diagnostics,
          elapsedMs: clockNow() - start,
          samples,
          incomplete: observationIncomplete,
          networkHistoryUnavailable: true,
          ...(changes.size > 0 ? { delta: { changes: [...changes] } } : {}),
        },
      };
    },
  };
}
