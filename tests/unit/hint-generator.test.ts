import { describe, expect, it } from 'bun:test';
import { generateHintsFromSnapshot } from '../../src/browser/hint-generator.ts';
import type { PageSnapshot } from '../../src/browser/types.ts';

describe('generateHintsFromSnapshot', () => {
  const createMockSnapshot = (
    elements: Array<{
      ref: string;
      role: string;
      name: string;
      selector: string;
      disabled?: boolean;
    }>
  ): PageSnapshot => ({
    url: 'https://example.com',
    title: 'Test Page',
    timestamp: new Date().toISOString(),
    accessibilityTree: [],
    interactiveElements: elements,
    text: '',
  });

  it('filters candidates by action type roles', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Account', selector: '#open' },
      { ref: 'e2', role: 'textbox', name: 'Account', selector: '#name' },
      { ref: 'e3', role: 'link', name: 'Account', selector: 'a.nav' },
    ]);

    const refs = (action: string) =>
      generateHintsFromSnapshot(snapshot, ['#account'], action).map((hint) => hint.element.ref);
    expect(refs('click')).toEqual(['e1', 'e3']);
    expect(refs('fill')).toEqual(['e2']);
  });

  it('returns max 3 hints by default', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Button 1', selector: '#btn1' },
      { ref: 'e2', role: 'button', name: 'Button 2', selector: '#btn2' },
      { ref: 'e3', role: 'button', name: 'Button 3', selector: '#btn3' },
      { ref: 'e4', role: 'button', name: 'Button 4', selector: '#btn4' },
      { ref: 'e5', role: 'button', name: 'Button 5', selector: '#btn5' },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['#button'], 'click');
    expect(hints).toHaveLength(3);
  });

  it('respects custom maxHints parameter', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Button 1', selector: '#btn1' },
      { ref: 'e2', role: 'button', name: 'Button 2', selector: '#btn2' },
      { ref: 'e3', role: 'button', name: 'Button 3', selector: '#btn3' },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['button'], 'click', 2);
    expect(hints).toHaveLength(2);
  });

  it('extracts intent from aria-label selector', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Submit Form', selector: '#submit-form' },
      { ref: 'e2', role: 'button', name: 'Other Button', selector: '#other' },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['[aria-label="Submit"]'], 'click');
    expect(hints.length).toBeGreaterThan(0);
    // Should find Submit Form as highest match
    expect(hints.some((h) => h.element.name.includes('Submit'))).toBe(true);
  });

  it('extracts intent from ID selector', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Login', selector: '#login-btn' },
      { ref: 'e2', role: 'button', name: 'Other', selector: '#other' },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['#login'], 'click');
    expect(hints.length).toBeGreaterThan(0);
    expect(hints.some((h) => h.element.name === 'Login')).toBe(true);
  });

  it('is more confident in an exact name than in a partial one', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Submit Form', selector: '#other' },
      { ref: 'e2', role: 'button', name: 'Submit', selector: '#other' },
    ]);

    const [exact, partial] = generateHintsFromSnapshot(snapshot, ['submit'], 'click');
    expect(exact?.element.ref).toBe('e2');
    expect(exact?.confidence).toBe('high');
    expect(partial?.confidence).toBe('low');

    const [longer] = generateHintsFromSnapshot(
      createMockSnapshot([
        { ref: 'e3', role: 'button', name: 'Submit button now', selector: '#submit' },
      ]),
      ['submit button'],
      'click'
    );
    expect(longer?.confidence).toBe('medium');
  });

  it('includes disabled status in hints', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Submit', selector: '#submit', disabled: true },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['submit'], 'click');
    expect(hints.length).toBeGreaterThan(0);
    expect(hints[0]?.element.disabled).toBe(true);
  });

  it('uses ref selector format in hints', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e4', role: 'button', name: 'Submit', selector: '#submit' },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['submit'], 'click');
    expect(hints.length).toBeGreaterThan(0);
    expect(hints[0]?.selector).toBe('ref:e4');
  });

  it('returns empty array when no candidates match', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'textbox', name: 'Email', selector: '#email' },
    ]);

    // The name matches, but a textbox is not a click candidate.
    const hints = generateHintsFromSnapshot(snapshot, ['#email'], 'click');
    expect(hints).toEqual([]);
  });

  it('returns empty array for empty snapshot', () => {
    const snapshot = createMockSnapshot([]);

    const hints = generateHintsFromSnapshot(snapshot, ['#missing'], 'click');
    expect(hints).toEqual([]);
  });

  it('includes matchReason in hints', () => {
    const snapshot = createMockSnapshot([
      { ref: 'e1', role: 'button', name: 'Submit', selector: '#submit' },
    ]);

    const hints = generateHintsFromSnapshot(snapshot, ['submit'], 'click');
    expect(hints.length).toBeGreaterThan(0);
    expect(hints[0]?.reason).toBeTruthy();
    expect(typeof hints[0]?.reason).toBe('string');
  });
});
