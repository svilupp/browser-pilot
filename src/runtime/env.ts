/**
 * Centralized environment variable access.
 *
 * All env reads in library code should go through this module so that
 * ast-grep can enforce the boundary and tests can inject overrides.
 */

import { MAX_TIMER_MS } from './clock.ts';

function getProcessEnv(): Record<string, string | undefined> {
  if (typeof globalThis.process !== 'undefined' && globalThis.process.env) {
    return globalThis.process.env;
  }
  return {};
}

/**
 * Shared overrides for tests or host initialization. Values take precedence
 * over the process environment and are never logged here.
 *
 * This is module-level state, not request-local configuration. Concurrent
 * callers should pass credentials through connection options instead of
 * setting and clearing overrides around each request. Portable connections
 * do not read this layer.
 */
let envOverrides: Record<string, string | undefined> = {};

/** Merge overrides into the active override layer. Values take precedence over `process.env`. */
export function setEnvOverrides(overrides: Record<string, string | undefined>): void {
  envOverrides = { ...envOverrides, ...overrides };
}

/**
 * Clear all active overrides, reverting `getEnv`/`requireEnv` to `process.env`
 * only. Intended for test teardown (single-threaded, single-tenant); do not
 * call this per-request in a concurrent server/Worker context — see the
 * module doc comment above.
 */
export function clearEnvOverrides(): void {
  envOverrides = {};
}

/**
 * Run `fn` with `overrides` merged on top of the current overrides, restoring
 * the previous overrides afterward (even if `fn` throws or rejects).
 *
 * Like `setEnvOverrides`/`clearEnvOverrides`, this mutates a single shared
 * module-level layer, so concurrent callers on the same isolate can still
 * interleave and observe each other's overrides mid-flight. Safe for
 * single-threaded test code; for concurrent request handling prefer passing
 * credentials explicitly instead.
 */
export async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T
): Promise<T> {
  const previous = envOverrides;
  envOverrides = { ...previous, ...overrides };
  try {
    return await fn();
  } finally {
    envOverrides = previous;
  }
}

/** Read an override or process environment value; undefined when neither is present. */
export function getEnv(name: string): string | undefined {
  if (name in envOverrides) return envOverrides[name];
  return getProcessEnv()[name];
}

/** Read an environment variable, throwing if missing. */
export function requireEnv(name: string): string {
  const value = getEnv(name);
  if (value === undefined || value === '') {
    throw new Error(`Required environment variable ${name} is not set`);
  }
  return value;
}

/** Whether a boolean setting is on (`1` or `true`). */
export function isEnvEnabled(name: string): boolean {
  return ['1', 'true'].includes((getEnv(name) ?? '').trim().toLowerCase());
}

/** Whether CI/hermetic execution explicitly disables detached daemons. */
export function isDaemonDisabledByEnv(): boolean {
  return isEnvEnabled('BROWSER_PILOT_NO_DAEMON');
}

/** Time allowed for daemon connections, identity checks and leases. */
export function getDaemonTimeoutMs(defaultMs: number): number {
  const raw = (getEnv('BROWSER_PILOT_DAEMON_TIMEOUT_MS') ?? '').trim();
  if (!raw) return defaultMs;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS)
    throw new Error(
      `BROWSER_PILOT_DAEMON_TIMEOUT_MS must be a positive integer in milliseconds, got "${raw}"`
    );
  return value;
}

/** Snapshot the active environment including explicit overrides. */
export function getEnvironment(): Record<string, string | undefined> {
  return { ...getProcessEnv(), ...envOverrides };
}
