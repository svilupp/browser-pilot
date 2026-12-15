import { createProvider } from '../../providers/index.ts';
import type { LiveViewOptions } from '../../providers/types.ts';
import { parseArgs } from '../../shell/args.ts';
import { resolveSession } from '../attach.ts';
import { output } from '../output.ts';
import type { SessionData } from '../session.ts';

const LIVE_HELP = `
bp live - Print a private live preview URL for an existing cloud browser

Usage:
  bp live [-s <session>] [--mode tab|full|devtools] [--target-id <id>]
          [--expires-in <seconds>] [--interactive] [--json]

  Cloudflare Chromium   Read-only by default. Supports tab, full and devtools.
  Browserbase           Requires --interactive. Supports tab and devtools.
  Browser Use           Requires --interactive. Session-wide, provider-managed expiry.

Options:
  -s, --session <id>     Session to view (default: most recent)
  --target-id <id>       View another tab without switching the pinned target
  --mode <mode>          tab (default), full (all tabs) or devtools
  --expires-in <seconds> Link lifetime, default 300. Cloudflare 60–3600,
                         Browserbase 60–21600. Does not extend the session.
  --interactive          Allow the viewer to control the browser
  --json                 Include provider, session, scope and access in JSON
  -h, --help             Show this help

Uses provider credentials from the environment. Plain output is the URL alone.
Treat it as a credential. Anyone with the link can see the page.
Cloudflare expiry only limits when a viewer can connect. Background tabs can
stream blank frames. For a new session, navigate the initial tab with bp exec.

Examples:
  bp connect --provider cloudflare --name shop
  bp exec -s shop '{"action":"goto","url":"https://example.com"}'
  bp live -s shop
  bp live -s shop --mode full --expires-in 120 --json
  bp live -s shop --interactive
`.trimEnd();

function parseLiveArgs(args: string[]): LiveViewOptions {
  const { flags, switches, positionals } = parseArgs(args, {
    flags: ['--mode', '--target-id', '--expires-in'],
    switches: ['--interactive'],
  });
  if (positionals.length) throw new Error('Unexpected argument. Use "bp live --help".');
  const mode = flags.get('--mode');
  if (mode !== undefined && mode !== 'tab' && mode !== 'full' && mode !== 'devtools')
    throw new Error('--mode requires tab, full, or devtools');
  const targetId = flags.get('--target-id');
  if (targetId !== undefined && (!targetId || targetId.startsWith('-')))
    throw new Error('--target-id requires a page target ID');
  const expiry = flags.get('--expires-in');
  if (expiry !== undefined && !/^\d+$/.test(expiry))
    throw new Error('--expires-in requires whole seconds');
  return {
    mode,
    targetId,
    interactive: switches.has('--interactive'),
    expiresInSeconds: expiry === undefined ? undefined : Number(expiry),
  };
}

function isKitesurf(session: SessionData): boolean {
  return (
    session.metadata?.['detectedEngine'] === 'kitesurf' ||
    session.cloudflareRequest?.provider === 'cloudflare:kitesurf'
  );
}

/** Local discovery only. Never fetch a signed URL during connect or list. */
export function liveViewHint(session: SessionData): string | undefined {
  if (!session.providerSessionId) return;
  const command = `bp live -s ${session.id}`;
  if (session.provider === 'browser-use') return `${command} --interactive`;
  if (!session.targetId) return;
  if (session.provider === 'browserbase') return `${command} --interactive`;
  return session.provider === 'cloudflare' && !isKitesurf(session) ? command : undefined;
}

export async function liveCommand(
  args: string[],
  globalOptions: { session?: string; format?: 'json' | 'pretty'; help?: boolean }
): Promise<void> {
  if (globalOptions.help) {
    output(LIVE_HELP);
    return;
  }
  // Other commands (notably trace) allow a bare -s for the latest session.
  if ('session' in globalOptions && !globalOptions.session)
    throw new Error('--session requires a session ID');
  const options = parseLiveArgs(args);
  const session = await resolveSession(globalOptions.session);
  const { provider, providerSessionId } = session;
  if (provider !== 'cloudflare' && provider !== 'browserbase' && provider !== 'browser-use') {
    throw new Error(
      'Live view requires Cloudflare Chromium, Browserbase or Browser Use. For a still image use "bp screenshot".'
    );
  }
  if (provider === 'cloudflare' && isKitesurf(session))
    throw new Error(
      'Kitesurf has no persistent allocation ID. Use cloudflare:chromium for live view.'
    );
  if (!providerSessionId) throw new Error('Missing provider session ID. Check "bp list --info".');
  if (provider !== 'browser-use') options.targetId ??= session.targetId;

  // Use the provider API directly. Do not start a daemon, recover a session or change its binding.
  const client = createProvider({
    provider,
    cloudflare: provider === 'cloudflare' ? session.cloudflareRequest?.cloudflare : undefined,
  });
  if (!client.getLiveView) throw new Error('Provider does not support live view');
  const view = await client.getLiveView(providerSessionId, options);
  output(
    globalOptions.format === 'json'
      ? { success: true, sessionId: session.id, provider, ...view }
      : view.url,
    globalOptions.format
  );
}
