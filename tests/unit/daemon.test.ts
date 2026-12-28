import { describe, expect, jest, mock, test } from 'bun:test';

// --- Daemon lifecycle tests ---

describe('daemon lifecycle', () => {
  test('isDaemonAlive returns false for non-existent PID', async () => {
    const { isDaemonAlive } = await import('../../src/daemon/lifecycle.ts');
    expect(isDaemonAlive(99999999)).toBe(false);
  });

  test('isDaemonAlive returns true for own PID', async () => {
    const { isDaemonAlive } = await import('../../src/daemon/lifecycle.ts');
    expect(isDaemonAlive(process.pid)).toBe(true);
  });

  test('a denied signal does not report a live daemon as stopped', async () => {
    // Other unit files mock this module, so exercise the real implementation
    // in a child process with an isolated module registry.
    const script = `
      import { isDaemonAlive, stopDaemon } from './src/daemon/lifecycle.ts';
      const pid = 23456789;
      const originalKill = process.kill;
      process.kill = (target, signal) => {
        if (target === pid) throw Object.assign(new Error('Permission denied'), { code: 'EPERM' });
        return originalKill(target, signal);
      };
      if (!isDaemonAlive(pid) || await stopDaemon(pid, 1)) process.exit(1);
    `;
    const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', script], {
      cwd: new URL('../..', import.meta.url).pathname,
      stderr: 'pipe',
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code, stderr).toBe(0);
  });

  test('the idle timer fires once, a full timeout after the last reset, unless stopped', async () => {
    const { createIdleTimer } = await import('../../src/daemon/lifecycle.ts');
    jest.useFakeTimers();
    try {
      const neverReset = mock(() => {});
      createIdleTimer(neverReset, 100);
      jest.advanceTimersByTime(100);
      expect(neverReset).toHaveBeenCalledTimes(1);

      const onIdle = mock(() => {});
      const timer = createIdleTimer(onIdle, 100);
      jest.advanceTimersByTime(99);
      timer.reset();
      jest.advanceTimersByTime(99);
      expect(onIdle).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(onIdle).toHaveBeenCalledTimes(1);

      timer.reset();
      timer.stop();
      jest.advanceTimersByTime(1000);
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('daemon registry', () => {
  test('connection IDs are deterministic and do not contain endpoint secrets', async () => {
    const { connectionKeyForBrowser, daemonIdForConnection, endpointFingerprint } = await import(
      '../../src/daemon/registry.ts'
    );
    const key = `generic:${endpointFingerprint('ws://localhost:9222/devtools/browser/secret')}`;
    expect(daemonIdForConnection(key)).toHaveLength(24);
    expect(key).not.toContain('secret');
    expect(
      connectionKeyForBrowser({
        provider: 'generic',
        wsUrl: 'ws://localhost:9222/devtools/browser/rotating-token',
        userDataDir: '/tmp/chrome-profile',
      })
    ).toBe('generic:profile:/tmp/chrome-profile');
  });

  test('owner-checked removal cannot erase a replacement descriptor', async () => {
    const { readDaemonDescriptor, removeOwnedDaemonDescriptor, writeDaemonDescriptor } =
      await import('../../src/daemon/registry.ts');
    const id = `test-${crypto.randomUUID()}`;
    await writeDaemonDescriptor({
      schemaVersion: 1,
      id,
      connectionKey: `test:${id}`,
      endpointFingerprint: 'fingerprint',
      pid: process.pid,
      socketPath: `/tmp/${id}.sock`,
      startedAt: new Date().toISOString(),
    });
    try {
      expect(await removeOwnedDaemonDescriptor(id, process.pid + 1)).toBe(false);
      expect((await readDaemonDescriptor(id))?.pid).toBe(process.pid);
    } finally {
      await removeOwnedDaemonDescriptor(id, process.pid);
    }
  });

  test('registry locks do not steal a lock from a live owner', async () => {
    const { acquireDaemonLock } = await import('../../src/daemon/registry.ts');
    const id = `test-${crypto.randomUUID()}`;
    const release = await acquireDaemonLock(id);
    try {
      await expect(acquireDaemonLock(id, 50)).rejects.toThrow('Timed out');
    } finally {
      await release();
    }
  });
});

// --- Connect command --no-daemon parsing ---

describe('connect command argument parsing', () => {
  test('--no-daemon is listed in help text', async () => {
    const { connectCommand } = await import('../../src/cli/commands/connect.ts');

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));

    await connectCommand([], { help: true });

    console.log = origLog;

    const helpText = logs.join('\n');
    expect(helpText).toContain('--no-daemon');
    expect(helpText).toContain('--daemon-idle');
  });
});

// --- Daemon command ---

describe('daemon command', () => {
  test('shows help when no subcommand given', async () => {
    const { daemonCommand } = await import('../../src/cli/commands/daemon.ts');

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));

    await daemonCommand([], {});

    console.log = origLog;

    const helpText = logs.join('\n');
    expect(helpText).toContain('bp daemon');
    expect(helpText).toContain('status');
    expect(helpText).toContain('stop');
    expect(helpText).toContain('logs');
  });
});
