/**
 * Selector generator for alternative selector suggestions
 */

import type { InteractiveElement, PageSnapshot } from './types.ts';

/**
 * Generated selector with its type
 */
export interface GeneratedSelector {
  selector: string;
  type: 'ref' | 'testid' | 'aria-label' | 'id' | 'role-name' | 'css';
}

/**
 * Escape special characters in attribute values for CSS selectors
 */
function escapeAttrValue(value: string): string {
  return value.replace(/["'\\]/g, '\\$&');
}

const TEST_ID_ATTRIBUTES = ['data-testid', 'data-test-id', 'data-test', 'data-qa'];
/** Matches only in the last part of a selector, which is the element itself. */
const TEST_ID_SELECTOR =
  /\[data-(?:testid|test-id|test|qa)=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')\](?=(?:\[[^\]]*\]|[^\s>+~,)[])*$)/;

/**
 * Test-id selector for the attribute the element really has: from its captured
 * attributes, or copied from the original selector when none were captured.
 */
function testIdSelector(element: InteractiveElement): string | undefined {
  if (!element.attributes) return element.selector.match(TEST_ID_SELECTOR)?.[0];
  for (const name of TEST_ID_ATTRIBUTES) {
    const value = element.attributes[name];
    if (value) return `[${name}="${escapeAttrValue(value)}"]`;
  }
  return undefined;
}

/** Snapshot placeholder for an element without a known selector. It matches nothing. */
export function isPlaceholderSelector(selector: string): boolean {
  return selector.startsWith('[data-backend-node-id=');
}

/**
 * Extract potential ID from selector string
 */
function extractId(selector: string): string | null {
  const match = selector.match(/#([a-zA-Z][a-zA-Z0-9_-]*)/);
  return match ? (match[1] ?? null) : null;
}

/**
 * Generate role-based selector
 */
function generateRoleSelector(element: InteractiveElement): string | null {
  if (!element.role || !element.name) {
    return null;
  }

  const escapedName = escapeAttrValue(element.name);
  return `[role="${element.role}"][aria-label="${escapedName}"]`;
}

/**
 * Generate CSS path from selector
 * Simplifies complex selectors to a cleaner form
 */
function simplifyCssPath(selector: string): string {
  // If it's already a simple selector, return as-is
  if (selector.startsWith('#') || selector.startsWith('.') || selector.startsWith('[')) {
    return selector;
  }

  // Remove descendant combinators and keep only the last part if it's specific enough
  const parts = selector.split(/\s+/);
  const lastPart = parts[parts.length - 1];

  if (lastPart && (lastPart.startsWith('#') || lastPart.includes('[') || lastPart.includes('.'))) {
    return lastPart;
  }

  // Return original if we can't simplify
  return selector;
}

/**
 * Generate alternative selectors for an element
 * Returns selectors in priority order: ref > testid > aria-label > id > role-name > css
 */
export function generateSelectors(
  element: InteractiveElement,
  _snapshot?: PageSnapshot
): GeneratedSelector[] {
  const selectors: GeneratedSelector[] = [];

  // 1. Ref selector (most reliable for browser-pilot)
  if (element.ref) {
    selectors.push({
      selector: `ref:${element.ref}`,
      type: 'ref',
    });
  }

  // 2. Test-id selector (from captured attributes or the original selector)
  const testId = testIdSelector(element);
  if (testId) {
    selectors.push({
      selector: testId,
      type: 'testid',
    });
  }

  // 3. aria-label selector (if element has a name)
  if (element.name) {
    selectors.push({
      selector: `[aria-label="${escapeAttrValue(element.name)}"]`,
      type: 'aria-label',
    });
  }

  // 4. ID selector (if present in original selector)
  const id = extractId(element.selector);
  if (id) {
    selectors.push({
      selector: `#${id}`,
      type: 'id',
    });
  }

  // 5. Role + name selector (semantic)
  const roleSelector = generateRoleSelector(element);
  if (roleSelector) {
    selectors.push({
      selector: roleSelector,
      type: 'role-name',
    });
  }

  // 6. CSS path fallback (simplified from original selector)
  const cssPath = simplifyCssPath(element.selector);
  if (
    cssPath &&
    !isPlaceholderSelector(cssPath) &&
    !selectors.some((s) => s.selector === cssPath)
  ) {
    selectors.push({
      selector: cssPath,
      type: 'css',
    });
  }

  return selectors;
}

/**
 * Get just the selector strings without type information
 */
export function generateSelectorStrings(
  element: InteractiveElement,
  snapshot?: PageSnapshot
): string[] {
  return generateSelectors(element, snapshot).map((s) => s.selector);
}
