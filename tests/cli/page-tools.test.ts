import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  generateSessionName,
  getBaseUrl,
  getWebSocketUrl,
  openSession,
  runCLI,
  setup,
  teardown,
} from './setup.ts';

describe('CLI Page Tools', () => {
  beforeAll(setup);
  afterAll(teardown);

  test('connect --new-tab opens a page URL and bp targets lists that tab as current', async () => {
    const session = generateSessionName();
    const url = `${getBaseUrl()}/basic.html`;
    const connected = await runCLI([
      'connect',
      '--provider',
      'generic',
      '--browser-url',
      await getWebSocketUrl(),
      '--new-tab',
      '--page-url',
      url,
      '--name',
      session,
      '-f',
      'json',
    ]);
    expect(connected.exitCode).toBe(0);
    expect(connected.json).toMatchObject({ currentUrl: url });

    const targets = await runCLI(['targets', '-s', session, '-f', 'json']);
    expect(targets.exitCode).toBe(0);
    const list = targets.json as Array<{ current: boolean }>;
    expect(list.length).toBeGreaterThan(1);
    expect(list.filter(({ current }) => current)).toEqual([
      expect.objectContaining({
        targetId: expect.any(String),
        title: 'Basic Test Page',
        url,
      }),
    ]);
  }, 30000);

  test('bp page preserves unchecked state as booleans', async () => {
    const session = await openSession(`${getBaseUrl()}/checkboxes.html`);
    const result = await runCLI(['page', '-s', session, '--json']);

    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      interactiveElements: expect.arrayContaining([
        expect.objectContaining({
          role: 'checkbox',
          name: 'Subscribe to newsletter',
          checked: false,
        }),
        expect.objectContaining({ role: 'radio', name: 'Email', checked: false }),
      ]),
    });
  }, 30000);

  test('bp page shows URL, headings, forms, and actions', async () => {
    const url = `${getBaseUrl()}/form.html`;
    const session = await openSession(url);
    const result = await runCLI(['page', '-s', session]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`URL: ${url}`);
    for (const text of ['Title:', 'Headings:', 'Form fields:', 'Actions:', '#name']) {
      expect(result.stdout).toContain(text);
    }
  }, 30000);

  test('bp forms returns structured field metadata', async () => {
    const session = await openSession(`${getBaseUrl()}/react-form.html`);
    const result = await runCLI(['forms', '-s', session, '-f', 'json']);

    expect(result.exitCode).toBe(0);
    expect(result.json).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'username', label: 'Username (controlled)' }),
        expect.objectContaining({
          id: 'country',
          options: expect.arrayContaining([
            expect.objectContaining({ text: 'United States', value: 'us' }),
          ]),
        }),
      ])
    );
  }, 30000);
});
