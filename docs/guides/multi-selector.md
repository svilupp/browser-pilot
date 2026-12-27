# Multi-Selector Guide

Multi-selector is browser-pilot's approach to building resilient automations that tolerate website changes.

## The Problem

Traditional browser automation uses single selectors:

```typescript
// Fragile - breaks if ID changes
await page.click('#submit-button-v2');
```

Websites frequently change:
- Element IDs get renamed
- Classes are refactored
- HTML structure changes
- A/B tests show different variants

## The Solution

browser-pilot accepts arrays of selectors. It tries each in order until one works:

```typescript
// Robust - tries multiple selectors
await page.click([
  '#submit-button-v2',      // Try new ID first
  '#submit-button',         // Fall back to old ID
  'button[type=submit]',    // Generic submit button
  '.btn-primary',           // Class-based
]);
```

## How It Works

1. Tries the first selector
2. If element not found or not visible, tries the next
3. Continues until one succeeds or all fail
4. Returns which selector was used (for debugging)

```typescript
const result = await page.batch([
  { action: 'click', selector: ['#new-btn', '#old-btn', '.fallback'] }
]);

console.log(result.steps[0].selectorUsed); // "#old-btn"
```

## Strict targeting

For a write, an ambiguous match stops the action. Ordinary arrays keep the first unique match in author order. With `strictTarget: true`, every matching alternative must identify the same element. A missing alternative can still fall through. Avoid positional selectors in saved write flows.

```typescript
await page.click(['.edit-order', '.edit'], {
  strictTarget: { within: "[data-order-id='42']" },
});
```

The CSS container must be unique. Scope by a record key that still identifies the same row when the input is sent. If a control is replaced, covered or ambiguous, inspect a fresh snapshot and the reported failure before continuing. Use [verified outcomes](batch-actions.md#outcome-conditions) to confirm that a write took effect.

A page can change the target between mouse press and release. If Browser Pilot cancels a press, `mouseCanceled` in the action receipt records pointer cleanup. A handler for `pointerdown` or `mousedown` may already have run. Check the record before deciding whether to try again.

Non-positional `role:` and `text:` selectors prefer full names after collapsing whitespace
and ignoring case. Actions check visibility first. A non-exact text action prefers
matching controls before applying the full-name preference. For example,
`text:Checkout` can choose a Checkout now button over a Checkout heading. Disabled
controls still count. `role:button:Save` reports
that a visible Save button is disabled even if Save as draft is enabled. Multiple
eligible full matches remain ambiguous. A positional selector such as
`role:button:Save[2]` counts substring matches in DOM order. Use `role:button:=Save`
or `text:=Save` to require the full name.

## Best Practices

### 1. Order by Specificity

Put the most specific (and likely to work) selector first:

```typescript
await page.click([
  '#unique-id',                    // Most specific
  '[data-testid="submit"]',        // Test ID (stable)
  'button[type=submit]',           // Semantic
  '.submit-btn',                   // Class
]);
```

### 2. Mix Selector Types

Use different selector strategies as fallbacks:

```typescript
await page.fill([
  '#email',                        // ID
  '[data-testid="email-input"]',   // Test ID
  'input[type=email]',             // Type attribute
  'input[name=email]',             // Name attribute
  '[placeholder*="email" i]',      // Placeholder (case-insensitive)
], 'user@example.com');
```

### 3. Use Semantic Selectors

Prefer selectors that describe what the element does:

```typescript
// Good - describes function
await page.click([
  'button[aria-label="Submit form"]',
  'button:has-text("Submit")',
  '[role="button"][name="Submit"]',
]);

// Less good - implementation detail
await page.click([
  '.MuiButton-root.css-1abc2de',
]);
```

### 4. Handle Optional Elements

Use `optional: true` for elements that might not exist:

```typescript
// Cookie consent - might not appear
await page.click([
  '#accept-cookies',
  '.cookie-banner .accept',
  'button:has-text("Accept")',
], { optional: true, timeout: 3000 });

// Popup close button
await page.click([
  '.modal-close',
  '[aria-label="Close"]',
  '.popup .close-btn',
], { optional: true });
```

## Common Patterns

### Login Forms

```typescript
await page.batch([
  { action: 'goto', url: 'https://app.example.com/login' },

  // Email field - try multiple patterns
  {
    action: 'fill',
    selector: ['#email', '#username', 'input[type=email]', '[name=email]'],
    value: email
  },

  // Password field
  {
    action: 'fill',
    selector: ['#password', 'input[type=password]', '[name=password]'],
    value: password
  },

  // Remember me (optional)
  {
    action: 'check',
    selector: ['#remember', '.remember-me', '[name=remember]'],
    optional: true
  },

  // Submit button
  {
    action: 'submit',
    selector: ['#login', '#signin', 'button[type=submit]', '.login-btn']
  }
]);
```

### Search Forms

```typescript
await page.batch([
  // Search input
  {
    action: 'fill',
    selector: [
      '#search',
      '[type=search]',
      '[name=q]',
      '[name=query]',
      '[aria-label="Search"]',
      '.search-input'
    ],
    value: searchQuery
  },

  // Submit
  {
    action: 'submit',
    selector: [
      '#search-form',
      'form[action*=search]',
      '.search-form'
    ]
  }
]);
```

### Cookie Consent

```typescript
// Try common cookie consent patterns
await page.click([
  // Common IDs
  '#accept-cookies',
  '#cookie-accept',
  '#gdpr-accept',
  '#consent-accept',

  // Common classes
  '.cookie-accept',
  '.accept-cookies',
  '.gdpr-accept',

  // Text-based
  'button:has-text("Accept")',
  'button:has-text("Accept All")',
  'button:has-text("I Accept")',
  'button:has-text("OK")',

  // ARIA
  '[aria-label="Accept cookies"]',
  '[aria-label="Accept all cookies"]',
], { optional: true, timeout: 5000 });
```

### Navigation Menus

```typescript
// Click a menu item
await page.click([
  'nav a[href="/products"]',
  '#nav-products',
  '.nav-link:has-text("Products")',
  '[data-nav="products"]',
  'header a:has-text("Products")',
]);
```

## Debugging

### See Which Selector Was Used

```typescript
const result = await page.batch([
  { action: 'click', selector: ['#a', '#b', '#c'] }
]);

for (const step of result.steps) {
  console.log(`${step.action}: used ${step.selectorUsed}`);
  if (step.failedSelectors) {
    console.log('  Failed:', step.failedSelectors);
  }
}
```

### Enable Tracing

```typescript
import { enableTracing } from 'browser-pilot';

enableTracing({ output: 'console' });

await page.click(['#a', '#b', '#c']);
// [debug] click: trying #a
// [debug] click: #a not found, trying #b
// [info] click #b ✓ (150ms)
```

## Performance Considerations

- Selectors are tried sequentially, so put likely matches first
- Each selector attempt has its own timeout
- Failed selectors don't count against the main timeout
- The overall timeout applies to finding any match

```typescript
// If #likely exists, this completes fast
// If only .fallback exists, it still works (slightly slower)
await page.click(['#likely', '.fallback'], { timeout: 5000 });
```
