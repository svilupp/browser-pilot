/**
 * Fitness: `browser-pilot/core` portability
 *
 * Statically walks the import graph reachable from `src/core/index.ts`
 * (resolving relative `.ts` imports, including type-only and literal dynamic
 * imports) and asserts that no reachable file:
 *  - imports `node:*`, bare `fs`, `bun:*`, `chrome-launcher`, or `just-bash`
 *  - lives under `src/cli/` or `src/daemon/`
 *  - is `src/providers/local-discovery.ts` or `src/runtime/env.ts`
 *  - contains a raw `process.env` token (secrets must come through SecretsPort)
 *  - calls `process.cwd()`
 *
 * Also bundles the core entry with `Bun.build({ target: 'browser' })` and
 * asserts success. Note the bundle check alone is weak (Bun shims node
 * built-ins for browser targets), so the static walk is the real gate.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { extractSpecifiers } from './import-specifiers.ts';

const CORE_ENTRY = 'src/core/index.ts';
const REPO_ROOT = resolve(import.meta.dir, '../..');

const FORBIDDEN_FILE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /^src\/cli\//, reason: 'CLI code' },
  { pattern: /^src\/daemon\//, reason: 'daemon code' },
  {
    pattern: /^src\/providers\/local-discovery\.ts$/,
    reason: 'local Chrome discovery (Node-only)',
  },
  { pattern: /^src\/runtime\/env\.ts$/, reason: 'ambient env access (use SecretsPort)' },
  { pattern: /^src\/artifacts\/node\.ts$/, reason: 'Node artifact sink (adapter-only)' },
];

const FORBIDDEN_SPECIFIER_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^(node:|fs(\/|$))/, label: 'Node built-in import' },
  { pattern: /^bun(:|$)/, label: 'bun:* import' },
  { pattern: /^chrome-launcher$/, label: 'chrome-launcher import' },
  { pattern: /^just-bash(\/|$)/, label: 'just-bash import' },
];

function walkGraph(
  entry: string,
  options: { allowTypeOnlySpecifiers?: string[] } = {}
): { files: string[]; violations: string[] } {
  const seen = new Set<string>();
  const violations: string[] = [];
  const queue = [resolve(REPO_ROOT, entry)];
  const allowTypeOnly = new Set(options.allowTypeOnlySpecifiers ?? []);

  while (queue.length > 0) {
    const absolute = queue.pop()!;
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    const relPath = relative(REPO_ROOT, absolute);

    for (const { pattern, reason } of FORBIDDEN_FILE_PATTERNS) {
      if (pattern.test(relPath)) {
        violations.push(`${relPath}: forbidden in core graph (${reason})`);
      }
    }

    const source = readFileSync(absolute, 'utf8');

    // Ambient process access check (skip comment lines).
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trimStart();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/\bprocess\.env\b/.test(trimmed)) {
        violations.push(`${relPath}:${i + 1}: raw process.env token in core graph`);
      }
      if (/\bprocess\.cwd\(\)/.test(trimmed)) {
        violations.push(`${relPath}:${i + 1}: process.cwd() in core graph`);
      }
    }

    for (const { specifier, typeOnly } of extractSpecifiers(source)) {
      if (specifier.startsWith('.')) {
        queue.push(resolve(dirname(absolute), specifier));
        continue;
      }
      if (typeOnly && allowTypeOnly.has(specifier)) continue;
      for (const { pattern, label } of FORBIDDEN_SPECIFIER_PATTERNS) {
        if (pattern.test(specifier)) {
          violations.push(`${relPath}: ${label} ('${specifier}')`);
        }
      }
    }
  }

  return { files: [...seen].map((file) => relative(REPO_ROOT, file)), violations };
}

test('core import graph is portable (no node:*, chrome-launcher, cli/daemon, env)', () => {
  const { files, violations } = walkGraph(CORE_ENTRY);
  // Sanity: the walker actually traversed the graph.
  expect(files.length).toBeGreaterThan(20);
  expect(files).toContain('src/browser/browser.ts');
  expect(violations).toEqual([]);
});

test('adapters/memory import graph is portable too', () => {
  const { violations } = walkGraph('src/adapters/memory/index.ts');
  expect(violations).toEqual([]);
});

test('shell import graph is portable (no just-bash dependency at all)', () => {
  const { files, violations } = walkGraph('src/shell/index.ts');
  expect(files.length).toBeGreaterThan(3);
  expect(violations).toEqual([]);
});

test('just-bash adapter import graph is portable (type-only `just-bash` import allowed)', () => {
  const { files, violations } = walkGraph('src/just-bash/index.ts', {
    allowTypeOnlySpecifiers: ['just-bash'],
  });
  expect(files.length).toBeGreaterThan(3);
  expect(violations).toEqual([]);
});

test('artifacts/memory import graph is portable', () => {
  const { violations } = walkGraph('src/artifacts/memory.ts');
  expect(violations).toEqual([]);
});

test('named portable modules stay portable even if the core entry stops reaching them', () => {
  for (const entry of [
    'src/browser/page.ts',
    'src/browser/browser.ts',
    'src/browser/actionability.ts',
    'src/browser/types.ts',
    'src/browser/snapshot-diff.ts',
    'src/browser/keyboard.ts',
    'src/cdp/client.ts',
    'src/cdp/protocol.ts',
    'src/wait/strategies.ts',
    'src/providers/types.ts',
    'src/actions/types.ts',
    'src/actions/conditions.ts',
  ]) {
    expect({ entry, violations: walkGraph(entry).violations }).toEqual({ entry, violations: [] });
  }
});

test('import extraction sees every import form', () => {
  const source = [
    "import { a } from 'one-line';",
    "import {\n  a, // the page's handle; from 'nowhere'\n  /* it's */ b,\n} from 'multi-line';",
    "export type {\n  T,\n} from 'type-only';",
    "/* portable */ import type { S } from 'after-comment';",
    "import 'side-effect';",
    'await import(`dynamic`);',
    "import(/* @vite-ignore */ 'commented-argument');",
    "require('required');",
  ].join('\n');
  const plain = { typeOnly: false, dynamic: false };
  expect(extractSpecifiers(source)).toEqual([
    { ...plain, specifier: 'one-line' },
    { ...plain, specifier: 'multi-line' },
    { ...plain, specifier: 'type-only', typeOnly: true },
    { ...plain, specifier: 'after-comment', typeOnly: true },
    { ...plain, specifier: 'side-effect' },
    { ...plain, specifier: 'dynamic', dynamic: true },
    { ...plain, specifier: 'commented-argument', dynamic: true },
    { ...plain, specifier: 'required' },
  ]);
});

test('core entry bundles for a browser target', async () => {
  const result = await Bun.build({
    entrypoints: [resolve(REPO_ROOT, CORE_ENTRY)],
    target: 'browser',
    throw: false,
  });
  const logs = result.logs.map((log) => String(log.message));
  expect({ success: result.success, logs }).toEqual({ success: true, logs: [] });
});
