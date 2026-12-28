import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Fails if bunfig.toml stops loading tests/preload.ts, which keeps every suite away from the
// developer's real ~/.browser-pilot.
test('tests and the processes they start use a temporary HOME', () => {
  const home = homedir();
  const script = 'process.stdout.write(require("node:os").homedir())';
  const command = [process.execPath, '-e', script];

  expect(home.startsWith(join(tmpdir(), 'bp-home-'))).toBe(true);
  expect(Bun.spawnSync(command).stdout.toString()).toBe(home);
  expect(Bun.spawnSync({ cmd: command }).stdout.toString()).toBe(home);
  expect(spawnSync(process.execPath, ['-e', script]).stdout.toString()).toBe(home);
});

test('the temporary HOME also applies when tests start inside a test directory', () => {
  const tests = dirname(import.meta.dir);
  const directories = [...new Bun.Glob('**/*.test.ts').scanSync(tests)].map((file) =>
    join(tests, dirname(file))
  );
  for (const directory of [tests, ...new Set(directories)])
    expect(existsSync(join(directory, 'bunfig.toml')), directory).toBe(true);

  const nested = Bun.spawnSync(
    [process.execPath, 'test', './home-isolation.test.ts', '-t', 'processes they start'],
    {
      cwd: import.meta.dir,
      // Not the temporary HOME of this process, which would hide a missing preload.
      env: { ...process.env, HOME: join(tmpdir(), 'startup-home') },
      stderr: 'pipe',
    }
  );
  expect(nested.exitCode, nested.stderr.toString()).toBe(0);
});
