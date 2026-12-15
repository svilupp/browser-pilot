/**
 * Compile-only type test for outcome-based execution types.
 * This file is never executed — it only verifies that the public API types
 * compose correctly at compile time.
 */

import type {
  ActionOptions,
  Condition,
  MatchedCondition,
  OutcomeStatus,
  Step,
  StepResult,
} from '../../src/index.ts';

// --- Condition type discrimination ---

const urlCond: Condition = { kind: 'urlMatches', pattern: '**/dashboard*' };
const visCond: Condition = { kind: 'elementVisible', selector: '#toast' };
const hidCond: Condition = { kind: 'elementHidden', selector: ['.spinner', '.loading'] };
const textCond: Condition = { kind: 'textAppears', text: 'Success' };
const textSelCond: Condition = { kind: 'textAppears', selector: '#msg', text: 'Done' };
const changeCond: Condition = { kind: 'textChanges', to: 'Saved' };
const netCond: Condition = {
  kind: 'networkResponse',
  method: 'POST',
  urlPattern: '**/api/save',
  status: 200,
};
const stateCond: Condition = { kind: 'stateSignatureChanges' };

// --- Step with outcome fields ---

const stepWithOutcome: Step = {
  action: 'click',
  selector: '#save-btn',
  expectAny: [urlCond, visCond],
  expectAll: [hidCond, textCond],
  failIf: [{ kind: 'textAppears', text: 'Error' }],
  dangerous: true,
  observeTimeoutMs: 0,
  pollInterval: 100,
  strictTarget: { within: '#order-42' },
};

const directActionOptions: ActionOptions = { strictTarget: true };

const invalidStrictTarget: ActionOptions = {
  // @ts-expect-error strict targeting accepts true or a CSS scope
  strictTarget: false,
};

// --- Step without outcome (backward compatible) ---

const simpleStep: Step = {
  action: 'click',
  selector: '#btn',
};

// --- StepResult with outcome ---

const resultWithOutcome: StepResult = {
  index: 0,
  action: 'click',
  success: true,
  durationMs: 100,
  outcomeStatus: 'success',
  matchedConditions: [
    { condition: visCond, matched: true, detail: 'Element visible' },
    { condition: hidCond, matched: true },
  ],
  retrySafe: true,
  observation: {
    elapsedMs: 100,
    samples: 1,
    incomplete: false,
    overflow: false,
    networkHistoryUnavailable: true,
    pendingRequests: 0,
    failedRequests: 0,
    failures: [],
    pageErrorCount: 0,
    pageErrors: [],
  },
};

// --- OutcomeStatus exhaustiveness ---

function handleOutcome(status: OutcomeStatus): string {
  switch (status) {
    case 'success':
      return 'ok';
    case 'failed':
      return 'fail';
    case 'ambiguous':
      return 'maybe';
    case 'unsafe_to_retry':
      return 'stop';
  }
}

// --- Multi-selector conditions ---

const multiSelCond: Condition = { kind: 'elementVisible', selector: ['#a', '#b', '#c'] };

// --- MatchedCondition used directly ---

const matched: MatchedCondition = { condition: visCond, matched: true, detail: 'visible' };

// Suppress unused variable warnings
void urlCond;
void visCond;
void hidCond;
void textCond;
void textSelCond;
void changeCond;
void netCond;
void stateCond;
void stepWithOutcome;
void simpleStep;
void resultWithOutcome;
void handleOutcome;
void multiSelCond;
void matched;

void directActionOptions;
void invalidStrictTarget;

// JSON and direct library consumers share the same target and outcome contract.
const verifiedWrite: Step = {
  action: 'click',
  selector: '.save',
  strictTarget: { within: "[data-order-id='42']" },
  dangerous: true,
  timeout: 5000,
  retry: 0,
  observeTimeoutMs: 2000,
  expectAll: [
    {
      kind: 'networkResponse',
      method: 'POST',
      urlPattern: 'https://app.example/orders/42/save',
      status: 200,
    },
    {
      kind: 'textChanges',
      selector: "[data-order-id='42'] .status",
      from: 'Idle',
      to: 'Saved',
      mode: 'exact',
    },
  ],
  failIf: [
    {
      kind: 'networkResponse',
      method: 'POST',
      urlPattern: 'https://app.example/orders/42/save',
      status: 503,
    },
  ],
};
void verifiedWrite;
const refusal: StepResult['failureReason'] = 'ambiguous_target';
void refusal;
const samples: number | undefined = resultWithOutcome.observation?.samples;
void samples;
// @ts-expect-error A scope must be a CSS selector.
const invalidScope: Step['strictTarget'] = { within: 42 };
// @ts-expect-error Observation budgets are numbers of milliseconds.
const invalidBudget: Step['observeTimeoutMs'] = '2s';
void invalidScope;
void invalidBudget;
