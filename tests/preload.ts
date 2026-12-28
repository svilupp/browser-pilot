/**
 * Runs before every `bun test` (bunfig.toml) and replaces HOME with a temporary directory, so
 * no test can read or delete the developer's ~/.browser-pilot sessions and daemons.
 */
import { afterAll, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(os.tmpdir(), 'bp-home-'));
process.env['HOME'] = home;

// Bun reads HOME once at startup, so changing the variable does not change os.homedir().
const homedir = () => home;
await mock.module('node:os', () => ({ ...os, homedir, default: { ...os, homedir } }));

// Bun.spawn() without `env` also passes the startup environment, not process.env.
const { spawn, spawnSync } = Bun;
const withEnv = ([command, options]: unknown[]) =>
  Array.isArray(command)
    ? [command, { env: process.env, ...(options as object) }]
    : [{ env: process.env, ...(command as object) }];
Object.assign(Bun, {
  spawn: (...args: unknown[]) => Reflect.apply(spawn, Bun, withEnv(args)),
  spawnSync: (...args: unknown[]) => Reflect.apply(spawnSync, Bun, withEnv(args)),
});

afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
