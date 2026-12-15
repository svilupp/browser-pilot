import { CapabilityError } from '../core/ports.ts';
import { parseJson } from '../utils/json.ts';
import { rankSelectorCandidates } from './selector-rank.ts';
import {
  parseRoleSelector,
  parseTextSelector,
  SPECIAL_SELECTOR_SCRIPT,
} from './special-selectors.ts';
import type {
  ActionOptions,
  CustomSelectConfig,
  FailureHint,
  InteractiveElement,
} from './types.ts';

const POSITIONAL_CSS =
  /:(?:nth-(?:last-)?(?:child|of-type)|(?:first|last|only)-(?:child|of-type))\b/i;

export function isPositionalLocator(selector: string): boolean {
  const special = parseRoleSelector(selector) ?? parseTextSelector(selector);
  if (special)
    return special.index !== undefined || !!(special.scope && isPositionalLocator(special.scope));
  return POSITIONAL_CSS.test(selector.replace(/\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ''));
}

export function strictTargetProblem(value: unknown): string | undefined {
  if (value === undefined || value === true) return;
  if (
    value &&
    typeof value === 'object' &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, 'within') &&
    'within' in value &&
    typeof value.within === 'string' &&
    value.within.trim() &&
    !value.within.trim().startsWith('ref:') &&
    !parseRoleSelector(value.within) &&
    !parseTextSelector(value.within) &&
    !isPositionalLocator(value.within)
  )
    return;
  return 'strictTarget must be true or an object with one non-positional CSS "within" selector';
}

export function rejectStrictTarget(options: ActionOptions, action: string): void {
  if (options.strictTarget !== undefined)
    throw new CapabilityError('strict_target', `Strict targeting is unavailable for ${action}`);
}

export class TargetIdentityError extends Error {
  constructor(
    readonly reason: 'ambiguous_target' | 'replaced',
    message: string,
    readonly hints?: FailureHint[]
  ) {
    super(message);
    this.name = 'TargetIdentityError';
  }
}

type TargetHint = InteractiveElement & { scope?: string };

export function targetIssue(status: string, message: string, candidates?: TargetHint[]): Error {
  if (status === 'ambiguous_target') {
    const ranked = (candidates ?? []).flatMap((element) =>
      rankSelectorCandidates(element).map((candidate) => ({
        ...candidate,
        selector:
          element.scope && candidate.strategy === 'role_name'
            ? `${element.scope} >> ${candidate.selector}`
            : candidate.selector,
        element,
      }))
    );
    const hints: FailureHint[] = ranked
      .filter((hint) => ranked.filter((entry) => entry.selector === hint.selector).length === 1)
      .sort((left, right) => right.score - left.score)
      .slice(0, 3)
      .map(({ selector, strategy, element }) => ({
        selector,
        reason: `Candidate matched by ${strategy}`,
        confidence: 'medium',
        element: { ref: '', role: element.role, name: element.name },
      }));
    return new TargetIdentityError('ambiguous_target', message, hints);
  }
  return status === 'replaced'
    ? new TargetIdentityError('replaced', message)
    : new CapabilityError('strict_target', message);
}

export function targetIssueFromProperties(
  status: string,
  message: string,
  candidates: unknown
): Error {
  const parsed = typeof candidates === 'string' ? parseJson(candidates) : undefined;
  return targetIssue(status, message, Array.isArray(parsed) ? parsed : undefined);
}

export interface TargetCheck {
  status: string;
  message: string;
}

/** Browser-side matching only. Scoring is reserved for hints after a refusal. */
const ACTION_TARGET_SCRIPT = `
function bpActionTarget(selectors, within, strict, option, refs, allowOpacityZero) {
  function ambiguity(message, nodes) {
    return {
      status: 'ambiguous_target',
      message,
      candidates: JSON.stringify(nodes.slice(0, 8).map(element => ({
        ref: '',
        selector: '',
        role: bpInferRole(element),
        scope: (() => {
          for (let parent = bpComposedParent(element); parent; parent = bpComposedParent(parent)) {
            if (parent.id) return '#' + CSS.escape(parent.id);
          }
        })(),
        name: bpAccessibleName(element).slice(0, 120),
        attributes: Object.fromEntries(['id', 'data-testid', 'data-test', 'data-qa', 'aria-label']
          .map(key => [key, element.getAttribute(key)?.slice(0, 120)]).filter(([, value]) => value))
      })))
    };
  }

  function matchingElements(locator, root) {
    const candidates = locator.refIndex !== undefined
      ? [refs[locator.refIndex]].filter(element => element?.isConnected &&
          element.ownerDocument === document && (root === document || bpContains(root, element)))
      : locator.role || locator.query
        ? bpMatchSpecial(root, locator, false, !option, allowOpacityZero)
        : bpQueryAll(root, locator.selector).filter(element => bpIsVisible(element, allowOpacityZero));
    const eligible = option ? candidates.filter(candidate => {
      const text = candidate.textContent?.trim() || '';
      const value = candidate.getAttribute('data-value') ?? candidate.getAttribute('value') ?? candidate.value ?? '';
      if (option.mode === 'value') return value === option.value;
      return option.mode === 'contains' ? text.includes(option.value) : text === option.value;
    }) : candidates;
    return locator.index === undefined ? eligible : eligible.slice(locator.index - 1, locator.index);
  }

  function read(locators) {
    const scopes = within ? bpQueryAll(document, within) : [document];
    if (scopes.length > 1) return ambiguity('Strict target scope matches more than one container', scopes);
    const scope = scopes[0];
    if (!scope) return refs.length
      ? { status: 'replaced', message: 'Strict ref record scope is no longer present' }
      : null;

    let element;
    const matched = [];
    for (const locator of locators) {
      let roots;
      let candidates;
      try {
        roots = locator.scope
          ? bpQueryAll(document, locator.scope).filter(root => scope === document || bpContains(scope, root))
          : [scope];
        if (roots.length > 1) return ambiguity('Selector scope matches more than one container', roots);
        if (!roots.length) continue;
        candidates = matchingElements(locator, roots[0]);
      } catch (error) {
        if (strict) throw error;
        continue;
      }
      if (candidates.length > 1) return ambiguity('Selector matches more than one eligible element: ' + locator.selector, candidates);
      if (!candidates.length) {
        if (locator.refIndex !== undefined) {
          return { status: 'replaced', message: 'Strict ref no longer matches its record scope' };
        }
        continue;
      }
      if (element && element !== candidates[0]) {
        return ambiguity('Strict target selectors match different elements', [element, candidates[0]]);
      }
      element = candidates[0];
      matched.push({ selector: locator.selector, root: roots[0] });
      if (!strict) break;
    }
    return element ? { element, scope, matched } : null;
  }

  const initial = read(selectors);
  if (!initial || initial.status) return initial;
  const { element, scope, matched } = initial;
  const retained = strict ? selectors : selectors.filter(locator => locator.selector === matched[0].selector);
  return {
    element,
    selector: matched[0].selector,
    verify(focused, related) {
      if (element.isConnected && element.ownerDocument === document &&
          (!related || (related.isConnected && related.ownerDocument === document &&
              (scope === document || bpContains(scope, related))))) {
        const current = read(retained);
        if (current?.status) return { status: current.status, message: current.message };
        if (current?.element === element && current.scope === scope &&
            matched.every(previous => current.matched.some(entry =>
              entry.selector === previous.selector && entry.root === previous.root))) {
          let active = document.activeElement;
          while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
          if (!focused || (document.hasFocus() && active === element)) return null;
        }
      }
      return { status: 'replaced', message: focused
        ? 'Focus or target identity changed before keyboard input'
        : 'Target identity or scope changed before input' };
    }
  };
}
`;

export function actionTargetExpression(
  selectors: string[],
  strictTarget: ActionOptions['strictTarget'],
  option?: Pick<CustomSelectConfig, 'value' | 'match'>,
  refSelectors: string[] = [],
  allowOpacityZero = false
): string {
  const locators = selectors.map((selector) => ({
    ...parseRoleSelector(selector),
    ...parseTextSelector(selector),
    selector,
    ...(refSelectors.includes(selector) ? { refIndex: refSelectors.indexOf(selector) } : {}),
  }));
  const within = typeof strictTarget === 'object' ? strictTarget.within : null;
  const optionMatch = option ? { value: option.value, mode: option.match ?? 'text' } : null;
  const body = `
    ${SPECIAL_SELECTOR_SCRIPT}
    ${ACTION_TARGET_SCRIPT}
    return bpActionTarget(${JSON.stringify(locators)}, ${JSON.stringify(within)}, ${!!strictTarget}, ${JSON.stringify(optionMatch)}, refs, ${allowOpacityZero});
  `;
  return refSelectors.length ? `function(...refs) { ${body} }` : `((refs) => { ${body} })([])`;
}

/** The returned element is a topmost modal confirmed by a browser hit test. */
export const ACTIVE_MODAL_EXPRESSION = `(() => {
  ${SPECIAL_SELECTOR_SCRIPT}
  const modals = bpQueryAll(document, 'dialog:modal,[aria-modal="true"][role="dialog"],[aria-modal="true"][role="alertdialog"]')
    .filter(element => bpIsVisible(element) && !element.closest('[inert],[aria-hidden="true"]'));
  if (!modals.length) return null;
  const topmost = modals.filter(modal => {
    if (modals.some(other => other !== modal && bpContains(modal, other))) return false;
    const rect = modal.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (left >= right || top >= bottom) return false;
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const next = hit.shadowRoot.elementFromPoint(x, y);
      if (!next || next === hit) break;
      hit = next;
    }
    return bpContains(modal, hit);
  });
  return topmost.length === 1 ? topmost[0] : false;
})()`;
