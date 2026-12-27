# Batch Actions

Batch actions let you execute multiple browser operations in a single call, reducing latency and providing structured results.

## Why Batch?

Without batching, each action is a separate call:

```typescript
// 5 round trips
await page.goto('https://example.com');
await page.fill('#email', 'user@example.com');
await page.fill('#password', 'secret');
await page.click('#submit');
await page.waitForNavigation();
```

With batching, it's one call:

```typescript
// 1 round trip
const result = await page.batch([
  { action: 'goto', url: 'https://example.com' },
  { action: 'fill', selector: '#email', value: 'user@example.com' },
  { action: 'fill', selector: '#password', value: 'secret' },
  { action: 'click', selector: '#submit' },
  { action: 'wait', waitFor: 'navigation' },
]);
```

This is especially important for:
- AI agents (one tool call per sequence)
- High-latency connections
- Complex workflows

## Basic Usage

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://example.com' },
  { action: 'click', selector: '#button' },
  { action: 'snapshot' },
]);

console.log(result.success);        // true if all succeeded
console.log(result.totalDurationMs); // total time
console.log(result.steps);           // individual results
```

## Action Types

### Navigation

```typescript
{ action: 'goto', url: 'https://example.com' }
```

### Clicking

```typescript
{ action: 'click', selector: '#button' }
{ action: 'click', selector: ['#primary', '.fallback'] }
{ action: 'click', selector: '#optional', optional: true }
```

### Form Input

```typescript
// Fill (clears first)
{ action: 'fill', selector: '#email', value: 'user@example.com' }
{ action: 'fill', selector: '#email', value: 'user@example.com', clear: false }

// Type (character by character)
{ action: 'type', selector: '#search', value: 'query', delay: 50 }
```

### Selection

```typescript
// Native <select>
{ action: 'select', selector: '#country', value: 'US' }
{ action: 'select', selector: '#tags', value: ['a', 'b', 'c'] }

// Custom dropdown
{
  action: 'select',
  trigger: '.dropdown-trigger',
  option: '.dropdown-item',
  value: 'Option Text',
  match: 'text'  // or 'contains' or 'value'
}
```

### Checkboxes

```typescript
{ action: 'check', selector: '#agree' }
{ action: 'uncheck', selector: '#newsletter' }
```

### Form Submission

```typescript
// Tries Enter key, then click
{ action: 'submit', selector: '#form' }

// Specific method
{ action: 'submit', selector: '#form', method: 'enter' }
{ action: 'submit', selector: '#form', method: 'click' }
```

### Keyboard

```typescript
{ action: 'press', key: 'Enter' }
{ action: 'press', key: 'Escape' }
{ action: 'press', key: 'Tab' }

// With modifiers
{ action: 'press', key: 'a', modifiers: ['Control'] }
{ action: 'press', key: 'z', modifiers: ['Meta', 'Shift'] }

// Shortcut combo string
{ action: 'shortcut', combo: 'Control+a' }
{ action: 'shortcut', combo: 'Meta+Shift+z' }
```

### Focus & Hover

```typescript
{ action: 'focus', selector: '#input' }
{ action: 'hover', selector: '.menu-item' }
```

### Scrolling

```typescript
// Scroll element into view
{ action: 'scroll', selector: '#footer' }

// Scroll to coordinates
{ action: 'scroll', x: 0, y: 1000 }
```

### Waiting

```typescript
{ action: 'wait', selector: '.loaded', waitFor: 'visible' }
{ action: 'wait', selector: '.spinner', waitFor: 'hidden' }
{ action: 'wait', waitFor: 'navigation' }
{ action: 'wait', waitFor: 'networkIdle' }
{ action: 'waitForReady', any: ['main'], loadingHidden: '.spinner', stableForMs: 250 }
```

`waitForReady` combines selector/URL/predicate checks with optional loading-hidden and DOM
stability requirements. `networkIdle` only reports transport quiet; it does not prove that a
hydrated application has finished rendering.

### Content Extraction

```typescript
{ action: 'snapshot' }  // Returns accessibility tree
{ action: 'screenshot' }
{ action: 'screenshot', fullPage: true, format: 'jpeg', quality: 80 }
```

### Page State

```typescript
{ action: 'review' }   // Structured business state
{ action: 'delta' }    // Same page state as review
```

### JavaScript Evaluation

```typescript
{ action: 'evaluate', value: 'document.title' }
{ action: 'evaluate', value: '(() => { return someValue; })()' }
```

## Result Structure

```typescript
interface BatchResult {
  success: boolean;          // All steps succeeded?
  stoppedAtIndex?: number;   // Where it stopped (if failed)
  totalDurationMs: number;   // Total execution time
  steps: StepResult[];       // Individual results
}

interface StepResult {
  index: number;
  action: string;
  selector?: string | string[];
  selectorUsed?: string;     // Which selector worked
  success: boolean;
  durationMs: number;
  error?: string;
  failedSelectors?: Array<{ selector: string; reason: string }>;
  result?: unknown;          // For snapshot, screenshot, evaluate

  // Structured failure info (on failed steps)
  failureReason?: FailureReason;   // Classified failure type
  suggestion?: string;             // AI-friendly recovery suggestion
  coveringElement?: { tag: string; id?: string; className?: string }; // When reason is 'covered'
  hints?: FailureHint[];           // Alternative selectors to try

  // Outcome evaluation (when conditions specified)
  outcomeStatus?: OutcomeStatus;      // 'success' | 'failed' | 'ambiguous' | 'unsafe_to_retry'
  matchedConditions?: MatchedCondition[];  // Detailed condition results
  retrySafe?: boolean;                // Whether safe to auto-retry
  effect?: 'observe' | 'idempotent' | 'at_most_once';
  receipt?: { dispatchState: 'not_dispatched' | 'dispatched' | 'uncertain'; retrySafe: boolean; inputEventsSent: string[] };
  dispatchState?: 'not_dispatched' | 'dispatched' | 'uncertain';
  attempts?: number;
  retryDecisionReason?: string;
  observation?: StepObservation;
}

type FailureReason =
  | 'ambiguous_target' // Multiple matches or conflicting locators
  | 'missing'     // Element not found in DOM
  | 'hidden'      // Element exists but not visible
  | 'covered'     // Element blocked by another element
  | 'disabled'    // Element is disabled
  | 'readonly'    // Element is readonly
  | 'detached'    // Element removed from DOM during action
  | 'replaced'    // Element was replaced (unstable)
  | 'notEditable' // Not an editable field
  | 'timeout'     // Timed out waiting
  | 'navigation'  // Navigation failed
  | 'cdpError'    // Browser connection error
  | 'unknown';    // Unclassified error
```

For typed callers, import `FailureReason` and `StepObservation` from `browser-pilot`. Handle `ambiguous_target` by narrowing the locator to the intended record. A pending request, a truncated sample or a missing history window limits what the evidence can establish.

## Error Handling

### Stop on Failure (Default)

```typescript
const result = await page.batch([
  { action: 'click', selector: '#step1' },
  { action: 'click', selector: '#missing' },  // Fails here
  { action: 'click', selector: '#step3' },    // Never executed
], { onFail: 'stop' });

console.log(result.success);       // false
console.log(result.stoppedAtIndex); // 1
console.log(result.steps.length);   // 2 (steps 0 and 1)
```

### Continue on Failure

```typescript
const result = await page.batch([
  { action: 'click', selector: '#step1' },
  { action: 'click', selector: '#missing' },  // Fails, continues
  { action: 'click', selector: '#step3' },    // Still executed
], { onFail: 'continue' });

console.log(result.success);      // false (one step failed)
console.log(result.steps.length); // 3 (all steps attempted)
```

### Optional Steps

```typescript
const result = await page.batch([
  { action: 'click', selector: '#cookie-banner', optional: true },
  { action: 'click', selector: '#main-action' },
]);

// An absent banner is skipped before input. A rejected or uncertain
// dangerous write stops the workflow even with optional: true.
```

## Timeouts

```typescript
// Default timeout for all steps
const result = await page.batch(steps, { timeout: 10000 });

// Per-step timeout override
const result = await page.batch([
  { action: 'click', selector: '#fast', timeout: 1000 },
  { action: 'click', selector: '#slow', timeout: 30000 },
]);
```

## Extracting Results

### Snapshot Result

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://example.com' },
  { action: 'snapshot' },
]);

const snapshot = result.steps[1].result as PageSnapshot;
console.log(snapshot.title);
console.log(snapshot.interactiveElements);
```

### Screenshot Result

```typescript
const result = await page.batch([
  { action: 'screenshot', format: 'png' },
]);

const base64 = result.steps[0].result as string;
await writeFile('screenshot.png', Buffer.from(base64, 'base64'));
```

### Evaluate Result

```typescript
const result = await page.batch([
  { action: 'evaluate', value: 'document.querySelectorAll("a").length' },
]);

const linkCount = result.steps[0].result as number;
```

## Assertions

Assertion steps let you verify page state inside a batch, eliminating extra round trips:

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://example.com/login' },
  { action: 'fill', selector: '#email', value: 'user@example.com' },
  { action: 'fill', selector: '#password', value: 'secret' },
  { action: 'submit', selector: 'form' },
  { action: 'assertUrl', expect: '/dashboard' },
  { action: 'assertText', expect: 'Welcome', selector: 'h1' },
]);
// result.success is false if any assertion fails
```

Available page-state assertions include `assertVisible`, `assertExists`, `assertText`,
`assertUrl`, and `assertValue`. Trace-backed assertions (`assertNoConsoleErrors`,
`assertTextChanged`, `assertPermission`, and `assertMediaTrackLive`) are also available, as are
the `review` and `delta` read actions.

## Outcome Conditions

Use the [order save example](../examples/save-order.json) with `bp exec -s orders --json -f save-order.json` or pass the same array to `page.batch`. Replace the origin, order ID and status labels with the application's contract. The click targets one record. Verification requires both a matching POST response and a fresh transition on that record.

```typescript
const row = "[data-order-id='42']";
const urlPattern = 'https://app.example/orders/42/save';
const result = await page.batch([{
  action: 'click',
  selector: '.save',
  strictTarget: { within: row },
  dangerous: true,
  timeout: 10000,
  retry: 0,
  observeTimeoutMs: 2000,
  expectAll: [
    { kind: 'networkResponse', method: 'POST', urlPattern, status: 200 },
    { kind: 'textChanges', selector: row + ' .status', from: 'Idle', to: 'Saved', mode: 'exact' },
  ],
  failIf: [{ kind: 'networkResponse', method: 'POST', urlPattern, status: 503 }],
}]);
```

Check `result.steps[0]` before continuing. A 503 is a rejection even if the UI briefly says Saved. If the server committed the change but the response was lost, the result may be `unsafe_to_retry`. Read order 42 again by its business key. Resume only after reconciling the write. An action ID identifies an attempt and cannot deduplicate a request at the server.

Chrome can take several seconds to acknowledge native pointer movement in a background tab. Budget time for both input and observation. BP keeps the tab in the background and checks the receiver again before pressing. An expired deadline stops the press. For writes that must be unique on the server, use an application idempotency key.

### Condition Kinds

| Kind | Fields | What it checks |
|------|--------|---------------|
| `urlMatches` | `pattern: string` | Current URL matches glob |
| `elementVisible` | `selector: string \| string[]` | Element is visible |
| `elementHidden` | `selector: string \| string[]` | Element is hidden/absent |
| `textAppears` | `text: string`, optional `selector` | Text substring found |
| `textChanges` | optional `from`, `to`, `selector` and `mode` | Text changed from the captured baseline |
| `networkResponse` | `urlPattern: string`, optional `method` and `status` | Response to a request started in the action window. Only `*` is a wildcard |
| `stateSignatureChanges` | optional `mode` | Page state fingerprint changed |
| `selectedTab` | optional `selector`, `name`, `landmark` | Selected tab matches |
| `fieldValue` | `selector`, `value` | Field has the expected value |
| `checkbox` | `selector`, `checked` | Checkbox state matches |
| `switch` | `selector`, `checked` | Switch state matches |
| `elementEnabled` | `selector`, optional `enabled` | Control enabled/disabled state matches |
| `targetCount` | `count`, optional `type` | Number of matching browser targets |
| `newTarget` | optional target/opener/url/type | A new browser target appeared |
| `urlChanged` | optional `from`, `mode` | URL changed from the prior state |
| `fieldChanged` | `selector`, optional `from`, `to` | Field value changed |

Condition selectors accept arrays. `elementVisible` matches if any selector is visible and `elementHidden` only if none is. Other conditions read the first selector that finds an element (for text, normally a visible one), including negative checks such as `checked: false`. `selectorUsed` in `matchedConditions` names it. To guard against errors in several places, use one `failIf` condition per place. If the selector that answered before the action no longer finds an element, a later selector that already had one cannot prove a change or a dangerous step. The same applies when a selector matches fewer elements than before, because it may now read a different one.

`fieldChanged` needs a value before and after the action. A field that appears or disappears is inconclusive, not changed. `textChanges` accepts text that appears or is cleared, but not text whose element was removed or hidden. Use `elementHidden` to expect a removal.

### Evaluation order and deadlines

A matching `failIf` ends verification with `failed`. Every `expectAll` condition and at least one condition in a supplied `expectAny` group must pass. A missing or unreadable document can leave the result inconclusive. A stale Saved label cannot prove a fresh `textChanges` transition.

- `timeout` covers locating the target and dispatching input, including pre-dispatch retries.
- `observeTimeoutMs` bounds verification after input. With conditions the default is 2,000 ms. Zero requests one immediate check. Without conditions the default is zero.
- `pollInterval` defaults to 100 ms during verification. Reading the result again leaves `attempts` unchanged.
- `observation` gives bounded diagnostic evidence. Inspect `matchedConditions`, `outcomeStatus`, `dispatchState`, `retryDecisionReason` and `retrySafe` together.

### Dangerous steps

Use `dangerous: true` for consequential writes. It enables strict targeting and requires a positive expectation before input. A lone `failIf` cannot prove success. Choose fresh, record-specific evidence, especially if an endpoint can return HTTP 200 with an application error. For preparatory steps use [strict targeting](multi-selector.md#strict-targeting) and a durable record key.

When a write may have reached the browser and the evidence is inconclusive, stop dependent actions and reconcile. Ordinary inconclusive checks report `ambiguous`. An ordinary action without conditions reports input success only.

## Widget Actions

### Custom Combobox

```typescript
{
  action: 'chooseOption',
  trigger: '#country-select',  // or selector for the trigger
  value: 'United States',
  option: '#country-list',  // optional listbox selector
  match: 'contains',  // 'exact' | 'contains' | 'startsWith'
}
```

Only visible options are chosen. With `option`, only options inside that listbox count. Name it when several lists can be open. An exact text match wins; otherwise the first match is used.

### File Upload

```typescript
{
  action: 'upload',
  selector: '#file-input',
  files: ['/path/to/document.pdf'],
}
```

## Page Review

Extract structured business state in a single step:

```typescript
const result = await page.batch([
  { action: 'review' },
]);

// result.steps[0].result contains:
// { url, title, headings, forms, alerts, tables, keyValues, statusLabels }
```

## Retry

Use `retry` and `retryDelay` for eligible failures before dispatch. If you previously used these options to wait for a server response, move that budget to `observeTimeoutMs`. A dispatched or uncertain write must never be replayed automatically. Use `effect: 'observe' | 'idempotent' | 'at_most_once'` to state the intended retry policy.

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://example.com' },
  { action: 'click', selector: '#load-more', retry: 3, retryDelay: 1000 },
  { action: 'assertVisible', selector: '.results', retry: 5, retryDelay: 500 },
]);
```

With `onFail: 'stop'` (the default), a failed assertion halts the batch immediately. This is useful for validation after form submissions or navigations.

## Recording

Capture a screenshot after each action step by passing `record` in `BatchOptions`:

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://example.com/login' },
  { action: 'fill', selector: '#email', value: 'user@example.com' },
  { action: 'submit', selector: 'form' },
], {
  record: {
    outputDir: './artifacts/replay',
    format: 'webp',
    quality: 40,
    highlights: true,  // inject visual overlays showing each action
  },
});

// Path to the recording.json manifest
console.log(result.recordingManifest);
```

Sensitive field values (passwords, OTPs, card numbers) are automatically redacted in both the manifest and the screenshot overlays.

**Session-level recording:** Use `bp connect --record` to enable recording for all `bp exec` calls in the session. Frames from multiple exec calls accumulate in the same `recording.json` manifest. See the [Action Recording Guide](./action-recording.md) for full details.

## Real-World Examples

### E-commerce Checkout

```typescript
const result = await page.batch([
  // Add to cart
  { action: 'click', selector: ['#add-to-cart', '.add-cart-btn'] },
  { action: 'wait', waitFor: 'networkIdle' },

  // Go to cart
  { action: 'click', selector: ['#cart-icon', '.cart-link'] },
  { action: 'wait', waitFor: 'navigation' },

  // Proceed to checkout
  { action: 'click', selector: ['#checkout', '.checkout-btn'] },
  { action: 'wait', waitFor: 'navigation' },

  // Fill shipping info
  { action: 'fill', selector: '#name', value: 'John Doe' },
  { action: 'fill', selector: '#address', value: '123 Main St' },
  { action: 'fill', selector: '#city', value: 'New York' },
  { action: 'select', selector: '#state', value: 'NY' },
  { action: 'fill', selector: '#zip', value: '10001' },

  // Continue
  { action: 'submit', selector: '#shipping-form' },
  { action: 'snapshot' },
]);
```

### Search and Extract

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://search.example.com' },
  { action: 'fill', selector: '#search', value: 'browser automation' },
  { action: 'submit', selector: '#search-form' },
  { action: 'wait', waitFor: 'networkIdle' },
  { action: 'snapshot' },
]);

const snapshot = result.steps[4].result as PageSnapshot;
// Process search results from snapshot
```

### Multi-Page Navigation

```typescript
const result = await page.batch([
  { action: 'goto', url: 'https://example.com/page1' },
  { action: 'snapshot' },
  { action: 'click', selector: '#next' },
  { action: 'wait', waitFor: 'navigation' },
  { action: 'snapshot' },
  { action: 'click', selector: '#next' },
  { action: 'wait', waitFor: 'navigation' },
  { action: 'snapshot' },
]);

const snapshots = result.steps
  .filter(s => s.action === 'snapshot')
  .map(s => s.result as PageSnapshot);
```
