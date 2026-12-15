---
name: automate-browser-actions-and-testing
description: Browser automation skill using browser-pilot CLI. Use this to control or inspect a browser, invoke page-provided WebMCP tools, capture workflows, trace realtime issues, or exercise voice and environment conditions.
metadata:
  compatibility: Requires browser-pilot CLI (bp). For local Chrome on Chrome 144+, enable remote debugging in chrome://inspect/#remote-debugging before running bp connect.
---

# Browser Automation with browser-pilot

Route the task before choosing commands.

Use [Flightplan](https://github.com/svilupp/flightplan) for simple, reusable, low-cost automation
on top of browser-pilot for TOML workflows with effects, assertions and proof artifacts. Use this skill when you need direct browser control,
inspection, recording, tracing, voice testing, or browser-state controls.

For local Chrome on Chrome 144+, try plain `bp connect` first after enabling remote debugging in `chrome://inspect/#remote-debugging`. Only narrow with `--channel` or `--user-data-dir` if auto-discovery is ambiguous.

## Shared controller ownership

Named daemon sessions admit one controller across all aliases. On `session_busy`, wait for the current controller to hand back; do not reconnect, open a fallback tab or force-stop the owner. After Flightplan returns control, take a fresh snapshot before using element refs.

An uncertain action requires reconciliation before another controller can act. Strict owner profiles require the typed host API and refuse raw CLI/CDP actions. See [shared owner](../guides/shared-owner.md) when embedding or configuring a guarded host.

## Routing tree

1. Inspect the page: `bp snapshot`, `bp page`, `bp forms`, `bp text`, `bp diagnose`
2. Act in the browser: `bp exec`, `bp run`
3. Verify outcomes: `bp review`, outcome conditions in `bp exec`
4. Capture a human demo: `bp record`
5. Analyze time-based behavior: `bp trace`
6. Exercise voice/media or browser conditions: `bp audio`, `bp env`
7. Use page-provided tools: `bp webmcp status|list|call`
8. Watch a cloud session with [`bp live -s <name>`](../cli.md#live-preview). Check `bp list` for the supported command. Treat the URL as a credential and request `--interactive` only when the viewer may control the browser.

## If the task is...

- Find what to click or fill: `bp snapshot -i`
- Read the page copy: `bp text`
- Get a compact overview: `bp page`
- Review structured business state: `bp review`
- Debug a missing selector: `bp diagnose`
- Use raw JavaScript as a last resort: `bp eval`

## Default automation workflow

```bash
bp connect --name dev
bp exec -s dev '{"action":"goto","url":"https://example.com"}'
bp snapshot -i -s dev
bp exec -s dev '[
  {"action":"fill","selector":"ref:e5","value":"user@example.com"},
  {"action":"click","selector":"ref:e7"}
]'
```

If multiple Chrome profiles are eligible, use `bp connect --channel beta` or `bp connect --user-data-dir <path>`.

`bp connect` keeps one browser-scoped daemon connection alive across commands,
which avoids repeated Chrome remote-debugging permission prompts. Do not add
`--no-daemon` as a workaround for attachment failures. Use direct mode only
when requested or in CI with `BROWSER_PILOT_NO_DAEMON=1`.

Closing the final local logical session leaves its browser daemon reusable.
Inspect it with `bp daemon list` and stop it with
`bp daemon stop --daemon-id <id>`. The stop command refuses an unverified live
PID; use `--force` only after checking that PID yourself.

## Outcome-aware workflow

When you need to verify that an action actually worked (not just clicked):

```bash
bp exec -s dev '[
  {"action":"click","selector":"#save-btn",
   "expectAny":[
     {"kind":"textAppears","text":"Changes saved"},
     {"kind":"elementVisible","selector":"#success-toast"}
   ],
   "failIf":[{"kind":"textAppears","text":"Error"}],
   "dangerous":true}
]'
```

The result includes `outcomeStatus` (success/failed/ambiguous/unsafe_to_retry), `matchedConditions`, and `retrySafe`.

## Review page state

When you need structured business state (not raw snapshot):

```bash
bp review -s dev --json
```

Returns headings, forms, alerts, tables, key-value pairs, and status labels. Useful after form submissions, checkout flows, or any page with business data.

Rules:

- Prefer refs from `bp snapshot -i`
- `bp page` caches the refs it shows, but it is a compact overview, not a full target inventory
- On noisy pages, scope reading with `bp text --selector main` or another container
- Prefer `bp review` for confirmations, detail pages, tables, alerts, and key-values, not dense catalog grids
- Prefer `bp text` for readable copy and `bp review` for structured verification
- Prefer high-level actions over `bp eval`
- After navigation or major DOM changes, take a fresh snapshot
- If a selector fails, use `bp diagnose` before dropping to raw JS
- `waitFor: "networkIdle"` only means transport quiet; on hydrated apps follow it with `bp snapshot -i`, `bp text`, `bp review`, or an explicit assertion

For longer JavaScript probes, use `bp eval -f /tmp/bp-probe.js`. Add `--script` for an async
multi-statement body containing top-level `await` or `return`.

When several tabs match the same URL, select by target ID:

```bash
bp targets -s dev --json
bp use-target <target-id> -s dev
```

`current: true` marks the session tab. `attached: true` only means a CDP client is attached.

## When to use record

Use `record` when the workflow is being demonstrated manually.

```bash
bp connect --name demo
bp record -s demo --profile automation -f ./artifacts/demo.recording.json
# perform the flow manually, then stop with Ctrl+C
bp record summary ./artifacts/demo.recording.json
bp record inspect ./artifacts/demo.recording.json
bp record derive ./artifacts/demo.recording.json -o ./artifacts/demo.workflow.json
jq . ./artifacts/demo.workflow.json
bp run ./artifacts/demo.workflow.json -s demo
```

Do not start by reading the raw artifact.
`record` captures the existing named session. It does not create a named session, and `record derive`
produces browser-pilot workflow JSON for `bp run`. Use Flightplan for simple reusable workflows.

## When to use WebMCP

Use WebMCP when the active page exposes structured tools:

```bash
bp webmcp status -s dev
bp webmcp list -s dev --json
bp webmcp call lookupStatus --input '{}' -s dev --json
```

Re-list after navigation. Pass `--origin` when the same tool name appears from
several origins. Tools not marked `readOnlyHint: true` require
`--confirm-mutation`. Local Chrome testing requires version 149 or newer and
`chrome://flags/#enable-webmcp-testing`; the page must use a secure,
origin-isolated context. Top-level and same-origin documents are allowed by
default; cross-origin iframes require `allow="tools"`.

## When to use trace

Use `trace` when the question spans time, websocket traffic, console failures, permission state, media, or voice.

```bash
bp trace start -s dev --background --timeout 20000
# reproduce the issue, then stop early
bp trace stop -s dev
bp trace summary -s dev --view session
bp trace summary -s dev --view http
bp trace summary -s dev --view ws
bp trace watch -s dev --view console --assert no-console-errors --timeout 5000
```

`bp listen ...` is compatibility only. Prefer `bp trace tail ...`.

`bp trace start` blocks unless `--background` is supplied. Background captures return
immediately and auto-stop after 10 minutes or 100 MB by default. Use `bp trace status` and
`bp trace stop` to manage them.

Use `--view http` for request URLs, status, failures, and duration. Response bodies are not captured.

## When to use emit

Use `bp emit ws` when the message you need cannot be produced through the UI - it sends a
frame on a WebSocket the page already owns, so it carries the app's real headers, cookies,
and session token.

Always confirm the message type with a real frame before injecting - the same-looking type
can be a server-to-client echo that is silently ignored. Proven live on a voice/chat commerce
app:

```bash
bp emit ws --list -s mysession
# OPEN       wss://worker-uat....workers.dev/session/...  [main]

# bp trace/bp listen showed the UI sends client.response.text; "user.transcript"
# looks similar but is a server-to-client echo and is ignored if injected.
bp emit ws '{"type":"client.response.text","content":"show me black shirts"}' \
  --match 'wss://worker-uat*' \
  --await-match '*search_results_surfaced*' --await-timeout 30000 -s mysession
# delivered: <socketUrl>; correlated reply with search results, UI rendered 12 products
```

Avoid `--await-match '*'` on chatty sockets - heartbeat frames match it too. Prefer `--await type=...` on a specific field or a narrow glob.

## Voice and environment workflows

Voice control:

```bash
bp audio setup -s vt
bp exec -s vt '{"action":"goto","url":"https://my-voice-app.com"}'
bp audio check -s vt
bp audio roundtrip -s vt -i prompt.wav --transcribe
bp trace summary -s vt --view voice
```

Browser-state controls:

```bash
bp env permissions grant -s vt microphone
bp env network offline -s vt --duration 5000
bp env visibility hidden -s vt
```

Cloudflare-Access-protected targets: authenticate before automating

```bash
bp connect --new-tab --page-url https://app.example.com --cf-access
# or, for persisted headers that survive reattach:
bp env auth set-headers -s vt --from-env CF-Access-Client-Id=CF_ACCESS_CLIENT_ID --from-env CF-Access-Client-Secret=CF_ACCESS_CLIENT_SECRET
```

Sites behind an ordinary login: prefer a saved cookie snapshot over re-logging-in. If one
already exists for the target (check with `bp env auth inspect <name>`), restore it instead
of driving the login form again:

```bash
bp env auth inspect shopify           # check whether a snapshot already exists, offline
bp connect --name work --auth shopify # restore it into a fresh tab, then automate
```

Only fall back to demoing/scripting the login flow itself when no snapshot exists yet, then
save one for next time (`bp env auth save <name> -s <session>`; see
[Cookie snapshot auth](../guides/auth-cookies.md)).

## Trace-backed assertions in exec/run

Useful steps for realtime and voice apps:

- `waitForWsMessage`
- `assertNoConsoleErrors`
- `assertTextChanged`
- `assertPermission`
- `assertMediaTrackLive`

Example:

```bash
bp exec -s vt '[
  {"action":"waitForWsMessage","match":"*realtime*","where":{"type":"session.ready"}},
  {"action":"assertTextChanged","selector":"#status","from":"Connecting","to":"Live"},
  {"action":"assertNoConsoleErrors","windowMs":500}
]'
```

### Outcome conditions in exec/run

Any action step can include outcome conditions:

- `expectAny`: success if any condition matches
- `expectAll`: success only if all conditions match
- `failIf`: failure if any condition matches (checked first)
- `dangerous`: never auto-retry on ambiguous outcome

Condition kinds: `urlMatches`, `elementVisible`, `elementHidden`, `textAppears`, `textChanges`,
`networkResponse`, `stateSignatureChanges`, `selectedTab`, `fieldValue`, `checkbox`, `switch`,
`elementEnabled`, `targetCount`, `newTarget`, `urlChanged`, and `fieldChanged`. Text and URL
conditions accept explicit match modes; text conditions can also be scoped by selector or landmark.

For semantic readiness, use a `waitForReady` action with `any`/`all`, `loadingHidden`, `predicate`,
or stability options instead of assuming `networkIdle` means that a hydrated page is ready.

Retries stop at the dispatch boundary: a pre-dispatch failure may retry the action, while a
dispatched or uncertain effect is observed and its conditions are re-evaluated instead of blindly
repeating input. Set `effect` to `observe`, `idempotent`, or `at_most_once` when the retry policy
needs to be explicit.

## Quick command map

- Discover elements: `bp snapshot -i`
- Compact overview: `bp page`
- Execute inline steps: `bp exec`
- Execute saved file: `bp run`
- Record demo: `bp record`
- Summarize artifact or live trace: `bp trace summary`
- Inject a protocol frame: `bp emit ws`
- Review structured state: `bp review`
- Active voice control: `bp audio`
- Browser conditions: `bp env`
- Page-provided tools: `bp webmcp`

## Hosted providers and borrowed workflows

Use `bp connect --provider cloudflare:chromium --name <name>` with environment
credential references; `cloudflare:kitesurf` is an explicit connection-bound
engine. Provider authentication differs from page Cloudflare Access auth.
Node header handshakes use the optional `ws` peer; Bun native transport has an
unresolved compressed-socket diagnostic failure. See the repository's
`docs/cloudflare-validation.md` before claiming engine support.

Reusable workflows belong in Flightplan. `[config.connect] mode = "hosted"`
acquires an owned Cloudflare browser; `mode = "session"` needs a host acquirer,
`session_ref` and explicit target policy. Borrowed teardown preserves the owner;
provider release can report `cleanup_pending` and requires exact-allocation
reconciliation. Never replay an ambiguous mutation or allocate a replacement
as a cleanup retry.

`Page.close()` disposes the wrapper. Close an owned fixture target explicitly
with `Browser.closePage(cachedPageName)` and verify target removal using
`Browser.listTargets()`. This method takes a cached page name, not a target ID. Daemon stop requires
`-s <session>` or `--daemon-id <id>`; a positional owner name is rejected.
The Flightplan SauceDemo example is a public demo checkout, not an Adyen/card or
live Cloudflare conformance fixture. Read its examples README for the tested isolated-profile setup and
verify the order-complete state rather than accepting click receipts.
