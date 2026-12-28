/**
 * Accessible names, roles, selector order and annotations captured from real clicks.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Recorder } from '../../src/recording/recorder.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());

const section = 'main > section.section:nth-of-type(1)';

test.each([
  {
    source: 'aria-label',
    target: '[aria-label="More actions"]',
    role: 'button',
    name: 'More actions',
    fallbacks: ['[aria-label="More actions"]', `${section} > button:nth-of-type(1)`],
  },
  {
    source: 'button text',
    target: 'section[aria-label="Buttons section"] button:nth-of-type(2)',
    role: 'button',
    name: 'Submit',
    fallbacks: [`${section} > button:nth-of-type(2)`],
  },
  {
    source: 'link text with an implicit role',
    target: 'a[href="#home"]',
    role: 'link',
    name: 'Home',
    fallbacks: ['nav > a:nth-of-type(1)'],
  },
  {
    source: 'title',
    target: '[title="Settings"]',
    role: 'button',
    name: 'Settings',
    fallbacks: [`${section} > button.icon-button:nth-of-type(3)`],
  },
  {
    source: 'text of an explicit role',
    target: '[role="button"]',
    role: 'button',
    name: 'Custom Button',
    fallbacks: [`${section} > div`],
  },
])('records a click named by its $source', async ({ target, role, name, fallbacks }) => {
  const { page, baseUrl } = ctx.get();
  await page.goto(`${baseUrl}/accessibility.html`);
  const recorder = new Recorder(page.cdpClient);
  await recorder.start();
  await page.click(target);

  const { steps } = await recorder.stop();
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({
    action: 'click',
    selector: [`role=${role}[name='${name}']`, `text=${name}`, ...fallbacks],
    element: { role, name },
    annotation: `Clicked '${name}' ${role}`,
  });
});
