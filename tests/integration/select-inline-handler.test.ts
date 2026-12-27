/**
 * A select that swallows keyboard input and reverts untrusted change events
 * reaches the recorded-listener fallback, which must also run inline handlers,
 * once each, as a real event would.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

test('the recorded select fallback runs each inline handler once', async () => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/basic.html`);
  await page.evaluate(`document.body.innerHTML = \`
    <form onchange="if (event.isTrusted) calls.push('form change')">
      <select id="plan" data-accepted="free"
        onkeydown="event.preventDefault()"
        oninput="if (event.isTrusted) calls.push('input')"
        onchange="if (event.isTrusted) {
          calls.push('change');
          this.dataset.accepted = this.value;
        } else this.value = this.dataset.accepted">
        <option value="free">Free</option>
        <option value="pro">Pro</option>
      </select>
    </form>\`;
    globalThis.calls = []`);

  expect(await page.select('#plan', 'pro')).toBe(true);

  expect(
    await page.evaluate<{ value: string; accepted: string; calls: string[] }>(`(() => {
      const plan = document.querySelector('#plan');
      return { value: plan.value, accepted: plan.dataset.accepted, calls };
    })()`)
  ).toEqual({ value: 'pro', accepted: 'pro', calls: ['input', 'change', 'form change'] });
});
