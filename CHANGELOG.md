# Changelog

## [0.11.1] - 2026-12-28

### Fixed

- `--debug` output masks header values other than common public ones, cookies, request bodies, HTTP auth and secrets in URLs.
- The dialog auto-dismiss timer no longer dismisses a later dialog.
- `bp diagnose` suggests the test attribute the element has, such as `data-test`.
- `bp list` keeps old sessions whose browser or daemon is still running.
- `bp actions` lists every action.
- `--debug` output shows only the length of typed text and of text passed to `Runtime.callFunctionOn`. Script source and page content stay visible.
- `bp diagnose` suggests a ref instead of `[data-backend-node-id=...]`, which matches nothing.
- A removed field or text no longer counts as a change. Such steps now report `ambiguous` instead of success.
- Outcome conditions try every selector in an array.
- A confirmed success stays a success when the deadline cuts off the last page check. The observation is marked incomplete.
- An action that times out reports why its element was refused, such as a disabled button.
- `chooseOption` picks only visible options in the named listbox and prefers exact matches.
- Selecting an option no longer runs inline `onchange` and `oninput` handlers twice in the last fallback.
- CDP connections no longer break under `bun test` when a test awaits `expect(...).rejects`. An unreadable CDP message now fails the connection.
- A daemon that fails to start reports the reason instead of a timeout.
- Stopping a recording or trace keeps the last events.
- Finding a local browser no longer waits forever when it accepts a request and does not answer.
- `connect({ userDataDir })` gives that browser the full connect timeout to answer.
- Audio capture records AudioContexts wired between audio setup and the start of a capture, and files played with `new Audio(url).play()`, mixes simultaneous sounds that share a sample rate, and reports media Chrome will not let it record.
- Mocked responses and rewritten POST bodies accept any text and are sent as UTF-8.

## [0.11.0] - 2026-12-25

### Added

- `BROWSER_PILOT_DAEMON_TIMEOUT_MS` configures daemon connection, health-check and lease waits. `bp --help` lists the environment variables.
- `role:button:=Save` requires the full accessible name.

### Changed

- `bp connect` and `bp list` no longer suggest a live viewer or return `liveViewCommand` in JSON.

### Fixed

- A timed-out command no longer leaves its session stuck on `session_busy`.
- Snapshots keep up to 65,536 interactive refs and survive unrelated iframe navigation. Non-positional named selectors prefer full matches, with matching controls taking priority for text actions. An action on a ref stops if the element's role or name changes before input.
- Ending a borrow stops standalone observation waits. Interrupted actions drain during a cleanup grace period. Daemon startup and cleanup protect active leases. Failed read-only requests leave the lease usable, while unfinished work stays quarantined across browser aliases and restarts.
- Batch receipts, background traces and artifact writes stay tied to their own operation.
- `bp live --json` reports the shorter admission window when Cloudflare confirms one.

## [0.10.0] - 2026-12-15

### Added

- [`bp live`](docs/cli.md#live-preview) gets private preview links on demand for Cloudflare Chromium, Browserbase and Browser Use. Cloudflare defaults to read-only.

### Breaking

- Browser Pilot checks the target before clicking or submitting a form. Actions
  marked `dangerous` now require a success condition. If the result is unclear,
  the workflow stops to avoid repeating the action.

## [0.9.0] - 2026-11-26

### Added

- `bp record video` saves a silent AV1 MP4 from a named tab on Chrome 153 or newer.
  Add a brief title with `--label`. Record while driving the tab by hand, with
  browser-pilot, or with Flightplan. See the [walkthrough guide](docs/cli.md#pr-walkthrough-video).

## [0.8.0] - 2026-10-18

### Added

- Borrow existing named daemon sessions through `borrowNamedSession` and return an exact page with an idempotent handback receipt.
- Install trusted owner policies with `startOwnerActionDaemon` and use `borrowOwnerActions` for typed observations, structured extraction and prepared native actions.
- Fence every browser command through the daemon with an owner epoch, socket-bound grant and request sequence. Preserve unfinished work for explicit reconciliation.
- Keep background trace passive while another controller acts, with exact-session telemetry and controller-owned instrumentation cleanup.

### Changed

- Daemon wire protocol 2 requires fenced clients across all providers. Upgrade CLI and daemon together outside an active workflow; older peers fail explicitly.
- Strict owner profiles refuse raw CDP, raw Page borrowing and passive telemetry. Native actions report their prechecked guarantee; renderer-atomic execution remains unsupported.

## [0.7.0] - 2026-10-04

### Added

- Named observation connection discovery and optional recorder page-side heartbeat
  leases for clients that must remove instrumentation after a supervisor crash.
- Read-only named-session observation handles borrow an exact local target without
  switching tabs, changing the viewport, rewriting owner files or closing the owner.
- Metadata recording policies exclude field values, URL credentials/queries,
  console and WebSocket payloads; screenshot capture can be disabled explicitly.
- Recording time/byte bounds retain explicit complete/partial status and stop reasons.
- Canonical recording manifests retain comment markers, timing, privacy and coverage
  metadata; readiness reports distinguish candidate workflows from safe replay.

- Cloudflare Browser Run support for creating, resuming and releasing Chromium
  sessions, plus experimental Kitesurf connections.
- Authenticated WebSocket connections across Node.js, Bun and Cloudflare Workers,
  including Workers browser bindings.
- Background recording with status, stop and marker commands, configurable
  screenshots and capture limits, and support for appending recording segments.
- Portable recording bundles and self-contained JSON exports with screenshots,
  plus readiness reports highlighting missing inputs and unresolved steps.

### Fixed

- Select existing tabs by exact target identity, including duplicate-URL tabs and
  daemon-owned sessions; failed selection never silently retargets another tab.
- Remove only owned recorder listeners, frame hooks and trace sinks on stop/restart
  or heartbeat expiration; preserve independently owned tracing.
- Drain in-flight HTTP events within a bounded stop window, retaining unfinished
  requests as partial evidence and collecting frames without duplicate handlers.
- More reliable cross-origin frames and session recovery; Enter now submits forms
  and inserts textarea newlines correctly.

## [0.6.0] - 2026-09-16

### Fixed

- **`bp env network throttle`/`offline`/`online` leaked network conditions across
  sessions.** Network emulation is now applied with the stable, per-session CDP
  `Network.emulateNetworkConditions` only; the experimental
  `Network.emulateNetworkConditionsByRule`/`overrideNetworkState` pair has been removed
  — their rules are keyed to the CDP session that set them and were never cleared
  because daemon mode created a throwaway session per command and never detached it,
  so a later `online` (on a different session) could not undo a prior `throttle`.
  `bp env` commands now reuse the daemon-pinned CDP session so `online` reliably
  clears state set by `throttle`/`offline` on the same session; persisted network
  settings (including throughput) are re-applied on every attach; and re-pinning a
  session to a new CDP session id now best-effort detaches the stale one (unless
  another logical session still references it), so it stops holding leaked state.

### Added

- `bp env network online --recreate-tab` swaps a session onto a brand-new tab at the
  same URL instead of clearing conditions on the existing one — useful when a tab was
  throttled by a browser-pilot version before this fix, or otherwise never cleaned up.
  Loses page state (scroll position, in-memory JS state, unsubmitted forms). Tabs
  stuck from older versions can also be cleared with `bp daemon stop` (disposes all
  daemon-held CDP sessions) or by closing the tab.
- `--duration <ms>` on `bp env network throttle`/`offline` (auto-restore to online
  after N ms) is now documented in `bp env --help`. `bp env network` now rejects
  `--recreate-tab` on any action other than `online`, and rejects `--duration` on
  `online` (there is nothing to auto-restore from).

- **Cookie snapshot auth**: log in once by hand, then reuse that session instead of
  re-authenticating. `bp env auth save <name> -s <session>` captures the cookies from a
  logged-in tab into a private, offline-inspectable file (`bp env auth inspect <name>`);
  `bp connect --auth <name>` (or `BROWSER_PILOT_AUTH=<name>` for CI) restores them into a
  fresh session before any navigation. See [`docs/guides/auth-cookies.md`](./docs/guides/auth-cookies.md).
- New portable exports for embedding hosts (root and `browser-pilot/core`):
  `captureCookieState`, `restoreCookieState`, `parseCookieState`, `serializeCookieState`,
  `CookieStateError`; file I/O helpers (`loadCookieStateFile`, `saveCookieStateFile`,
  `resolveCookieStateRef`) ship from `browser-pilot/adapters/node`.
- Snapshot files are private by construction: written with restrictive permissions, never
  contain values in CLI output/logs/session records, and `--debug`/`--trace` now redact
  cookie values from CDP traffic.

## [0.5.0] - 2026-09-09

### Added

- New portable entry points: `browser-pilot/core` (host-agnostic `connectCore`/`createProvider`
  with `Clock`, `ExecutionContext`, `SecretsPort`, `SessionOwner`, and `ArtifactSink` ports and a
  `CapabilityError` for unsupported capabilities), `browser-pilot/adapters/node`,
  `browser-pilot/adapters/memory`, shell-agnostic `bp` command core at `browser-pilot/shell`
  (`runBp`, `BrowserPilotShellPorts`, capability/limits contracts, `SessionOwner`/`ArtifactSink`/`Clock`),
  and thin `browser-pilot/just-bash` adapter (`registerBrowserPilotCommands`, `addBrowserPilotCommands`)
  binding to just-bash `Command` (optional peer dependency).
- `ConnectOptions.providerSession` lets trusted in-process callers inject a pre-created
  `ProviderSession`, skipping provider/session creation; `connect()` takes ownership and attempts
  release if setup fails.
- Node CLI now loads `.env` files by default (`--env-file <path>` to override, `BROWSER_PILOT_NO_DOTENV=1`
  to disable), with a new `.env.example`.
- Root export now provides `setEnvOverrides`, `clearEnvOverrides`, and `withEnv` (from `src/runtime/env.ts`) so hosts without `process.env` (e.g. Cloudflare Workers) can inject credentials; `browser-pilot/core` itself never reads env and instead takes a `SecretsPort`.
- Browserbase provider: `projectId` is now optional and auto-resolves via `GET /v1/projects` when
  exactly one project exists; falls back to `BROWSERBASE_API_KEY`/`BROWSERBASE_PROJECT_ID` env vars
  when not passed explicitly.
- New docs: architecture overview (`docs/architecture.md`) and a just-bash integration guide
  (`docs/guides/just-bash.md`).
- Portability fitness tests (`tests/fitness/core-portability.test.ts`,
  `tests/fitness/packed-exports.test.ts`) guard the new entry points against Node-only imports and
  export drift.

### Changed

- Hardened the Browserbase provider: bounded per-request timeouts (`requestTimeoutMs`, default
  30s) and a bounded release/poll budget (`releaseTimeoutMs`, default 10s) with a pollable,
  injectable `Clock`; `close()` is idempotent and returns a `ProviderReleaseResult`
  (`released` / `already_released` / `cleanup_pending`) instead of `void`; session release now
  issues `POST` to `REQUEST_RELEASE` and polls for terminal status; viewport dimensions are nested
  correctly under `browserSettings.viewport` instead of top-level `width`/`height`; provider errors
  redact raw response bodies. CLI and in-process owned sessions enable keep-alive;
  CLI commands reuse the saved endpoint; `bp close` and `bp clean` retain pending cleanup for retry.
  Browserless launch URLs are rejected by reconnecting CLI and in-process owners.
- `Browser.close()` now returns `Promise<ProviderReleaseResult | undefined>` instead of
  `Promise<void>`, surfacing provider release status to callers.
- `resumeSession` is wired through `connect()`: when a `sessionId` is supplied and the resolved
  provider supports `resumeSession`, the existing session is resumed instead of a new one created.
- `ArtifactSink` (`src/artifacts`) implements the Appendix A artifact contract, including a
  Node filesystem-backed implementation and an in-memory implementation for portable/testing use.

### Fixed

- `connect()` throws `CapabilityError` instead of silently creating a new session when
  `session.sessionId` is passed but the provider does not support resumption.
- Cloud sessions are no longer leaked when connection setup fails partway (browser-use
  create validation, aborted opens, Browserbase CLI recovery).
- `bp close` / `bp clean` accept `--force` to drop a stuck local session record when the
  provider session cannot be released (e.g. missing `BROWSERBASE_API_KEY`).
- `--env-file` no longer consumes arguments after the subcommand, and an explicitly given
  but missing env file now warns instead of being silently ignored.
- CLI works on Node 18 (no longer requires `AbortSignal.any`).

### Breaking

- `Browser.close()` and `ProviderSession.close()` return `ProviderReleaseResult` (or `undefined`/`void`) instead of `void`; custom `ProviderSession` implementations should return a result.
- Missing hosted-provider credentials now throw `CapabilityError` (still an `Error`) with new wording, e.g. "BrowserBase provider requires apiKey: pass `apiKey` or provide BROWSERBASE_API_KEY through secrets".
- `createProvider` no longer requires `projectId` for Browserbase.

## [0.4.2] - 2026-08-31

### Updated
- Check commands now use `scripts/run-quiet`: successful legs retain a temporary log and print only
  a bounded status block, while failures print their captured diagnostics.

### Fixed

- `bp --version` now prints the package version when the built CLI is executed with Node as well as
  Bun.

## [0.4.1] - 2026-08-29

### Added

- Run traces in the background with `bp trace start --background`, then inspect or stop them with
  `bp trace status` and `bp trace stop`. Background traces stop after 10 minutes or 100 MB by
  default.
- Inspect request URLs, status, failures, and duration with `bp trace summary --view http`.
- Run async multi-statement JavaScript files with `bp eval -f <file> --script`.

### Fixed

- `bp use-target` now keeps daemon commands on the selected tab. `bp targets` marks that tab as
  current.
- WebMCP discovery no longer treats unsupported Permissions Policy introspection as an explicit
  policy block.

## [0.4.0] - 2026-08-28

### Added

- Added `bp webmcp status|list|call` with origin filtering, mutation acknowledgement,
  timeout cancellation, and native Chrome 150+ integration coverage.
- Added browser-scoped daemon listing and ID-based stop for daemons that outlive their final
  logical session.

### Fixed

- Packaged the daemon entry and made local CLI connections daemon-first so Chrome remote-debugging
  permission is requested once per browser connection.
- Serialized daemon recovery, protected registry/session writes with owner-checked locks, and
  prevented stale shutdown or cleanup from deleting replacement or shared daemon state.
- Made target attachment browser-scoped and required control-socket identity proof before lifecycle
  commands signal a registered daemon PID.
- Kept direct sessions recoverable after browser outages and made CI select direct mode explicitly.

## [0.3.1] - 2026-08-23

### Fixed

- Forward page navigation timeouts to CDP commands so slow navigations honor caller-configured limits.

## [0.3.0] - 2026-08-21

### Added

- Cloudflare Access support: `bp connect --cf-access` authenticates protected sites at connect time (service token → `CF_Authorization` cookie), `bp env auth set-headers|set-cookie|clear` for persistent session auth
- New library APIs: `page.setExtraHTTPHeaders()` and `mintCfAccessJwt()`
- New `setCookie`/`setHeaders` actions for `bp exec`

## [0.2.1] - 2026-08-18

- `Page.fill()`'s `verify` option now accepts `"normalized"` in addition to `true`/`"exact"`/`false`.
  Normalized verification tolerates auto-formatting inputs (phone/card masks, NBSP-inserting
  formatters) by comparing values with unicode whitespace collapsed, and, failing that, whitespace
  stripped entirely; it stays case-sensitive and does not strip punctuation. The char-by-char
  typing fallback now only runs when the normalized comparison also fails, avoiding a re-type that
  could double-mangle masked inputs.
- Batch/`bp run` `fill` steps can now pass `verify` (`true`/`false`/`"exact"`/`"normalized"`)
  through to `Page.fill()`; previously only `blur` and `timeout`/`optional` were forwarded.

### Fixed

- Fixed element actionability errors inside cross-origin iframes reporting "not found" when the
  element existed but was hidden: the error now names the specific failing visibility check
  (display/visibility/opacity/zero-size), and `fill`/`type`/`focus` now tolerate `opacity: 0`
  secured/tokenized card fields (a real bounding box is still required).
- Fixed `switch_frame` failing for a same-origin iframe nested inside a cross-origin frame
  (Stripe/Adyen-style payment fields), and for a same-origin wrapper frame above a cross-origin
  frame.
- Fixed OOPIF frames not being detected when connecting through the daemon to a page that already
  had iframe targets attached before the connection armed cross-origin auto-attach.

## [0.2.0] - 2026-08-11

- Added `bp emit ws`: send text or binary frames on a WebSocket the page already owns (real
  headers, cookies, and session token). Discovers sockets across the main frame, same-origin
  iframes, OOPIFs, and dedicated workers via `--list`, selects by URL glob with `--match`, and
  refuses to guess when several sockets match.
- Delivery is confirmed on the wire, and `--await`/`--await-match` replies are correlated to the
  target socket, so a matched reply is genuinely a response to your frame. The CLI exits as soon
  as the reply arrives and exits non-zero when an awaited reply never does.
- Added an `emit` batch action for `bp exec`/`bp run` (retries are rejected: sends are
  at-most-once).
- Glob matching (`--await-match` and other `--match` filters) now matches multi-line payloads
  such as pretty-printed JSON.

## [0.1.0] - 2026-07-12

- Added cross-origin iframe, worker/service-worker, multi-tab, and popup support.
- Improved reliability with per-page session isolation, background-safe tabs, smarter waits,
  selector diagnostics, and safer retries.
- Added structured page review and delta reads, assertions, workflow summaries, recording v2,
  tracing, audio tools, and browser-state controls.
- Expanded the CLI and API for Node.js, Bun, and Cloudflare Workers, including daemon transport
  and page/target inspection.

Breaking change: custom `CDPClient` implementations must support the new session-routing API;
users of the bundled client are unaffected.

## [0.0.18] - 2026-03-22

- Add Browser Use cloud provider with built-in CAPTCHA solving, anti-detect fingerprinting, and residential proxies in 195+ countries. Recommended cloud provider when local Chrome CDP is unavailable.

## [0.0.17] - 2026-03-19

- Tightened the CLI discovery contract and docs: registry-driven root help, `bp --version`, clearer command routing, and a more explicit connect -> goto -> inspect workflow across README, CLI docs, `llms.txt`, and browser automation skills.
- Fixed real-world CLI UX gaps found in live Chrome usage: `connect --new-tab --page-url` now reports the opened URL more reliably, `bp page` now caches the refs it shows for later `bp exec` use, and compact page output preserves unchecked checkbox/radio state correctly.

## [0.0.16] - 2026-03-14

- Added Chrome 147 `DevToolsActivePort` auto-discovery for plain `bp connect`, pinned CI/harness coverage to Chrome 147, and updated docs/skills to recommend trying auto-discovery first.
- Added outcome-based execution, delta/review surfaces, semantic fingerprints, smart widget primitives (combobox, upload, overlay detection), safe submit, target pinning, workflow summaries, and safety fitness tests

## [0.0.15] - 2026-03-12

### Breaking changes

- `recording.json` now uses the canonical `version: 2` schema; tooling that reads recordings must switch to the new `session`, `recipe.steps`, `actions`, `screenshots`, `trace`, `assertions`, `notes`, and `artifacts` shape.
- Session logs now write canonical trace events to `trace.jsonl`; integrations reading `log.jsonl` need to switch file paths and parse the canonical trace event format.
- `bp trace` is now the primary live traffic workflow; `bp listen` remains available as a compatibility alias to `bp trace tail`.

### Added

- Unified recording and tracing around one canonical artifact model, a new `bp trace` workflow (`start`, `tail`, `summary`, `watch`, `export`, `merge`), richer `bp record` artifact commands, and trace-backed waits/assertions in `bp exec` / `bp run`.
- `bp env` adds browser-state controls for permissions, network, visibility, and geolocation, and canonical session tracing now covers console, runtime, permission, media, voice, HTTP, and WebSocket events.

### Changed

- CLI help, README, guides, `llms.txt`, and skills now teach one inspect/act/record/trace/audio/env workflow, and global transport debugging is documented as `--debug` with `--trace` kept as a compatibility alias.
- `bp audio` and `bp exec` now project voice, media, and assertion outcomes into the canonical trace store for later analysis.

### Fixed

- `assertMediaTrackLive` now detects browser-pilot's tracked stream state in addition to media elements, and CLI/env help surface issues are cleaned up.
- Daemon-backed dialog handling, daemon error reporting, permission persistence, visibility toggling, and live WebSocket offline/reconnect tracing are fixed and validated with full real-Chrome coverage.

## [0.0.14] - 2026-03-09

### Added

- WebSocket daemon for persistent CDP connections — `bp connect` now spawns a background daemon that holds the WebSocket open, reducing per-command overhead from ~280-1030ms to ~5-15ms via Unix socket fast-path (`bp daemon status/stop/logs`, `--no-daemon`, `--daemon-idle`)
- Session-level recording — `bp connect --record` enables screenshot recording for all subsequent exec calls with accumulative frame history across the full session, plus per-exec `--record` override, sensitive field redaction, and `bp clean --max-size` for disk management

## [0.0.13] - 2026-03-08

### Added

- Multi-tab support (`newTab`, `closeTab` actions, `--new-tab` flag, `listTargets` API), text-based selectors (`text:`, `role:`), label fallback for check/click, `bp page` and `bp forms` commands, snapshot UX overhaul (text default, `--role` filter, `ref:` notation fix), property alias auto-resolution, eval error improvements, and `closePage()` bug fix

## [0.0.12] - 2026-03-07

### Added

- Structured failure classification (`failureReason`, `suggestion`, `coveringElement`) on batch step results, keyboard modifier support (`press` with modifiers, `shortcut` action)
- `bp run` workflow runner with 5 assertion actions and retry, click-through-overlay retry, viewport validation after scroll, and event-driven waits replacing hardcoded delays

## [0.0.11] - 2026-03-06

### Improved

- More reliable click actions with actionability checks, keyboard input helpers, and overlay/animation handling

## [0.0.10] - 2026-02-27

### Added

- `bp listen` command — monitor WebSocket and HTTP traffic via CDP, output as structured JSONL. Supports mode filtering (`ws`, `http`, `all`), URL glob matching (`-m`), file output (`-o`), and auto-stop timeout. Pipeable to `jq` for live filtering.

## [0.0.9] - 2025-02-15

### Added

- **Voice agent testing** — `bp audio` CLI for end-to-end voice agent automation: inject audio into the fake mic, capture the agent's response, and optionally transcribe with Whisper (`bp audio roundtrip -i prompt.wav --transcribe`). Also available programmatically via `page.setupAudio()` / `page.audioRoundTrip()`. Updated Claude Code skill with a voice agent testing guide (`docs/skill/SKILL.md`).
- `bp eval` command — evaluate JS in the browser without JSON escaping (`bp eval 'document.title'`), with file and stdin support
- CLI polish: per-command `--help`, file input (`-f`), stdin piping, `validateSteps()` pre-flight checks, and better error messages across all commands

## [0.0.8] - 2025-02-01

### Added

- `bp diagnose` command with fuzzy matching for failed selectors
- `bp snapshot --diff` (see difference between current page and saved snapshot), `--inspect` (draw the selectors on the page for debugging), `--keep` flags (keep the overlay visible)
- Session logging (JSONL) with `bp list --log-path | --log-tail | --info`
- Extract your traces easily by using `--export-log` on connect
- Failure hints with suggested selectors on `ElementNotFoundError`

### Fixed

- Multi-tab targeting via stored `targetId`
- `selectorUsed` reports actual matched selector
- Overlay injection is idempotent
- `submit('form')` uses `requestSubmit()`
