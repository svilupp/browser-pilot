import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';
import { decodeObject, jsonString, parseJson } from './src/utils/json.ts';

const packageJson = decodeObject(
  parseJson(readFileSync(new URL('./package.json', import.meta.url), 'utf8')),
  { version: jsonString }
);

function gitSourceHash(): string {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const trackedDiff = execFileSync('git', ['diff', '--no-ext-diff', '--binary', 'HEAD', '--'], {
      encoding: 'utf8',
    });
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .map((path) => `${path}\0${readFileSync(path)}`)
      .join('\0');
    return createHash('sha256').update(`${head}\0${trackedDiff}\0${untracked}`).digest('hex');
  } catch {
    return 'unknown';
  }
}

const sourceHash = gitSourceHash();
const buildHash = createHash('sha256')
  .update(`${packageJson.version}:${sourceHash}`)
  .digest('hex')
  .slice(0, 16);

const provenanceDefine = {
  __BP_PACKAGE_VERSION__: JSON.stringify(packageJson.version),
  __BP_GIT_SOURCE_HASH__: JSON.stringify(sourceHash),
  __BP_BUILD_HASH__: JSON.stringify(buildHash),
};

export default defineConfig([
  // Library entries — dual ESM + CJS
  {
    entry: {
      index: 'src/index.ts',
      cdp: 'src/cdp/index.ts',
      providers: 'src/providers/index.ts',
      browser: 'src/browser/index.ts',
      actions: 'src/actions/index.ts',
      'core/index': 'src/core/index.ts',
      'adapters/node/index': 'src/adapters/node/index.ts',
      'adapters/bun/index': 'src/adapters/bun/index.ts',
      'adapters/workers/index': 'src/adapters/workers/index.ts',
      'adapters/memory/index': 'src/adapters/memory/index.ts',
      // Keep the shell core and just-bash bridge in the same split graph as
      // core so their CapabilityError value is shared with the root/core
      // entries.
      'shell/index': 'src/shell/index.ts',
      'just-bash/index': 'src/just-bash/index.ts',
    },
    format: ['esm', 'cjs'],
    // Keep module state shared across library subpaths in both module formats.
    splitting: true,
    // Shim `import.meta.url` in CJS outputs so `require()` can load every subpath.
    shims: true,
    dts: true,
    target: 'node18',
    define: provenanceDefine,
    external: ['just-bash', 'ws'],
    outExtension({ format }) {
      return {
        js: format === 'esm' ? '.mjs' : '.cjs',
      };
    },
  },
  // CLI entry — ESM only (uses import.meta.main)
  {
    entry: {
      cli: 'src/cli/index.ts',
      // The daemon is a separately executable entry point. Keeping it as a
      // first-class build artifact is important for packaged/global installs:
      // the CLI must never resolve a source-only `src/daemon/index.ts` path.
      daemon: 'src/daemon/index.ts',
    },
    format: ['esm'],
    dts: true,
    target: 'node18',
    define: {
      ...provenanceDefine,
      __BP_CLI_VERSION__: JSON.stringify(packageJson.version),
    },
    outExtension() {
      return { js: '.mjs' };
    },
  },
]);
