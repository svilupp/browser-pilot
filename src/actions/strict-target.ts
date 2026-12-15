import { isPositionalLocator, strictTargetProblem } from '../browser/targeting.ts';
import type { ActionType, Step } from './types.ts';

const ELEMENT_ACTIONS = new Set<ActionType>([
  'click',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'submit',
  'focus',
  'hover',
  'switchFrame',
]);

export function targetingProblem(
  action: ActionType,
  strictTarget: unknown,
  dangerous: boolean
): string | undefined {
  if ((strictTarget !== undefined || dangerous) && !ELEMENT_ACTIONS.has(action)) {
    return `Strict targeting is unavailable for "${action}"`;
  }
  return strictTargetProblem(strictTarget);
}

export function prepareSavedWorkflow(steps: Step[]): Step[] {
  const lastWrite = steps.findLastIndex((step) => step.dangerous === true);
  if (lastWrite === -1) return steps;
  return steps.map((step, index) => {
    if (index > lastWrite) return step;
    if (step.action === 'press' || step.action === 'shortcut') {
      throw new Error(
        `Step ${index + 1} requires an element locator before a dangerous write (${step.action})`
      );
    }
    if (!ELEMENT_ACTIONS.has(step.action)) return step;
    const selectors = [step.selector, step.trigger, step.option].flatMap((set) => set ?? []);
    if (
      selectors.some(
        (selector) => selector.trimStart().startsWith('ref:') || isPositionalLocator(selector)
      )
    ) {
      throw new Error(
        `Step ${index + 1} requires durable non-positional locators in a saved write workflow`
      );
    }
    return { ...step, strictTarget: step.strictTarget ?? true };
  });
}
