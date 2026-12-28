/**
 * CLI Help Completeness Tests
 *
 * Verifies that CLI help output is complete and self-documenting.
 * Critical for AI agents that read CLI help to understand available commands.
 */

import { describe, expect, test } from 'bun:test';
import { ROOT_HELP_COMMANDS } from '../../src/cli/command-registry.ts';
import { runCLI } from './setup.ts';

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('CLI Help Completeness', () => {
  test('bp --help lists all commands, global options and examples', async () => {
    const { exitCode, stdout } = await runCLI(['--help']);

    expect(exitCode).toBe(0);
    expect(stdout).toContain('bp - automation-first browser CLI for agents');
    for (const { name } of ROOT_HELP_COMMANDS) {
      expect(stdout).toMatch(new RegExp(`^ +${name}\\b`, 'm'));
    }
    for (const option of [
      '-s, --session',
      '-f, --format',
      '--pretty',
      '--trace',
      '--version',
      '--env-file <path>',
    ]) {
      expect(stdout).toContain(option);
    }
    expect(stdout).toContain('Golden paths:');
    // Options of a single command belong in its own help.
    expect(stdout).not.toContain('--dialog');
  });

  test('bp --help and the CLI guide list every BROWSER_PILOT_ variable', async () => {
    const names = new Set<string>();
    for await (const file of new Bun.Glob('src/**/*.ts').scan('.')) {
      if (file === 'src/cli/index.ts') continue;
      const source = await Bun.file(file).text();
      for (const [name] of source.matchAll(/BROWSER_PILOT_[A-Z_]+/g)) names.add(name);
    }
    names.add('BROWSER_PILOT_NO_DOTENV');
    expect(names).toContain('BROWSER_PILOT_DAEMON_TIMEOUT_MS');

    const { stdout } = await runCLI(['--help']);
    const guide = await Bun.file('docs/cli.md').text();
    for (const name of names) {
      expect(stdout).toContain(name);
      expect(guide).toContain(`| \`${name}\` |`);
    }
  });

  test('bp rejects an invalid daemon timeout before running a command', async () => {
    const result = await runCLI(['list'], { env: { BROWSER_PILOT_DAEMON_TIMEOUT_MS: '15s' } });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('BROWSER_PILOT_DAEMON_TIMEOUT_MS must be a positive integer');
  });

  test('bp --help aligns environment defaults and purposes', async () => {
    const { exitCode, stdout } = await runCLI(['--help']);
    expect(exitCode).toBe(0);
    const header = stdout.split('\n').find((line) => /^ {2}Variable +Default +Purpose$/.test(line));
    if (!header) throw new Error('Environment table header is missing');
    const rows = Array.from(
      stdout.matchAll(/^ {2}(BROWSER_PILOT_[A-Z_]+)( +)(\S+)( +)\S.*$/gm),
      ([, name, nameGap, value, valueGap]) => {
        const defaultColumn = 2 + name!.length + nameGap!.length;
        return {
          name,
          value,
          defaultColumn,
          purposeColumn: defaultColumn + value!.length + valueGap!.length,
        };
      }
    );
    expect(rows).toContainEqual({
      name: 'BROWSER_PILOT_DAEMON_TIMEOUT_MS',
      value: '500/1000/30000',
      defaultColumn: header.indexOf('Default'),
      purposeColumn: header.indexOf('Purpose'),
    });
    for (const row of rows) {
      expect(row.defaultColumn).toBe(header.indexOf('Default'));
      expect(row.purposeColumn).toBe(header.indexOf('Purpose'));
    }
  });

  test('bp --version prints only version and exits 0', async () => {
    const expected = (await Bun.file(new URL('../../package.json', import.meta.url)).json()) as {
      version: string;
    };
    const result = await runCLI(['--version']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${expected.version}\n`);
    expect(result.stderr).toBe('');
  });
});

describe('bp actions Command', () => {
  // tests/unit/actions-list-commands.test.ts compares the documented actions with the validator.
  test('explains waits, frames, dialogs, selectors and options', async () => {
    const { exitCode, stdout } = await runCLI(['actions']);

    expect(exitCode).toBe(0);
    for (const text of [
      'States: visible | hidden | attached | detached',
      '{"action": "wait", "timeout": 2000}\n    Simple delay',
      'by direction (up/down/left/right)',
      'Cross-origin (out-of-process) iframes',
      '--dialog accept',
      'bp exec \'{"action":"click","selector":"ref:e4"}\'',
      'MULTI-SELECTOR PATTERN\n  All selectors accept arrays',
      'SELECTOR PRIORITY',
      '"optional": true',
      '# Login flow',
    ]) {
      expect(stdout).toContain(text);
    }
  });

  test('exec and actions explain verification separately from retry', async () => {
    for (const args of [['exec', '--help'], ['actions']]) {
      const result = await runCLI(args);
      expect(result.exitCode).toBe(0);
      for (const field of [
        'strictTarget',
        'dangerous',
        'expectAll',
        'observeTimeoutMs',
        'retrySafe',
      ]) {
        expect(result.stdout).toContain(field);
      }
    }
  });
});

describe('Error Messages', () => {
  test('exec without actions suggests bp actions', async () => {
    const result = await runCLI(['exec']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('bp actions');
  });

  test('exec with invalid JSON suggests bp actions', async () => {
    const result = await runCLI(['exec', 'not-json']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('bp actions');
  });
});

describe('Command Help', () => {
  test('bp snapshot --help prefers --view and avoids duplicate -f meaning', async () => {
    const result = await runCLI(['snapshot', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--view <type>');
    expect(countOccurrences(result.stdout, '-f, --format')).toBe(1);
    expect(result.stdout).not.toContain('Output format: json | pretty');
  });

  test('bp exec --help documents replay recording options', async () => {
    const result = await runCLI(['exec', '--help']);

    expect(result.exitCode).toBe(0);
    expect(countOccurrences(result.stdout, '-f, --format')).toBe(0);
    expect(result.stdout).toContain('--record');
    expect(result.stdout).toContain('--record-dir');
    expect(result.stdout).toContain('--record-format');
    expect(result.stdout).toContain('--record-quality');
    expect(result.stdout).toContain('--no-highlights');
    expect(result.stdout).toContain('Sensitive fields');
  });

  test('bp connect --help documents recording options', async () => {
    const result = await runCLI(['connect', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--browser-url');
    expect(result.stdout).toContain('--page-url');
    expect(result.stdout).toContain('--channel');
    expect(result.stdout).toContain('--user-data-dir');
    expect(result.stdout).toContain('Auto-connect to local Chrome');
    expect(result.stdout).toContain('--record');
    expect(result.stdout).toContain('--record-format');
    expect(result.stdout).toContain('--record-quality');
    expect(result.stdout).toContain('--no-highlights');
    expect(result.stdout).not.toContain('--new-tab --url');
  });

  test('bp eval --help keeps file input and treats formatting as global long-form only', async () => {
    const result = await runCLI(['eval', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('-f, --file <path>');
    expect(result.stdout).toContain('--script');
    expect(result.stdout).toContain('/tmp/bp-probe.js');
    expect(countOccurrences(result.stdout, '-f, --format')).toBe(0);
    expect(result.stdout).toContain('--debug');
  });

  test('bp trace --help distinguishes blocking and bounded background capture', async () => {
    const result = await runCLI(['trace', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Foreground/blocking');
    expect(result.stdout).toContain('Background/non-blocking');
    expect(result.stdout).toContain('--background');
    expect(result.stdout).toContain('10 minutes');
    expect(result.stdout).toContain('100 MB');
    expect(result.stdout).toContain('http | ws');
    expect(result.stdout).toContain('status');
    expect(result.stdout).toContain('stop');
  });

  test('bp webmcp --help explains local policy requirements', async () => {
    const result = await runCLI(['webmcp', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('#enable-webmcp-testing');
    expect(result.stdout).toContain('same-origin documents are allowed by default');
    expect(result.stdout).toContain('allow="tools"');
  });

  test('bp screenshot --help documents image format without global -f collision', async () => {
    const result = await runCLI(['screenshot', '--help']);

    expect(result.exitCode).toBe(0);
    expect(countOccurrences(result.stdout, '-f, --format')).toBe(1);
    expect(result.stdout).toContain('Image format: png | jpeg | webp');
    expect(result.stdout).not.toContain('Output format: json | pretty');
  });

  test('bp text --help documents --selector only', async () => {
    const result = await runCLI(['text', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--selector <selector>');
    expect(result.stdout).not.toContain('-s, --selector');
  });

  test('bp clean --help documents size-based cleanup', async () => {
    const result = await runCLI(['clean', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--max-size');
    expect(result.stdout).toContain('100MB');
  });
});
