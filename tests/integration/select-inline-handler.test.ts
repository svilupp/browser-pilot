/**
 * A select that swallows keyboard input and reverts untrusted change events
 * reaches the recorded-listener fallback, which must also run `onchange`.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

test('the recorded select fallback runs an inline onchange handler', async () => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/basic.html`);
  await page.evaluate(`document.body.innerHTML = \`
    <select id="plan" data-accepted="free"
      onkeydown="event.preventDefault()"
      onchange="if (event.isTrusted) this.dataset.accepted = this.value;
        else this.value = this.dataset.accepted">
      <option value="free">Free</option>
      <option value="pro">Pro</option>
    </select>\``);

  expect(await page.select('#plan', 'pro')).toBe(true);

  expect(
    await page.evaluate<{ value: string; accepted: string }>(`(() => {
      const plan = document.querySelector('#plan');
      return { value: plan.value, accepted: plan.dataset.accepted };
    })()`)
  ).toEqual({ value: 'pro', accepted: 'pro' });
});
