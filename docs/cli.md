# CLI Guide

The `bp` CLI is organized around jobs, not alphabetical commands.

browser-pilot is the lower-level browser interface. For simple, reusable, low-cost automation,
use the companion [Flightplan](https://github.com/svilupp/flightplan) package:
`bunx flightplan --help`.

For local Chrome on Chrome 144+, try plain `bp connect` first after enabling remote debugging in `chrome://inspect/#remote-debugging`. Only add `--channel` or `--user-data-dir` when auto-discovery finds multiple eligible profiles.

Get oriented first:

- `bp --help` shows the routed command tree
- `bp --version` prints the CLI version

## Install

```bash
bun add browser-pilot
# or
npm install browser-pilot
```

Global options:

- `-s, --session <id>` select a session
- `--json` emit machine-readable output
- `--pretty` emit readable text output
- `--debug` enable CDP transport logs; text sent by typing shows only its length, but script source and page content stay visible
- `--trace` legacy alias for `--debug`
- `--env-file <path>` load environment variables from a file (default: `.env`)

The Node CLI loads simple dotenv assignments, quoted values, and comments without
overriding existing environment variables. Set `BROWSER_PILOT_NO_DOTENV=1` to skip
this loader. Bun loads its own environment files before the CLI runs; this flag
does not disable Bun's loader. Multiline values and variable expansion are not
supported by the Node loader.

`bp connect --provider browserbase` reads `BROWSERBASE_API_KEY` and optional
`BROWSERBASE_PROJECT_ID`. Omit the project ID only when the account has exactly
one project. Explicit `--api-key` and `--project-id` take precedence. CLI sessions
request `keepAlive: true` so commands and daemon handoffs can reconnect. This
requires a [Browserbase paid plan](https://docs.browserbase.com/platform/browser/long-sessions/overview).

`bp close` and `bp clean` release Browserbase sessions through the API using `BROWSERBASE_API_KEY`,
including sessions created with an explicit `--api-key`. `close` JSON output includes
`providerRelease`. Pending cleanup exits nonzero and retains the local record for
another cleanup attempt. `clean` reports retained entries and counts only completed
deletions; `--dry-run` makes no release requests. Failed setup also retains a record
if release is pending. These cleanup rules apply to native CLI session records.

The CLI rejects `--provider browserless`: its launch URLs create a new browser per
connection. Use the direct library, or a generic endpoint whose reconnection and
cleanup are managed by your host.

Session transport:

- `bp connect` uses a persistent, browser-scoped daemon by default. Follow-up
  commands attach through its Unix socket and do not open another browser CDP
  WebSocket.
- `bp connect --no-daemon` selects direct mode explicitly.
- Set `BROWSER_PILOT_NO_DAEMON=1` for CI or other environments where detached
  processes are not allowed. The CLI never silently falls back between modes.
- Closing the last local session removes only that logical session; its
  browser-scoped daemon remains available until Chrome exits (or it is stopped
  explicitly). Use `bp daemon list`, then `bp daemon stop --daemon-id <id>`
  when no logical session remains.

## Environment variables

`bp --help` lists the same settings. Browser Pilot's own variables start with
`BROWSER_PILOT_`. Switches accept `1` or `true`, durations end in `_MS`, and a
command-line flag wins over its variable.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BROWSER_PILOT_AUTH` | unset | Saved login for `bp connect`, like `--auth` |
| `BROWSER_PILOT_DAEMON_TIMEOUT_MS` | 500 to connect, 1000 for a lease, 30000 for a health ping | How long a command waits for the daemon, in milliseconds. One value replaces these limits. Try `15000` on heavily loaded machines. |
| `BROWSER_PILOT_NO_DAEMON` | off | Connect directly, like `--no-daemon` |
| `BROWSER_PILOT_NO_DOTENV` | off | Skip the Node CLI's `.env` loader |

Credentials keep their provider's names: `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`,
`BROWSER_USE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CF_ACCESS_CLIENT_ID`,
`CF_ACCESS_CLIENT_SECRET` and `OPENAI_API_KEY`.

## First-party Cloudflare sessions

```sh
# Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the trusted host.
bp connect --provider cloudflare --name cf-shop
bp exec -s cf-shop '{"action":"goto","url":"https://example.com"}'
bp connect --resume cf-shop
bp close -s cf-shop --json
```

`cloudflare` defaults to Chromium for a new allocation; `cloudflare:chromium`
constrains the engine explicitly. `cloudflare:kitesurf` is experimental and
connection-bound. A fresh named connect allocates once and rejects an occupied
name. Resume uses the stored identity, never allocates a replacement, and checks
an explicit provider/engine constraint. Bare `cloudflare` accepts the stored
Cloudflare engine on resume. Chromium owner loss can resume the same allocation;
Kitesurf owner loss requires an explicit new session.

Use `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` in the trusted host.
Fallback pairs in order are `CF_ACCOUNT_ID` / `CF_API_KEY` and
`CLOUDFLARE_BROWSER_ACCOUNT_ID` / `CLOUDFLARE_BROWSER_API_TOKEN`.
The first pair with either variable set wins. `--account-id` overrides
the account ID. Keep the token in the daemon's inherited environment; Cloudflare
CLI `--api-key` literals are rejected before allocation. Provider authentication is separate from website Cloudflare Access headers/cookies.

Cloudflare connect options:

- `--account-id <id>`: override the host account ID.
- `--keep-alive-ms <ms>`: Chromium lifetime, integer 10000–1200000 milliseconds.
- `--provider-session-id <id>`: borrow an existing Chromium allocation.
- `--lab` and `--provider-recording`: Chromium-only provider options.

Kitesurf rejects keep-alive, existing-allocation, lab and provider-recording
options before launch. Existing allocation attachment is borrowed: closing its CLI record does not release the
external allocation. Ownership transfer is a library option
(`cloudflare.takeOwnership`), not a CLI flag. First-party Cloudflare CLI sessions
require the daemon; `--no-daemon` and `BROWSER_PILOT_NO_DAEMON=1` are rejected.
Direct imported Node use needs the optional `ws` peer and no Bun or daemon.
Do not combine first-party provider selection with a generic browser URL.

`close` and `clean` release owned Cloudflare Chromium allocations by exact ID.
`cleanup_pending` exits nonzero and retains the record for retry; a disconnected
socket alone is not release confirmation. `--force` removes only local records
and warns that remote allocation release was skipped. Kitesurf ends with its
owner connection. A stale target attachment can be repaired on the same daemon
only after verifying the exact pinned target still exists.

Runtime checks and local Chromium journeys do not establish live Cloudflare or
payment support. See the [provider guide](providers.md#cloudflare-browser-run),
[Workers host guide](guides/cloudflare-workers.md) and
[validation report](cloudflare-validation.md) for evidence and open gates.

## Command chooser

- `bp snapshot -i`: choose clickable/fillable targets and get refs
- `bp page`: compact page overview
- `bp forms`: enumerate form controls
- `bp text`: read long-form copy or policy content
- `bp review`: inspect structured business state after actions
- `bp diagnose`: debug missing selectors or targeting failures
- `bp exec` / `bp run`: act in the browser
- `bp use-target`: explicitly switch a session to a known tab
- `bp trace`: inspect time-based behavior

## Inspect

Choose this when you need to understand the page before acting.

Primary commands:

- `bp snapshot`
- `bp page`
- `bp forms`
- `bp text`
- `bp targets`
- `bp diagnose`
- `bp review`

Canonical flow:

```bash
bp connect --name dev
bp exec -s dev '{"action":"goto","url":"https://example.com"}'
bp snapshot -i -s dev
bp page -s dev
bp text -s dev --selector main
bp targets -s dev --json
bp use-target <target-id> -s dev
bp diagnose -s dev "submit"
bp review -s dev --json
```

Rules:

- Start with `bp snapshot -i` for most automation tasks.
- Use refs like `ref:e4` in later `bp exec` calls.
- Take a new snapshot after navigation or major DOM changes.
- `bp page` caches the refs it shows in its Actions section, but it is still a compact subset rather than a full target dump.
- Use `bp text` for readable copy.
- On noisy pages, scope `bp text` with `--selector main` or another container.
- Use `bp review` after form submits, checkouts, or other business-state transitions.
- Do not expect `bp review` to be a great first read on dense catalog, search, or marketing pages with lots of nav chrome.
- `bp targets` marks the session tab with `current: true`; `attached: true` does not mean current.
- Use `bp use-target <target-id>` to bind the session to an exact tab.
- Use `bp eval` only as an escape hatch after higher-level commands are insufficient.
- For longer probes, save JavaScript to a temporary file and run `bp eval -f /tmp/bp-probe.js`.
  Add `--script` when the file is an async function body containing top-level `await` or `return`.

Likely next steps:

- `bp exec -s dev '[...]'`
- `bp text -s dev --selector '#main'`
- `bp diagnose -s dev '<selector>'`

## WebMCP

Use WebMCP when the page exposes structured tools through `document.modelContext`:

```bash
bp webmcp status -s dev
bp webmcp list -s dev --json
bp webmcp call addTodo --input '{"text":"Buy milk"}' --confirm-mutation -s dev --json
```

Discovery and invocation run in the attached document context. Tool lists are
refreshed after navigation; tools without `readOnlyHint: true` require the
explicit `--confirm-mutation` acknowledgement. See the [WebMCP guide](guides/webmcp.md)
for secure-context, origin-isolation, origin, and Permissions Policy requirements.

## Automate

Choose this when you already know what to do.

Primary commands:

- `bp exec`
- `bp run`

Inline automation:

```bash
bp exec -s dev '[
  {"action":"goto","url":"https://example.com"},
  {"action":"click","selector":"ref:e4"},
  {"action":"assertText","expect":"Saved"}
]'
```

Saved workflow:

```bash
bp run workflow.json --json
```

Trace-backed waits and assertions available in `exec` / `run`:

- `waitForWsMessage`
- `assertNoConsoleErrors`
- `assertTextChanged`
- `assertPermission`
- `assertMediaTrackLive`

Example:

```bash
bp exec -s dev '[
  {"action":"waitForWsMessage","match":"*realtime*","where":{"type":"session.ready"}},
  {"action":"assertTextChanged","selector":"#status","from":"Connecting","to":"Live"},
  {"action":"assertNoConsoleErrors","windowMs":500}
]'
```

### Verified writes

Pass the same [order-save JSON](examples/save-order.json) to `bp exec -s orders --json -f save-order.json` or `bp run save-order.json -s orders --json` after adapting the record and origin. [Batch actions](guides/batch-actions.md#outcome-conditions) describes how to choose evidence and interpret a lost reply.

- `strictTarget: true` requires all matching alternatives to agree. Use `{"within":"#order-42"}` to require one CSS container.
- `dangerous: true` enables strict targeting and requires fresh positive evidence in `expectAny` or `expectAll`. `failIf` supplies terminal rejection checks.
- `observeTimeoutMs` bounds verification separately from pre-dispatch `retry` and `retryDelay`. The default with conditions is 2,000 ms.
- Read `dispatchState`, `outcomeStatus`, `failureReason`, `suggestion`, `retryDecisionReason` and `retrySafe` in JSON. Reconcile an uncertain write by record key before acting again.

Supported condition kinds are `urlMatches`, `elementVisible`, `elementHidden`, `textAppears`,
`textChanges`, `networkResponse`, `stateSignatureChanges`, `selectedTab`, `fieldValue`,
`checkbox`, `switch`, `elementEnabled`, `targetCount`, `newTarget`, `urlChanged`, and
`fieldChanged`. Text and URL conditions support explicit match modes and scoped selectors or
landmarks.

For `networkResponse`, set the `method`, exact `urlPattern` and expected `status`. Pair it with a scoped `textChanges` condition so an unrelated update or an old confirmation cannot establish success.

New widget actions:

- `chooseOption`: custom combobox interaction
- `upload`: file upload with verification
- `review`: structured page state extraction
- `delta`: same page state as `review`; compare states with `bp snapshot --diff prev.json`

Likely next steps:

- `bp exec --record -f workflow.json`
- `bp trace summary -s dev --view console`
- `bp diagnose -s dev '<selector>'`

Hydration caveat:

- `waitFor: "networkIdle"` only means the page went transport-quiet.
- On hydrated apps, follow navigation with `bp snapshot -i`, `bp text`, `bp review`, or an explicit assertion before you trust the state.

## Record

Choose this when a human is demonstrating the workflow and you want automation later.

Primary commands:

- `bp record`
- `bp record summary`
- `bp record inspect`
- `bp record derive`
- `bp record export`

Canonical flow:

```bash
bp connect --name demo
bp record -s demo --profile automation -f ./artifacts/demo.recording.json
# perform the flow, then stop with Ctrl+C
bp record summary ./artifacts/demo.recording.json
bp record inspect ./artifacts/demo.recording.json
bp record derive ./artifacts/demo.recording.json -o ./artifacts/demo.workflow.json
jq . ./artifacts/demo.workflow.json
bp run ./artifacts/demo.workflow.json -s demo
```

Use profiles when they matter:

- `automation`
- `realtime`
- `voice`
- `auth`

Rules:

- Summary first, raw JSON later.
- `record` captures an existing named session; it does not create one.
- `record derive` writes browser-pilot workflow JSON for `bp run`. Use Flightplan for simple reusable workflows.
- Use `record` for human capture.
- Use `exec --record` when you already have steps and want screenshot proof of replay.

Likely next steps:

- `bp record inspect <artifact>`
- `bp trace summary <artifact> --view ws`
- `bp run workflow.json`

### PR walkthrough video

Enable remote debugging in desktop Chrome. Open the starting screen with demo
data and connect to that tab. Chrome 153 or newer is required.

```sh
bp connect --name demo --target-url localhost:3000
bp targets -s demo
bp record video -s demo -f walkthrough.mp4 --label "Save a filtered view"
```

Wait for the recording message. Drive the tab by hand or pass `-s demo` to
`bp exec` or `bp run` in another terminal. Press Ctrl+C to save. With a daemon session,
`flightplan run --session demo` saves the clip when Flightplan returns control.

| Option | Effect |
| --- | --- |
| `-s, --session <id>` | Required named session. The recorder stays on the selected tab across navigation. |
| `-f, --file <path>` | Required path to a new `.mp4` file. |
| `--label <text>` | Brief title on the starting screen. |
| `--timeout <ms>` | Stop automatically. The default is 90 seconds. |
| `--json` | Return `file`, `bytes`, `targetId`, and `codec` after saving. |

The recorder checks support on the tab by calling `Page.startScreenRecording`.
Chrome writes a silent AV1 MP4 at up to 1280×720 and 30 fps. Keep the tab open
until the file saves. Use demo data because the video contains actual tab pixels.
For GitHub playback, see the [PR walkthrough skill](https://github.com/svilupp/flightplan/tree/main/docs/skills/recording-pr-walkthroughs).

## Trace

Choose this when the question spans time, failures, causality, network, console, permissions, media, or voice.

Primary commands:

- `bp trace start`
- `bp trace status`
- `bp trace stop`
- `bp trace tail`
- `bp trace summary`
- `bp trace watch`
- `bp trace export`
- `bp trace merge`

Views:

- `http` (URL, status, duration, and failure; response bodies are not captured)
- `ws`
- `voice`
- `console`
- `permissions`
- `media`
- `ui`
- `session`

Capture modes:

- `bp trace start` is foreground and **blocks** until Ctrl+C or `--timeout`.
- `bp trace start --background` (`--detach`) returns immediately. It auto-stops after 10 minutes or 100 MB
  by default, whichever comes first. Inspect it with `trace status` and stop it early with
  `trace stop`.

Non-blocking workflow:

```bash
bp trace start -s realtime --background
# reproduce the issue with bp exec, another tool, or manual browser actions
bp trace stop -s realtime
bp trace summary -s realtime --view session
bp trace summary -s realtime --view http
bp trace summary -s realtime --view ws
bp trace summary -s realtime --view console
```

Foreground workflow (this shell waits for the capture):

```bash
bp trace start -s realtime --timeout 20000
```

Saved artifact workflow:

```bash
bp trace summary ./artifacts/demo.recording.json --view ws
bp trace export ./artifacts/demo.recording.json -o trace-bundle.json
```

Watch examples:

```bash
bp trace watch -s realtime --view ws --assert profile:reconnect --timeout 15000
bp trace watch -s realtime --view console --assert no-console-errors --timeout 5000
```

Compatibility:

- `bp listen ws ...` still works, but prefer `bp trace tail ws ...`.
- Start with `--view session` when you are not yet sure which narrower channel matters.

Likely next steps:

- `bp trace export -s realtime -o trace-bundle.json`
- `bp env network offline -s realtime --duration 5000`
- `bp exec -s realtime '[...]'`

## Audio

Choose this when you need active voice/media control.

Primary commands:

- `bp audio setup`
- `bp audio check`
- `bp audio play`
- `bp audio capture`
- `bp audio roundtrip`

Canonical flow:

```bash
bp connect --name voice-test
bp audio setup -s voice-test
bp exec -s voice-test '{"action":"goto","url":"https://my-voice-app.com"}'
bp audio check -s voice-test
bp audio roundtrip -s voice-test -i prompt.wav --transcribe -o response.wav
bp trace summary -s voice-test --view voice
```

Rules:

- Inject audio before the app initializes its audio pipeline.
- Use `audio` for active control.
- Use `trace summary --view voice` for explanation.

Likely next steps:

- `bp record -s voice-test --profile voice -f ./artifacts/voice.recording.json`
- `bp env permissions grant -s voice-test microphone`
- `bp trace summary -s voice-test --view voice`

## Env

Choose this when you need browser-state controls without custom eval or raw CDP calls.

Primary commands:

- `bp env permissions ...`
- `bp env network ...`
- `bp env visibility ...`
- `bp env geolocation ...`
- `bp env auth ...` — persisted Cloudflare-Access-style header/cookie auth,
  reapplied on every attach/reattach (persisted `env auth set-*` vs. ephemeral
  `setCookie`/`setHeaders` actions), **and** URL-scoped cookie snapshot save/inspect/restore
  (`env auth save`, `env auth inspect`, `connect --auth`). See
  [Cookie snapshot auth](./guides/auth-cookies.md) for the full lifecycle semantics of the
  latter.

Examples:

```bash
bp env permissions grant -s dev microphone
bp env network offline -s dev --duration 5000
bp env network throttle -s dev --latency 200 --down 128kbps --up 64kbps --duration 5000
bp env network online -s dev --recreate-tab
bp env visibility hidden -s dev
bp env geolocation set -s dev --lat 37.7749 --lon -122.4194

# `bp env network` flags:
# - --latency <ms>          added round-trip latency
# - --down <rate>           download cap, e.g. 128kbps, 1mbps, or raw bytes/sec
# - --up <rate>             upload cap, same rate syntax
# - --duration <ms>         auto-restore to online after N ms (works with
#                           `throttle` and `offline`)
# - --recreate-tab          `network online` only: swap in a fresh tab/target
#                           at the same URL instead of clearing conditions on
#                           the existing one; loses page state (scroll
#                           position, in-memory JS state, unsubmitted forms)

# Notes on `bp env network`:
# - Uses classic CDP `Network.emulateNetworkConditions`, applied per-target
#   (only the session's pinned tab is throttled, not the whole browser).
# - In daemon mode (default), throttle/online run on the same persistent CDP
#   session, so `online` reliably clears a prior `throttle`/`offline`.
# - In `--no-daemon` mode, classic emulation resets whenever the CDP session
#   detaches; persisted network settings are re-applied on every `bp env`/`bp
#   exec` command via `applySessionEnvironment()`.
# - Network conditions are keyed per CDP session: only the session that set
#   them can clear them, and they clear automatically when that session
#   detaches. A tab throttled by a browser-pilot version before this fix (or
#   by a session that leaked without ever detaching) stays throttled until
#   its own CDP session goes away. Recover with one of:
#     `bp daemon stop -s <session>` (or restart the daemon) — disposes all
#       daemon-held sessions;
#     `bp env network online --recreate-tab` — swaps in a fresh tab, no
#       stale session to worry about;
#     or close the affected tab manually.

# Cloudflare Access auth (persisted, reapplied on every attach)
bp env auth set-headers -s dev --from-env CF-Access-Client-Id=CF_ACCESS_CLIENT_ID --from-env CF-Access-Client-Secret=CF_ACCESS_CLIENT_SECRET
bp env auth set-cookie CF_Authorization -s dev --value-from-env CF_ACCESS_JWT --domain example.com
bp env auth clear -s dev

# Sugar: mint the CF_Authorization cookie automatically (cookie mode, default)
bp connect --new-tab --page-url https://app.example.com --cf-access
bp connect --new-tab --page-url https://app.example.com --cf-access --cf-access-mode headers

# URL-scoped cookie snapshot auth: save a login once, restore it in later sessions
bp env auth save shopify -s shopify-login
bp env auth save shopify -s shopify-login --include-url https://accounts.shopify.com --force
bp env auth inspect shopify
bp connect --name shopify-work --auth shopify
BROWSER_PILOT_AUTH=shopify bp connect --name shopify-ci  # env fallback; --auth wins if both set
```

See [Cookie snapshot auth](./guides/auth-cookies.md) for the full command reference (`env auth
save|inspect`, `connect --auth`, resolution rules, scope rules, file privacy, and CI usage).

Likely next steps:

- `bp trace watch -s dev --view ws --assert profile:reconnect`
- `bp exec -s dev '[{"action":"assertPermission","name":"geolocation","state":"granted"}]'`

## Session lifecycle

Connecting to a target behind Cloudflare Access? See `--cf-access` in the [Env](#env)
section above.

Core session commands:

- `bp connect`
- `bp list`
- `bp close`
- `bp clean`
- `bp daemon`

Examples:

```bash
bp connect --name dev
bp list --json
bp close -s dev
bp clean --max-size 500MB
bp daemon status
bp daemon list --json
bp daemon stop --daemon-id <id>
```

`bp list` removes the local records and logs of sessions unused for more than two days, unless their browser or daemon is still running. Hosted browsers and remote launch URLs are not checked.

`daemon status` and `daemon stop` verify the daemon's identity on its control socket.
A successful identity ping with a live browser connection establishes health
even when the heartbeat is stale. Stop asks the daemon to shut down while idle.
An active or unresponsive daemon stays running, including with `daemon stop --force`.
Older CLIs can still send signals to a daemon. Use the 0.11 CLI for session management.

Current daemons reserve admission throughout close and cleanup. `bp close` refuses
with `session_busy` while a borrower holds the lease, including with `--force`.
`bp clean` reports those sessions as retained. If a daemon is unresponsive or its
detach times out, `--force` can remove the local record while preserving the daemon
and provider allocation. For an older daemon that reports a busy lease, `--force`
also removes only the local record.

### Recover quarantined browser work

For a plain `session_busy`, wait for the current owner to release the lease.
Leave its journal in place. An `unfinished prior owner` error names the journal
under `~/.browser-pilot/owner-journals/` or the legacy session or temporary directory.
Browser-specific endpoints share a journal across aliases. Endpoints that open
a fresh browser on each connection use a journal per named session. `bp clean`
keeps both kinds, because a write may still need reconciling.

Before clearing an unfinished journal, verify that its owning daemon has stopped
and reconcile any write whose outcome is uncertain. Clear any legacy marker named
by the error only after those checks.

### Live preview

Use `bp live` only when the user asks to watch and the existing session's provider
supports the requested access. Without `-s`, the command selects the most recently
active session. Plain output is a single URL.
`--json` includes `url`, `sessionId`, `provider`, `access`, `mode` and, when
supported, `targetId` and `expiresInSeconds`.

For example, `bp live -s shop` returns a read-only link to the pinned tab of an
existing Cloudflare Chromium session.

| Provider | Scope | Access | `--expires-in` in seconds |
| --- | --- | --- | --- |
| [Cloudflare Chromium](https://developers.cloudflare.com/browser-run/features/live-view/) | `tab` (default), `full`, `devtools` | Read-only unless `--interactive` | 60–3600, default 300 |
| [Browserbase](https://docs.browserbase.com/reference/api/session-live-urls) | `tab` (default), `devtools` | Interactive only | 60–21600, default 300 |
| [Browser Use](https://docs.browser-use.com/cloud/api-v2/browsers/get-browser-session) | Entire session | Interactive only | Provider-managed |

Pass `--interactive` only if the user also asks to control the browser.

For Cloudflare, `--json` reports a shorter expiry if the service confirms one.
Otherwise it reports the requested duration.

For Cloudflare and Browserbase, use `bp targets -s shop` to find a different tab,
then `bp live -s shop --target-id <id>` to preview it without changing the session's
pinned tab. If a Cloudflare background tab streams blank frames, try previewing
the initial tab.

Browser Use accepts no target, mode or expiry override. Local Chrome,
generic endpoints and connection-bound Kitesurf sessions have no supported
viewer in this command. Use `bp screenshot` for a still image.

The command contacts the provider API directly. Supply the same Cloudflare
credential pair, `BROWSERBASE_API_KEY` or `BROWSER_USE_API_KEY` to the invoking
process. For a separate dotenv file, put `--env-file <path>` before the command.

**Treat the URL as a credential.** Even read-only access exposes the page.
Pause automation before handing over control. Generating a link does not pause
automation or extend the browser lifetime. Cloudflare's expiry is the deadline
to connect. An established viewer can remain connected until the session ends.

## Routing summary

- Need targets or refs: `snapshot`
- Need compact overview: `page`
- Need to act now: `exec`
- Need to replay saved steps: `run`
- Need to capture a human demo: `record`
- Need to explain behavior over time: `trace`
- Need voice/media control: `audio`
- Need browser-state manipulation: `env`
- Need page-provided tools: `webmcp`
- Need structured business state: `review`

### Authenticated and connection-bound CDP endpoints

`bp connect --browser-url <endpoint> --ws-bearer-env <ENV_NAME>` sends
`Authorization: Bearer <resolved value>` during the WebSocket handshake. This
uses Bun native WebSocket or the optional Node `ws` peer. The daemon receives
the token through its inherited environment;
session files retain the variable name rather than the token value.

Add `--connection-bound` for launch endpoints that allocate a new browser per
WebSocket connection (such as Kitesurf). It requires a generic endpoint in daemon
mode and refuses to recreate a lost daemon automatically. Use the same named
session for all subsequent commands. This flag cannot prevent a remote engine
from expiring or crashing its page isolate.

For first-party Cloudflare sessions, each attached command holds a browser-wide
daemon lease until its local client disconnects. Another concurrent command
fails with `session_busy` before browser dispatch. Detaching a command preserves
the daemon's provider connection. A long-running command also holds this lease;
finish or detach it before starting another browser command on that session.
