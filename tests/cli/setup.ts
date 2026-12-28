/**
 * CLI test setup and utilities
 *
 * Each test file gets its own isolated harness (browser + server instance)
 * to avoid conflicts when tests run in parallel.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createTestHarness, destroyHarness, type TestHarness } from '../utils/harness.ts';

export interface CLIResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  json?: unknown;
}

interface RunCLIOptions {
  env?: Record<string, string | undefined>;
}

// Each CLI test file gets its own isolated harness
let fileHarness: TestHarness | null = null;
// Without setup(), commands share the temporary HOME created by tests/preload.ts.
let fileHome: string | null = null;

/** Directory where the commands started by runCLI() keep their sessions. */
export function getSessionDir(): string {
  return join(fileHome ?? homedir(), '.browser-pilot', 'sessions');
}

/**
 * Run the CLI with given arguments
 *
 * Uses Bun.spawn() instead of shell template ($`...`) for reliable behavior
 * in CI environments. The shell syntax can hang in GitHub Actions.
 */
export async function runCLI(args: string[], options: RunCLIOptions = {}): Promise<CLIResult> {
  const cliEntry = process.env['BROWSER_PILOT_TEST_CLI_ENTRY'] ?? './src/cli/index.ts';
  const proc = Bun.spawn(['bun', cliEntry, ...args], {
    env: { ...process.env, HOME: fileHome ?? homedir(), ...options.env },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore', // Critical: don't wait for stdin in CI
  });

  // Read stdout and stderr as text
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;

  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    // Not JSON output
  }

  return {
    stdout,
    stderr,
    exitCode,
    json,
  };
}

/**
 * Initialize test harness for CLI tests
 * Creates an isolated harness for this test file
 */
export async function setup() {
  console.log('\n  Setting up CLI test harness...');
  fileHome = await mkdtemp(join(homedir(), 'cli-'));
  fileHarness = await createTestHarness();
  return fileHarness;
}

/**
 * Cleanup test harness
 * Destroys only this file's isolated harness
 */
export async function teardown() {
  if (fileHarness) {
    await destroyHarness(fileHarness);
    fileHarness = null;
  }
  if (fileHome) {
    await rm(fileHome, { recursive: true, force: true, maxRetries: 5 });
    fileHome = null;
  }
}

/**
 * Get base URL for fixture server
 */
export function getBaseUrl(): string {
  if (!fileHarness) {
    throw new Error('CLI test harness not initialized. Call setup() in beforeAll.');
  }
  return fileHarness.baseUrl;
}

/**
 * Get Chrome debugging port
 */
export function getChromePort(): number {
  if (!fileHarness) {
    throw new Error('CLI test harness not initialized. Call setup() in beforeAll.');
  }
  return fileHarness.chrome.port;
}

/**
 * Get WebSocket URL for the browser
 * Fetches from Chrome's /json/version endpoint
 */
export async function getWebSocketUrl(): Promise<string> {
  if (!fileHarness) {
    throw new Error('CLI test harness not initialized. Call setup() in beforeAll.');
  }
  const port = fileHarness.chrome.port;
  const response = await fetch(`http://127.0.0.1:${port}/json/version`);
  const info = (await response.json()) as { webSocketDebuggerUrl: string };
  return info.webSocketDebuggerUrl;
}

/**
 * Generate a unique session name for tests
 */
export function generateSessionName(): string {
  return `test-session-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
}

/** Connect a new session to the file's browser and open a page. Returns the session name. */
export async function openSession(url: string): Promise<string> {
  const name = generateSessionName();
  for (const args of [
    ['connect', '--provider', 'generic', '--url', await getWebSocketUrl(), '--name', name],
    ['exec', '-s', name, JSON.stringify({ action: 'goto', url })],
  ]) {
    const result = await runCLI(args);
    if (result.exitCode !== 0) throw new Error(`bp ${args[0]} failed: ${result.stderr}`);
  }
  return name;
}
