/** Launches an isolated Chrome for tests. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Launcher } from 'chrome-launcher';

export interface TestChrome {
  port: number;
  pid: number;
  kill(): Promise<void>;
}

/**
 * Chrome picks its own debugging port and reports it in its profile. chrome-launcher's
 * `launch()` picks a free port first and starts Chrome later, so another process can take
 * the port in between; Chrome then runs without a port and the launch fails after 25 s.
 */
export async function launchChrome(
  options: { chromePath?: string; chromeFlags?: string[]; userDataDir?: string } = {}
): Promise<TestChrome> {
  const path =
    options.chromePath ??
    process.env['BROWSER_PILOT_CHROME_PATH'] ??
    process.env['CHROME_PATH'] ??
    Launcher.getFirstInstallation();
  if (!path) throw new Error('Chrome is not installed');

  const profile = options.userDataDir ?? (await mkdtemp(join(tmpdir(), 'bp-chrome-')));
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, { force: true });

  const child = spawn(
    path,
    [
      ...Launcher.defaultFlags(),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      ...(options.chromeFlags ?? []),
      'about:blank',
    ],
    { detached: true, stdio: 'ignore' }
  );
  let startError: Error | undefined;
  child.once('error', (error) => {
    startError = error;
  });
  const exited = once(child, 'exit').catch(() => undefined);

  const kill = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      await exited;
    }
    // Helper processes can still be writing to the profile for a moment.
    if (!options.userDataDir) await rm(profile, { recursive: true, force: true, maxRetries: 20 });
  };

  // macOS can hold a new process for over a minute while it checks Chrome's code signature.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (startError) throw startError;
    if (child.exitCode !== null || child.signalCode !== null) {
      const status = child.exitCode ?? child.signalCode;
      await kill();
      throw new Error(`Chrome exited during startup (${status})`);
    }
    const [port, browserPath] = (await readFile(portFile, 'utf8').catch(() => '')).split('\n');
    if (port && browserPath) return { port: Number(port), pid: child.pid!, kill };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await kill();
  throw new Error('Chrome did not open its debugging port within 120s');
}
