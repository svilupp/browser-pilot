/**
 * Custom combobox interaction — handles searchable dropdowns, listboxes
 */

import { VISIBLE_PREDICATE_SCRIPT } from '../wait/index.ts';
import { getActionReceiptCapture, setActionReceiptCapture } from './action-dispatch.ts';
import type { Page } from './page.ts';
import {
  buildSpecialSelectorLookupExpression,
  SPECIAL_SELECTOR_SCRIPT,
} from './special-selectors.ts';

export interface ComboboxConfig {
  /** Trigger element (the combobox button/input) */
  trigger: string | string[];
  /** Listbox/options container that appears after opening. Only options inside it are chosen. */
  listbox?: string | string[];
  /** Individual option selector pattern */
  optionSelector?: string;
  /** Text to search/filter by */
  searchText?: string;
  /** Value to select (matched against option text) */
  value: string;
  /** Match mode for option text. An exact match wins over an earlier partial one. */
  match?: 'exact' | 'contains' | 'startsWith';
  /** Timeout for each sub-step */
  timeout?: number;
}

export interface ComboboxResult {
  /** Whether the selection succeeded */
  success: boolean;
  /** Which stage failed, if any */
  failedAt?: 'open' | 'search' | 'select' | 'verify';
  /** The option text that was selected */
  selectedText?: string;
  /** Error message */
  error?: string;
}

/**
 * Default listbox selectors to try when none specified
 */
const DEFAULT_LISTBOX_SELECTORS: string[] = [
  '[role="listbox"]',
  '[role="menu"]',
  '[role="tree"]',
  'ul[class*="dropdown"]',
  'ul[class*="option"]',
  'ul[class*="list"]',
  'div[class*="dropdown"]',
  'div[class*="menu"]',
];

/**
 * Default option selectors to try
 */
const DEFAULT_OPTION_SELECTORS: string[] = [
  '[role="option"]',
  '[role="menuitem"]',
  '[role="treeitem"]',
  'li',
];

/**
 * Interact with a custom combobox: open -> optionally search -> select -> verify.
 */
export async function chooseOption(page: Page, config: ComboboxConfig): Promise<ComboboxResult> {
  const {
    trigger,
    listbox,
    optionSelector,
    searchText,
    value,
    match = 'contains',
    timeout = 10000,
  } = config;

  try {
    // Step 1: Open the combobox
    const clickOptions = { timeout };
    const receiptCapture = getActionReceiptCapture(config);
    if (receiptCapture) setActionReceiptCapture(clickOptions, receiptCapture);
    await page.click(trigger, clickOptions);

    // Step 2: Wait for listbox to appear
    const listboxSelectors = listbox
      ? Array.isArray(listbox)
        ? listbox
        : [listbox]
      : DEFAULT_LISTBOX_SELECTORS;

    const listboxFound = await page.waitFor(listboxSelectors, {
      timeout: Math.min(timeout, 3000),
      optional: true,
      state: 'visible',
    });

    if (!listboxFound) {
      return {
        success: false,
        failedAt: 'open',
        error: 'Listbox did not appear after clicking trigger',
      };
    }

    // Step 3: Type search text if provided
    if (searchText) {
      try {
        await page.type(trigger, searchText, {
          delay: 30,
          timeout: Math.min(timeout, 3000),
        });
        // Brief wait for filtering
        await new Promise((resolve) => setTimeout(resolve, 200));
      } catch {
        return { success: false, failedAt: 'search', error: 'Failed to type search text' };
      }
    }

    // Step 4: Find and click the matching option
    const optionSelectors = optionSelector ? [optionSelector] : DEFAULT_OPTION_SELECTORS;

    const listboxLookup = (sel: string) => {
      const lookup = buildSpecialSelectorLookupExpression(sel);
      return lookup && `[${lookup}]`;
    };
    // A named listbox limits the search. Its selector may also match the options themselves.
    const roots = listbox
      ? `[${listboxSelectors
          .map(
            (sel) =>
              `() => ${
                // The same element that waitFor accepted, so positions count visible lists.
                listboxLookup(sel) ?? `bpQueryAll(document, ${JSON.stringify(sel)})`
              }`
          )
          .join(', ')}]
          .reduce((found, find) => found.length > 0 ? found : find().filter(bpElementVisible), [])`
      : '[document]';

    const clickedOption = await page.evaluate(`(() => {
      ${VISIBLE_PREDICATE_SCRIPT}
      ${SPECIAL_SELECTOR_SCRIPT}
      const roots = ${roots};
      const targetValue = ${JSON.stringify(value)};
      const matchMode = ${JSON.stringify(match)};
      const textOf = (opt) => (opt.textContent || '').trim();
      const matches = (text) =>
        matchMode === 'exact' ? text === targetValue
        : matchMode === 'startsWith' ? text.startsWith(targetValue)
        : text.includes(targetValue);

      for (const sel of ${JSON.stringify(optionSelectors)}) {
        const options = roots
          .flatMap((root) => [...(root.matches?.(sel) ? [root] : []), ...bpQueryAll(root, sel)])
          .filter((opt) => matches(textOf(opt)) && bpElementVisible(opt));
        const option = options.find((opt) => textOf(opt) === targetValue) ?? options[0];
        if (option) {
          const text = textOf(option);
          option.click();
          return text;
        }
      }
      return null;
    })()`);

    if (!clickedOption) {
      return { success: false, failedAt: 'select', error: `No option matching "${value}" found` };
    }

    return {
      success: true,
      selectedText: String(clickedOption),
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
