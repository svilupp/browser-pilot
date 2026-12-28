/** Outcome conditions and custom comboboxes against a real DOM. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Condition } from '../../src/actions/types.ts';
import { type ComboboxConfig, chooseOption } from '../../src/browser/combobox.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

async function show(html: string) {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/basic.html`);
  await page.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}`);
  return page;
}

describe('outcome conditions', () => {
  const bonus = '<div id="wrap"><input id="bonus" value="10"></div>';
  const status = '<p id="status">Pending</p>';
  const removeStatus = "document.querySelector('#status').remove()";
  const rows = `<p id="first">Pending</p><p id="second">Paid</p>
    <input id="a" value="5"><input id="b" value="10">`;
  const bonusChanged: Condition = { kind: 'fieldChanged', selector: '#bonus' };
  const statusChanged: Condition = { kind: 'textChanges', selector: '#status' };

  test.each<[string, string, string, Condition, string]>([
    [
      'a changed field',
      bonus,
      "document.querySelector('#bonus').value = '20'",
      bonusChanged,
      'success',
    ],
    [
      'a removed field',
      bonus,
      "document.querySelector('#wrap').remove()",
      bonusChanged,
      'unsafe_to_retry',
    ],
    [
      'a field that appeared',
      '<div id="wrap"></div>',
      `document.querySelector('#wrap').innerHTML = '<input id=bonus value=20>'`,
      bonusChanged,
      'unsafe_to_retry',
    ],
    [
      'a changed fallback field',
      bonus,
      "document.querySelector('#bonus').value = '20'",
      { kind: 'fieldChanged', selector: ['#missing', '#bonus'] },
      'success',
    ],
    [
      'a removed field with an unchanged fallback',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldChanged', selector: ['#a', '#b'] },
      'unsafe_to_retry',
    ],
    ['removed text', status, removeStatus, statusChanged, 'unsafe_to_retry'],
    [
      'hidden text',
      status,
      "document.querySelector('#status').hidden = true",
      statusChanged,
      'unsafe_to_retry',
    ],
    [
      'cleared text',
      status,
      "document.querySelector('#status').textContent = ''",
      statusChanged,
      'success',
    ],
    [
      'text that appeared',
      '<div id="wrap"></div>',
      `document.querySelector('#wrap').innerHTML = '<p id=status>Saved</p>'`,
      statusChanged,
      'success',
    ],
    [
      'text of a fallback that was true before',
      rows,
      "document.querySelector('#first').remove()",
      { kind: 'textAppears', selector: ['#first', '#second'], text: 'Paid' },
      'unsafe_to_retry',
    ],
    [
      'value of a fallback that was true before',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldValue', selector: ['#a', '#b'], value: '10' },
      'unsafe_to_retry',
    ],
    [
      'a new value in the first alternative',
      rows,
      "document.querySelector('#a').value = '10'",
      { kind: 'fieldValue', selector: ['#a', '#b'], value: '10' },
      'success',
    ],
    [
      'a removed field behind an overlapping fallback',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldValue', selector: ['#a', 'input'], value: '10' },
      'unsafe_to_retry',
    ],
    [
      'a removed field and a change through an overlapping fallback',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldChanged', selector: ['#a', 'input'] },
      'unsafe_to_retry',
    ],
    [
      'removed text behind an overlapping fallback',
      rows,
      "document.querySelector('#first').remove()",
      { kind: 'textChanges', selector: ['#first', 'p'] },
      'unsafe_to_retry',
    ],
    [
      'an alternative that replaced another',
      status,
      `document.querySelector('#status').outerHTML = '<p id=saved>Saved</p>'`,
      { kind: 'textAppears', selector: ['#status', '#saved'], text: 'Saved' },
      'success',
    ],
    [
      'removed text after an empty placeholder',
      `<div id="empty"></div>${status}`,
      removeStatus,
      { kind: 'textChanges', selector: ['#empty', '#status'] },
      'unsafe_to_retry',
    ],
    [
      'changed text after an empty placeholder',
      `<div id="empty"></div>${status}`,
      "document.querySelector('#status').textContent = 'Saved'",
      { kind: 'textChanges', selector: ['#empty', '#status'] },
      'success',
    ],
    [
      'cleared text after a missing alternative',
      status,
      "document.querySelector('#status').textContent = ''",
      { kind: 'textChanges', selector: ['#missing', '#status'] },
      'success',
    ],
    [
      'cleared text before an unchanged fallback',
      `${status}<p id="other">Other</p>`,
      "document.querySelector('#status').textContent = ''",
      { kind: 'textChanges', selector: ['#status', '#other'] },
      'success',
    ],
    [
      'text both cleared and hidden',
      status,
      "const s = document.querySelector('#status'); s.textContent = ''; s.hidden = true",
      statusChanged,
      'unsafe_to_retry',
    ],
    [
      'colliding scope and selector names',
      '<div id="a"><b>Pending</b><i><span>Paid</span></i></div>',
      "document.querySelector('b').remove()",
      {
        kind: 'textAppears',
        scope: { selector: ['#a', '#a b, i'] },
        selector: ['b', 'b, i span', 'span'],
        text: 'Paid',
      },
      'unsafe_to_retry',
    ],
    [
      'a removed first match of one selector',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldChanged', selector: 'input' },
      'unsafe_to_retry',
    ],
    [
      'a removed first match of a fallback',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldChanged', selector: ['#missing', 'input'] },
      'unsafe_to_retry',
    ],
    [
      'a value revealed by removing the first match',
      rows,
      "document.querySelector('#a').remove()",
      { kind: 'fieldValue', selector: 'input', value: '10' },
      'unsafe_to_retry',
    ],
    [
      'text revealed by removing the first match',
      rows,
      "document.querySelector('#first').remove()",
      { kind: 'textAppears', selector: ['#missing', 'p'], text: 'Paid' },
      'unsafe_to_retry',
    ],
    [
      'changed text revealed by removing the first match',
      rows,
      "document.querySelector('#first').remove()",
      { kind: 'textChanges', selector: 'p' },
      'unsafe_to_retry',
    ],
    [
      'changed text revealed by removing the first match in a scope',
      `<div id="order">${rows}</div>`,
      "document.querySelector('#first').remove()",
      { kind: 'textChanges', scope: { selector: '#order' }, selector: 'p' },
      'unsafe_to_retry',
    ],
    [
      'cleared inline text',
      '<span id="status">Pending</span>',
      "document.querySelector('#status').textContent = ''",
      statusChanged,
      'success',
    ],
    [
      'text cleared while turning transparent',
      status,
      "const s = document.querySelector('#status'); s.textContent = ''; s.style.opacity = '0'",
      statusChanged,
      'unsafe_to_retry',
    ],
  ])('a dangerous click with %s', async (_name, html, onclick, condition, outcome) => {
    const page = await show(`${html}<button id="go">go</button>`);
    await page.evaluate(
      `document.querySelector('#go').onclick = new Function(${JSON.stringify(onclick)})`
    );
    const result = await page.batch([
      {
        action: 'click',
        selector: '#go',
        dangerous: true,
        observeTimeoutMs: 0,
        expectAny: [condition],
      },
    ]);
    expect(result.steps[0]?.receipt?.dispatchState).toBe('dispatched');
    expect(result.steps[0]?.outcomeStatus).toBe(outcome as 'success');
  });

  test.each<[string, Condition, string, string | undefined]>([
    [
      'field value',
      { kind: 'fieldValue', selector: ['#missing', '#real'], value: '10' },
      'success',
      '#real',
    ],
    [
      'field value after a ref',
      { kind: 'fieldValue', selector: ['ref:e999', '#real'], value: '10' },
      'success',
      '#real',
    ],
    [
      'the first field that exists',
      { kind: 'fieldValue', selector: ['#other', '#real'], value: '10' },
      'ambiguous',
      '#other',
    ],
    [
      'unchecked box',
      { kind: 'checkbox', selector: ['#missing', '#box'], checked: false },
      'success',
      '#box',
    ],
    [
      'disabled control',
      { kind: 'elementEnabled', selector: ['#missing', '#off'], enabled: false },
      'success',
      '#off',
    ],
    [
      'no control at all',
      { kind: 'elementEnabled', selector: ['#missing', '#gone'], enabled: false },
      'ambiguous',
      undefined,
    ],
    [
      'text past a hidden element',
      { kind: 'textAppears', selector: ['#hidden', '#text'], text: 'Saved' },
      'success',
      '#text',
    ],
    [
      'text in a fallback scope',
      {
        kind: 'textAppears',
        scope: { selector: ['#missing', '#row'] },
        selector: ['.none', '.status'],
        text: 'Paid',
      },
      'success',
      '#row >> .status',
    ],
    [
      'selected tab',
      { kind: 'selectedTab', selector: ['#missing', '#tab'], name: 'Billing' },
      'success',
      '#tab',
    ],
    [
      'selected tab after an unreadable selector',
      { kind: 'selectedTab', selector: ['ref:e999', '#tab'], name: 'Billing' },
      'success',
      '#tab',
    ],
  ])('reads every selector for %s', async (_name, condition, outcome, selectorUsed) => {
    const page = await show(`<input id="other" value="5"><input id="real" value="10">
      <input id="box" type="checkbox"><button id="off" disabled>Off</button>
      <p id="hidden" hidden>Failed</p><p id="text">Saved</p>
      <div id="row"><span class="status">Paid</span></div><b id="tab">Billing</b>
      <button id="go">go</button>`);
    const result = await page.batch([
      { action: 'click', selector: '#go', observeTimeoutMs: 0, expectAny: [condition] },
    ]);
    expect(result.steps[0]?.outcomeStatus).toBe(outcome as 'success');
    expect(result.steps[0]?.matchedConditions?.[0]?.selectorUsed).toBe(selectorUsed);
  });

  test('a failure guard sees an error in the fallback element', async () => {
    const page = await show(`<div id="error"></div><p class="alert">Card declined</p>
      <button id="go">go</button>`);
    const result = await page.batch([
      {
        action: 'click',
        selector: '#go',
        observeTimeoutMs: 0,
        expectAny: [{ kind: 'elementVisible', selector: '#go' }],
        failIf: [{ kind: 'textAppears', selector: ['#error', '.alert'], text: 'declined' }],
      },
    ]);
    expect(result.steps[0]?.outcomeStatus).toBe('failed');
  });

  test.each<[string, Condition]>([
    ['text disappeared', { kind: 'textChanges', selector: ['#empty', '#status'] }],
    ['text gave way to a fallback', { kind: 'textChanges', selector: ['#status', '#go'] }],
    ['field gave way to a fallback', { kind: 'fieldChanged', selector: ['#status input', '#b'] }],
  ])('a failure guard is inconclusive when its %s', async (_name, guard) => {
    const page = await show(`<div id="empty"></div><div id="status">Pending<input value="5"></div>
      <input id="b" value="10"><button id="go" onclick="${removeStatus}">go</button>`);
    const result = await page.batch([
      {
        action: 'click',
        selector: '#go',
        observeTimeoutMs: 0,
        expectAny: [{ kind: 'elementVisible', selector: '#go' }],
        failIf: [guard],
      },
    ]);
    expect(result.steps[0]?.outcomeStatus).toBe('ambiguous');
  });
});

describe('chooseOption', () => {
  const option = (text: string, id: string, attributes = '') =>
    `<li role="option" onclick="document.title='${id}'" ${attributes}>${text}</li>`;
  const list = (id: string, options: string, attributes = '') =>
    `<ul role="listbox" id="${id}" ${attributes}>${options}</ul>`;
  const other = list('other', option('Canada', 'wrong'));

  test.each<[string, string, Partial<ComboboxConfig>, string | undefined]>([
    [
      'the named listbox',
      other + list('mine', option('Canada', 'right')),
      { listbox: '#mine' },
      'right',
    ],
    [
      'the first visible named listbox',
      list('old', option('Canada', 'wrong'), 'hidden') + list('mine', option('Canada', 'right')),
      { listbox: ['#old', '#mine'] },
      'right',
    ],
    [
      'nothing outside the named listbox',
      other + list('mine', option('Peru', 'wrong')),
      { listbox: '#mine' },
      undefined,
    ],
    [
      'a listbox named by role',
      other + list('mine', option('Canada', 'right'), 'aria-label="Country"'),
      { listbox: 'role:listbox:Country' },
      'right',
    ],
    [
      'options named directly',
      list(
        'mine',
        option('Peru', 'wrong', 'class="item"') + option('Canada', 'right', 'class="item"')
      ),
      { listbox: '.item' },
      'right',
    ],
    [
      'no hidden option in the named listbox',
      list('mine', option('Peru', 'wrong') + option('Canada', 'wrong', 'hidden')),
      { listbox: '#mine' },
      undefined,
    ],
    [
      'a visible option without a named listbox',
      list('mine', option('Canada', 'wrong', 'hidden') + option('Canada', 'right')),
      {},
      'right',
    ],
    [
      'the exact text before a partial match',
      list('mine', option('Old Canada', 'wrong') + option('Canada', 'right')),
      {},
      'right',
    ],
    [
      'the first partial match when none is exact',
      list('mine', option('Old Canada', 'right') + option('Canada West', 'wrong')),
      {},
      'right',
    ],
  ])('clicks %s', async (_name, html, config, clicked) => {
    const page = await show(`<button id="open">open</button>${html}`);
    await page.evaluate("document.title = 'none'");
    const result = await chooseOption(page, { trigger: '#open', value: 'Canada', ...config });
    expect(await page.title()).toBe(clicked ?? 'none');
    expect(result.success).toBe(clicked !== undefined);
    if (!clicked) expect(result.failedAt).toBe('select');
  });

  test('counts only visible lists for a positional listbox', async () => {
    const page = await show(
      `<button id="open">open</button>${list('hidden', option('Canada', 'wrong'), 'hidden')}
       ${list('first', option('Canada', 'wrong'))}${list('second', option('Canada', 'right'))}`
    );
    await chooseOption(page, { trigger: '#open', listbox: 'role:listbox[2]', value: 'Canada' });
    expect(await page.title()).toBe('right');
  });

  test('ignores an unusable fallback after the listbox was found', async () => {
    const page = await show(
      `<button id="open">open</button>${list('mine', option('Canada', 'right'))}`
    );
    const result = await chooseOption(page, {
      trigger: '#open',
      listbox: ['#mine', 'ul:has-text("x")'],
      value: 'Canada',
    });
    expect(result).toEqual({ success: true, selectedText: 'Canada' });
  });

  test('searches through the fallback trigger', async () => {
    const page = await show(
      `<input id="open" oninput="document.querySelector('li').hidden = this.value !== 'can'">
       ${list('mine', `${option('Canada', 'right', 'hidden')}<li>Loading</li>`)}`
    );
    const result = await chooseOption(page, {
      trigger: ['#missing', '#open'],
      searchText: 'can',
      value: 'Canada',
      timeout: 1000,
    });
    expect(result).toEqual({ success: true, selectedText: 'Canada' });
    expect(await page.title()).toBe('right');
  });
});
