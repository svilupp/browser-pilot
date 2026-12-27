#!/usr/bin/env bun
/**
 * browser-pilot CLI - automation-first browser workflows for agents
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DAEMON_CONNECT_TIMEOUT_MS } from '../daemon/types.ts';
import { getDaemonTimeoutMs, isEnvEnabled } from '../runtime/env.ts';
import { CLI_ROUTE_GROUPS, ROOT_HELP_COMMANDS } from './command-registry.ts';
import { actionsCommand } from './commands/actions.ts';
import { audioCommand } from './commands/audio.ts';
import { cleanCommand } from './commands/clean.ts';
import { closeCommand } from './commands/close.ts';
import { connectCommand } from './commands/connect.ts';
import { daemonCommand } from './commands/daemon.ts';
import { diagnoseCommand } from './commands/diagnose.ts';
import { emitCommand } from './commands/emit.ts';
import { envCommand } from './commands/env.ts';
import { evalCommand } from './commands/eval.ts';
import { execCommand } from './commands/exec.ts';
import { formsCommand } from './commands/forms.ts';
import { listCommand } from './commands/list.ts';
import { liveCommand } from './commands/live.ts';
import { pageCommand } from './commands/page.ts';
import { quickstartCommand } from './commands/quickstart.ts';
import { recordCommand } from './commands/record.ts';
import { reviewCommand } from './commands/review.ts';
import { runCommand } from './commands/run.ts';
import { screenshotCommand } from './commands/screenshot.ts';
import { snapshotCommand } from './commands/snapshot.ts';
import { targetsCommand } from './commands/targets.ts';
import { textCommand } from './commands/text.ts';
import { traceCommand } from './commands/trace.ts';
import { useTargetCommand } from './commands/use-target.ts';
import { webmcpCommand } from './commands/webmcp.ts';
import { loadDotenv } from './dotenv.ts';
import { getCliVersion } from './version.ts';

export { output, renderOutput } from './output.ts';

function buildRootHelp(): string {
  const routeLabelWidth = Math.max(...CLI_ROUTE_GROUPS.map((group) => group.label.length)) + 2;
  const routeLines = CLI_ROUTE_GROUPS.map((group) => {
    const note = group.note ? `  ${group.note}` : '';
    return `  ${group.label.padEnd(routeLabelWidth)}${group.commands.join(', ')}${note}`;
  });

  const commandLabelWidth =
    Math.max(...ROOT_HELP_COMMANDS.map((command) => command.name.length)) + 2;
  const commandLines = ROOT_HELP_COMMANDS.map((command) => {
    return `  ${command.name.padEnd(commandLabelWidth)}${command.description}`;
  });

  return `
bp - automation-first browser CLI for agents

Route the job first:
${routeLines.join('\n')}

Usage:
  bp <command> [options]

Commands:
${commandLines.join('\n')}

Golden paths:
  1. Connect, open a page, inspect it, then act
     bp connect --name dev
     bp exec -s dev '{"action":"goto","url":"https://example.com"}'
     bp snapshot -i -s dev
     bp exec -s dev '[{"action":"click","selector":"ref:e4"}]'

  2. Read content or verify business state
     bp text -s dev --selector main
     bp review -s dev --json

  3. Capture a manual workflow and derive automation
     bp connect --name demo
     bp record -s demo --profile automation -f ./artifacts/demo.recording.json
     # perform the flow, then stop with Ctrl+C
     bp record summary ./artifacts/demo.recording.json
     bp record inspect ./artifacts/demo.recording.json
     bp record derive ./artifacts/demo.recording.json -o ./artifacts/demo.workflow.json
     jq . ./artifacts/demo.workflow.json
     bp run ./artifacts/demo.workflow.json -s demo

     record derive writes browser-pilot JSON steps, not Flightplan TOML.
     Translate the derived steps into Flightplan manually.

  4. Record an MP4 walkthrough
     bp record video -s demo -f walkthrough.mp4 --label "Save a filtered view"
     # Drive the demo session, then press Ctrl+C to save.

  5. Debug a realtime or voice session
     bp trace start -s dev --background
     # reproduce the issue; capture auto-stops after 10m/100MB
     bp trace stop -s dev
     bp trace summary -s dev --view ws
     bp emit ws '{"type":"ping"}' --await 'type=pong' -s dev
     bp audio check -s dev
     bp trace summary -s dev --view voice

Options:
  -s, --session <id>    Session ID
  -f, --format <fmt>    json | pretty (default: pretty)
  --json                Alias for -f json
  --pretty              Alias for -f pretty
  --debug               Enable debug logs for CDP transport
  --trace               Legacy alias for --debug
  --env-file <path>     Load env vars from a dotenv file (default: .env)
  -h, --help            Show help
  --version             Print CLI version

Environment (flags win; switches accept 1 or true; *_MS is milliseconds):
  Variable                         Default         Purpose
  BROWSER_PILOT_AUTH               unset           Saved login for connect, like --auth
  BROWSER_PILOT_DAEMON_TIMEOUT_MS  500/1000/30000  Daemon connection, lease and health ping waits
                                                   Try 15000 on loaded machines
  BROWSER_PILOT_NO_DAEMON          off             Connect directly, like --no-daemon (CI)
  BROWSER_PILOT_NO_DOTENV          off             Skip .env loading (Node only; Bun loads its own)

  Credentials keep their provider's names:
  BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID, BROWSER_USE_API_KEY,
  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, CF_ACCESS_CLIENT_ID,
  CF_ACCESS_CLIENT_SECRET, OPENAI_API_KEY (audio transcription)

Notes:
  Start with "record summary" or "trace summary" before opening raw artifacts.
`.trim();
}

interface GlobalOptions {
  session?: string;
  format?: 'json' | 'pretty';
  trace?: boolean;
  debug?: boolean;
  help?: boolean;
}

export function parseGlobalOptions(args: string[]): {
  options: GlobalOptions;
  remaining: string[];
} {
  const options: GlobalOptions = {
    format: 'pretty',
  };
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;

    if (arg === '-s' || arg === '--session') {
      options.session = args[++i];
    } else if (arg === '-f' || arg === '--format') {
      const nextVal = args[i + 1];
      if (nextVal === 'json' || nextVal === 'pretty') {
        options.format = args[++i] as 'json' | 'pretty';
      } else {
        // Not a known format — pass through as command-specific arg
        // (e.g. `bp snapshot -f interactive`)
        remaining.push(arg);
      }
    } else if (arg === '--json') {
      options.format = 'json';
    } else if (arg === '--pretty') {
      options.format = 'pretty';
    } else if (arg === '--debug' || arg === '--trace') {
      options.debug = true;
      options.trace = true;
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else {
      remaining.push(arg);
    }
  }

  return { options, remaining };
}

/**
 * Extract a global `--env-file <path>` flag from raw argv without disturbing
 * command-specific parsing. Returns the resolved path (default `.env`) and
 * the remaining args with the flag removed.
 *
 * Only scans the leading run of global flags before the subcommand token (or
 * a `--` separator). Once a non-flag token is seen — the subcommand — the
 * rest of argv is passed through untouched, so `bp eval`/`bp exec` payloads
 * that happen to contain the literal string `--env-file` are never consumed.
 * A dangling trailing `--env-file` (no path argument) is a usage error, not a
 * silent fallback to `.env`.
 */
export function extractEnvFileFlag(args: string[]): {
  envFile: string;
  remaining: string[];
  explicit: boolean;
  error?: string;
} {
  let envFile = '.env';
  let explicit = false;
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      remaining.push(...args.slice(i));
      break;
    }
    if (arg === '--env-file') {
      const next = args[i + 1];
      if (next === undefined) {
        return {
          envFile,
          remaining,
          explicit,
          error: '--env-file requires a file path argument',
        };
      }
      envFile = next;
      explicit = true;
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      remaining.push(arg);
      continue;
    }
    // First non-flag token is the subcommand; stop scanning and pass the
    // rest of argv through unchanged.
    remaining.push(...args.slice(i));
    break;
  }

  return { envFile, remaining, explicit };
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const {
    envFile,
    remaining: argsAfterEnvFile,
    explicit: envFileExplicit,
    error: envFileError,
  } = extractEnvFileFlag(rawArgs);

  if (envFileError) {
    console.error(`Error: ${envFileError}`);
    process.exit(1);
  }

  if (!isEnvEnabled('BROWSER_PILOT_NO_DOTENV')) {
    loadDotenv(envFile, { warnOnMissing: envFileExplicit });
  }

  const args = argsAfterEnvFile;

  if (
    args.length === 0 ||
    (args.length === 1 && (args[0] === '--help' || args[0] === '-h' || args[0] === 'help'))
  ) {
    console.log(buildRootHelp());
    process.exit(0);
  }

  if (args.length === 1 && (args[0] === '--version' || args[0] === 'version')) {
    process.stdout.write(`${getCliVersion()}\n`);
    process.exit(0);
  }

  let command = args[0]!;
  let commandArgs = args.slice(1);

  if (command === 'help') {
    if (commandArgs.length === 0) {
      console.log(buildRootHelp());
      process.exit(0);
    }

    command = commandArgs[0]!;
    commandArgs = [...commandArgs.slice(1), '--help'];
  }

  const { options, remaining } = parseGlobalOptions(commandArgs);

  if (options.help && !command) {
    console.log(buildRootHelp());
    process.exit(0);
  }

  try {
    // Reject a bad value here; daemon health checks would report it as a dead daemon.
    if (!options.help) getDaemonTimeoutMs(DAEMON_CONNECT_TIMEOUT_MS);

    switch (command) {
      case 'quickstart':
        await quickstartCommand();
        break;

      case 'connect':
        await connectCommand(remaining, options);
        break;

      case 'live':
        await liveCommand(remaining, options);
        break;

      case 'exec':
        await execCommand(remaining, options);
        break;

      case 'eval':
        await evalCommand(remaining, options);
        break;

      case 'page':
        await pageCommand(remaining, options);
        break;

      case 'forms':
        await formsCommand(remaining, options);
        break;

      case 'targets':
        await targetsCommand(remaining, options);
        break;

      case 'use-target':
        await useTargetCommand(remaining, options);
        break;

      case 'snapshot':
        await snapshotCommand(remaining, options);
        break;

      case 'diagnose':
        await diagnoseCommand(remaining, options);
        break;

      case 'text':
        await textCommand(remaining, options);
        break;

      case 'screenshot':
        await screenshotCommand(remaining, options);
        break;

      case 'close':
        await closeCommand(remaining, options);
        break;

      case 'list':
        await listCommand(remaining, options);
        break;

      case 'clean':
        await cleanCommand(remaining, options);
        break;

      case 'actions':
        await actionsCommand();
        break;

      case 'run':
        await runCommand(remaining, options);
        break;

      case 'record':
        await recordCommand(remaining, options);
        break;

      case 'review':
        await reviewCommand(remaining, options);
        break;

      case 'trace':
        await traceCommand(remaining, options);
        break;

      case 'audio':
        await audioCommand(remaining, options);
        break;

      case 'env':
        await envCommand(remaining, options);
        break;

      case 'listen':
        // Backward compatibility alias: `listen` → `trace tail`
        await traceCommand(['tail', ...remaining], options);
        break;

      case 'emit':
        await emitCommand(remaining, options);
        break;

      case 'daemon':
        await daemonCommand(remaining, options);
        break;

      case 'webmcp':
        await webmcpCommand(remaining, options);
        break;

      case 'help':
      case '--help':
      case '-h':
        console.log(buildRootHelp());
        break;

      default:
        console.error(`Unknown command: ${command}`);
        console.error('Run "bp --help" to see the available command tree.');
        console.log(buildRootHelp());
        process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}

function isDirectExecution(): boolean {
  if (import.meta.main) {
    return true;
  }

  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }

  try {
    return realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// Bun provides import.meta.main; Node requires comparing the executed entry path.
if (isDirectExecution()) {
  void main();
}
