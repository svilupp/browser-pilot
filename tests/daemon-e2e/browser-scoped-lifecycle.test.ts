import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDaemonAlive } from '../../src/daemon/lifecycle.ts';
import { decodeObject, jsonString, optionalJson, parseJson } from '../../src/utils/json.ts';
import { generateSessionName, runCLI } from '../cli/setup.ts';
import { createAutoConnectHarness, destroyHarness } from '../utils/harness.ts';
import { waitUntil } from '../utils/retry.ts';

describe('Packaged browser-scoped daemon lifecycle', () => {
  test('reuses, survives logical close, and performs one serialized crash recovery', async () => {
    const harness = await createAutoConnectHarness('beta');
    const firstSession = generateSessionName();
    const secondSession = generateSessionName();
    const thirdSession = generateSessionName();

    try {
      const first = await runCLI(['connect', '--name', firstSession, '--json'], {
        env: harness.discoveryEnv,
      });
      const second = await runCLI(['connect', '--name', secondSession, '--json'], {
        env: harness.discoveryEnv,
      });

      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      expect(second.json).toMatchObject({
        transport: 'daemon',
        daemon: {
          pid: (first.json as { daemon?: { pid?: number } }).daemon?.pid,
        },
      });

      const daemonPid = (first.json as { daemon?: { pid?: number } }).daemon?.pid;
      expect(typeof daemonPid).toBe('number');
      const sessionFile = (name: string) =>
        join(harness.homeDir!, '.browser-pilot', 'sessions', `${name}.json`);
      for (const name of [firstSession, secondSession]) {
        const closed = await runCLI(['close', '-s', name], { env: harness.discoveryEnv });
        expect(closed.exitCode).toBe(0);
        expect(existsSync(sessionFile(name))).toBe(false);
      }

      const afterLogicalClose = await runCLI(['daemon', 'list', '--json'], {
        env: harness.discoveryEnv,
      });
      expect(afterLogicalClose.json).toMatchObject({
        daemons: expect.arrayContaining([expect.objectContaining({ pid: daemonPid })]),
      });

      const third = await runCLI(['connect', '--name', thirdSession, '--json'], {
        env: harness.discoveryEnv,
      });
      expect(third.json).toMatchObject({ daemon: { pid: daemonPid } });

      const persisted = decodeObject(parseJson(await readFile(sessionFile(thirdSession), 'utf8')), {
        daemon: optionalJson((value) =>
          decodeObject(value, { cdpSessionId: optionalJson(jsonString) })
        ),
      });
      expect(typeof persisted.daemon?.cdpSessionId).toBe('string');

      process.kill(daemonPid!, 'SIGKILL');
      await waitUntil(() => !isDaemonAlive(daemonPid!), { message: 'daemon did not exit' });
      const page = () =>
        runCLI(['page', '-s', thirdSession, '--json'], { env: harness.discoveryEnv });
      const concurrentRecovery = await Promise.all([page(), page()]);
      // The recovered daemon admits one command at a time (docs/cli.md), so the other command may
      // be refused, but only with `session_busy`, and the lease must be free again afterwards.
      expect(concurrentRecovery.some((result) => result.exitCode === 0)).toBe(true);
      for (const { exitCode, stdout, stderr } of concurrentRecovery) {
        if (exitCode !== 0)
          expect({ stdout, stderr }).toEqual({
            stdout: '',
            stderr: expect.stringContaining('session_busy'),
          });
      }
      expect((await page()).exitCode).toBe(0);

      const recoveredStatus = await runCLI(['daemon', 'status', '-s', thirdSession, '--json'], {
        env: harness.discoveryEnv,
      });
      expect(recoveredStatus.json).toMatchObject({
        daemon: 'running',
        responsive: true,
      });
      const recoveredPid = (recoveredStatus.json as { pid: number }).pid;
      expect(recoveredPid).not.toBe(daemonPid);

      const recoveredList = await runCLI(['daemon', 'list', '--json'], {
        env: harness.discoveryEnv,
      });
      const daemons = (recoveredList.json as { daemons?: Array<{ pid?: number }> }).daemons ?? [];
      expect(daemons).toHaveLength(1);
      expect(daemons[0]?.pid).toBe(recoveredPid);

      const stopped = await runCLI(['daemon', 'stop', '-s', thirdSession], {
        env: harness.discoveryEnv,
      });
      expect(stopped.exitCode).toBe(0);
      await waitUntil(() => !isDaemonAlive(recoveredPid), { message: 'daemon did not stop' });
    } finally {
      await runCLI(['close', '-s', firstSession], { env: harness.discoveryEnv }).catch(() => {});
      await runCLI(['close', '-s', secondSession], { env: harness.discoveryEnv }).catch(() => {});
      await runCLI(['close', '-s', thirdSession], { env: harness.discoveryEnv }).catch(() => {});
      await destroyHarness(harness);
    }
  }, 180000);
});
