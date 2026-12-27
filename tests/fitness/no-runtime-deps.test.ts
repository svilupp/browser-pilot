/**
 * Fitness: No runtime dependencies in src/
 *
 * Verifies the zero-dependency policy: src/ must not import packages
 * outside node: builtins and bun: builtins. Type-only imports are allowed.
 */
import { expect, test } from 'bun:test';
import { extractSpecifiers } from './import-specifiers.ts';

const ALLOWED_PREFIXES = ['.', 'node:', 'bun:'];

// `ws` is an optional peer dependency, so the Node transport may only load it on demand.
const ALLOWED_DYNAMIC_IMPORTS = new Set(['src/adapters/node/transport.ts: ws']);

test('no runtime dependencies in src/', async () => {
  const violations: string[] = [];

  for await (const file of new Bun.Glob('src/**/*.ts').scan('.')) {
    for (const { specifier, typeOnly, dynamic } of extractSpecifiers(await Bun.file(file).text())) {
      if (typeOnly || ALLOWED_PREFIXES.some((prefix) => specifier.startsWith(prefix))) continue;
      const found = `${file}: ${specifier}`;
      if (!dynamic || !ALLOWED_DYNAMIC_IMPORTS.has(found)) violations.push(found);
    }
  }

  expect(violations).toEqual([]);
});
