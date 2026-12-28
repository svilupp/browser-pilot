import { afterAll, beforeAll, expect, test } from 'bun:test';
import { getBaseUrl, openSession, runCLI, setup, teardown } from './setup.ts';

beforeAll(setup);
afterAll(teardown);

test('bp snapshot --inspect --keep leaves ref labels on the page, and without --keep they are removed', async () => {
  const session = await openSession(`${getBaseUrl()}/form.html`);

  const result = await runCLI(['snapshot', '-s', session, '--inspect', '--keep']);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('Overlay injected');
  expect(result.stdout).toContain('Overlay will remain visible');
  expect(result.stdout).not.toContain('will be removed');
  const nameRef = /textbox "[^"]*Name[^"]*".*ref:(e\d+)/.exec(result.stdout)?.[1];
  expect(nameRef).toBeDefined();

  const overlay = async () =>
    (
      await runCLI([
        'eval',
        '-s',
        session,
        '--json',
        `document.querySelector('#__bp-overlay-container')?.innerText ?? ''`,
      ])
    ).json as { result: string };
  expect((await overlay()).result.split(/\s+/)).toContain(nameRef!);

  const temporary = await runCLI(['snapshot', '-s', session, '--inspect']);
  expect(temporary.stdout).toContain('Overlay will be removed');
  expect((await overlay()).result).toBe('');
}, 60000);
