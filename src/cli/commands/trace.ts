import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { endpointFingerprint } from '../../daemon/registry.ts';
import { canonicalizeRecordingArtifact } from '../../recording/manifest.ts';
import {
  type BackgroundTraceState,
  backgroundTraceOwnerCheck,
  backgroundTraceStopRequested,
  clearBackgroundTraceStop,
  createCaptureId,
  DEFAULT_BACKGROUND_TRACE_MAX_BYTES,
  DEFAULT_BACKGROUND_TRACE_TIMEOUT_MS,
  getBackgroundTracePaths,
  isBackgroundTraceActive,
  isProcessAlive,
  readBackgroundTraceState,
  requestBackgroundTraceStop,
  waitForBackgroundTraceState,
  withBackgroundTraceState,
  writeBackgroundTraceState,
} from '../../trace/background.ts';
import { type ListenMode, LiveTraceCollector } from '../../trace/live.ts';
import type { CanonicalTraceEvent, TraceView } from '../../trace/model.ts';
import {
  createPassiveTraceConnection,
  TraceCleanupPendingError,
} from '../../trace/passive-connection.ts';
import { getSessionTracePath, readTraceEvents } from '../../trace/store.ts';
import { buildTraceSummaries, buildTraceSummary } from '../../trace/views.ts';
import { parseJson } from '../../utils/json.ts';
import { attachSession, resolveSession } from '../attach.ts';
import { output } from '../output.ts';
import { getDefaultSession, loadSession, type SessionData } from '../session.ts';

const TRACE_HELP = `
bp trace - Inspect, summarize, and watch behavior over time

When to use:
  The question spans time, causality, network, console, permissions, media, or voice state.

When not to use:
  You already know the target element and just need to click, fill, or assert DOM state once. Use \`bp exec\`.

Capture modes:
  Foreground/blocking:  \`bp trace start\` stays attached until Ctrl+C or --timeout.
  Background/non-blocking: \`bp trace start --background\` returns immediately.
  Background captures auto-stop after 10 minutes or 100 MB by default.

Common mistake:
  Using \`trace\` as the primary action surface. It analyzes behavior; it does not replace \`exec\` or \`run\`.

Usage:
  bp trace <start|status|stop|tail|summary|watch|export|merge> [artifact|trace.jsonl] [options]

Commands:
  start                 Capture live events; blocks unless --background is used
  status                Show the current/recent background capture
  stop                  Ask the background capture to stop cleanly
  tail                  Stream live canonical events (listen compatibility surface)
  summary               Summarize a session trace or saved artifact
  watch                 Run a durable trace assertion over a live capture window
  export                Export events + summary to JSON
  merge                 Merge multiple artifacts or trace files

Options:
  -s, --session [id]    Session to use (omit: default session, -s: latest, -s <id>: specific)
  --view <name>         http | ws | voice | console | permissions | media | ui | session
  -m, --match <glob>    Filter HTTP/WS URLs for live capture
  -o, --output <path>   Output file for start/export/merge
  --timeout <ms>        Stop live capture or watch after timeout
  --background          Run start detached (alias: --detach; default timeout: 10 minutes)
  --max-mb <n>          Per-capture storage cap (background default: 100 MB)
  --max-payload <n>     Max WebSocket payload preview length (default: 256)
  --assert <name>       Watch assertion (profile:reconnect, no-console-errors)
  -q, --quiet           Suppress status lines for live capture
  -h, --help            Show help

Examples:
  bp trace start -s dev --timeout 30000          # blocks for up to 30s
  bp trace start -s dev --background             # returns; auto-stops after 10m/100 MB
  bp trace status -s dev
  bp trace stop -s dev
  bp trace summary -s dev --view http
  bp trace tail ws -m "*realtime*"
  bp trace summary -s dev --view session
  bp trace summary recording.json --view ws
  bp trace watch -s dev --view ws --assert profile:reconnect --timeout 15000
  bp trace watch -s dev --view console --assert no-console-errors --timeout 5000
  bp trace export -s dev -o trace-bundle.json
  bp trace merge trace-a.jsonl trace-b.jsonl -o merged-trace.json

Likely next commands:
  bp trace summary -s dev --view ws
  bp trace summary -s dev --view voice
  bp trace export -s dev -o trace-bundle.json
`.trim();

interface TraceOptions {
  subcommand?: 'start' | 'status' | 'stop' | 'tail' | 'summary' | 'watch' | 'export' | 'merge';
  source?: string;
  sources: string[];
  output?: string;
  timeout?: number;
  view?: TraceView;
  assert?: string;
  match?: string;
  maxPayload?: number;
  maxBytes?: number;
  background?: boolean;
  backgroundWorker?: string;
  quiet?: boolean;
  help?: boolean;
  mode?: ListenMode;
  useLatestSession?: boolean;
}

type TraceStopReason = NonNullable<BackgroundTraceState['stopReason']>;

export function parseTraceArgs(args: string[]): TraceOptions {
  const options: TraceOptions = { sources: [], view: 'session' };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;

    if (
      !options.subcommand &&
      (arg === 'start' ||
        arg === 'status' ||
        arg === 'stop' ||
        arg === 'tail' ||
        arg === 'summary' ||
        arg === 'watch' ||
        arg === 'export' ||
        arg === 'merge')
    ) {
      options.subcommand = arg;
      continue;
    }

    if (!options.subcommand && (arg === 'ws' || arg === 'http' || arg === 'all')) {
      options.subcommand = 'tail';
      options.mode = arg;
      continue;
    }

    if (arg === '-o' || arg === '--output') {
      options.output = args[++i];
    } else if (arg === '--timeout') {
      options.timeout = Number.parseInt(args[++i] ?? '', 10);
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
        throw new Error('--timeout must be a positive number of milliseconds');
      }
    } else if (arg === '--background' || arg === '--detach') {
      options.background = true;
    } else if (arg === '--background-worker') {
      options.backgroundWorker = args[++i];
    } else if (arg === '--max-mb') {
      const maxMb = Number.parseFloat(args[++i] ?? '');
      if (!Number.isFinite(maxMb) || maxMb <= 0) {
        throw new Error('--max-mb must be a positive number');
      }
      options.maxBytes = Math.floor(maxMb * 1024 * 1024);
    } else if (arg === '--view') {
      const view = args[++i];
      if (
        view === 'http' ||
        view === 'ws' ||
        view === 'voice' ||
        view === 'console' ||
        view === 'permissions' ||
        view === 'media' ||
        view === 'ui' ||
        view === 'session'
      ) {
        options.view = view;
      } else {
        throw new Error(
          `Unsupported trace view: ${view ?? '(missing)'}. Expected http, ws, voice, console, permissions, media, ui, or session.`
        );
      }
    } else if (arg === '--assert') {
      options.assert = args[++i];
    } else if (arg === '-m' || arg === '--match') {
      options.match = args[++i];
    } else if (arg === '--max-payload') {
      options.maxPayload = Number.parseInt(args[++i] ?? '', 10);
    } else if (arg === '-q' || arg === '--quiet') {
      options.quiet = true;
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '-s' || arg === '--session') {
      const nextArg = args[i + 1];
      if (!nextArg || nextArg.startsWith('-')) {
        options.useLatestSession = true;
      }
    } else if (arg === 'ws' || arg === 'http' || arg === 'all') {
      options.mode = arg;
    } else if (!arg.startsWith('-')) {
      if (!options.source) {
        options.source = arg;
      }
      options.sources.push(arg);
    }
  }

  options.subcommand ??= 'summary';
  return options;
}

async function resolveTraceSource(
  sourceHint: string | undefined,
  sessionId: string | undefined
): Promise<{ path: string; events: CanonicalTraceEvent[] }> {
  if (sourceHint && fs.existsSync(sourceHint)) {
    if (sourceHint.endsWith('.jsonl')) {
      return { path: resolve(sourceHint), events: readTraceEvents(sourceHint) };
    }

    const raw = parseJson(fs.readFileSync(sourceHint, 'utf-8'));
    const artifact = canonicalizeRecordingArtifact(raw);
    return { path: resolve(sourceHint), events: artifact.trace.events };
  }

  let session = null;
  if (sessionId) {
    session = await loadSession(sessionId);
  } else {
    session = await getDefaultSession();
  }

  if (!session) {
    throw new Error('No session found. Run "bp connect" first or pass an artifact path.');
  }

  const tracePath = getSessionTracePath(session.id);
  if (fs.existsSync(tracePath)) {
    return { path: tracePath, events: readTraceEvents(tracePath) };
  }

  const artifactPath = resolve(getSessionTracePath(session.id), '..', 'recording.json');
  if (fs.existsSync(artifactPath)) {
    const raw = parseJson(fs.readFileSync(artifactPath, 'utf-8'));
    const artifact = canonicalizeRecordingArtifact(raw);
    return { path: artifactPath, events: artifact.trace.events };
  }

  return { path: tracePath, events: [] };
}

/** How long after a stop earlier events may still arrive. */
const LATE_EVENT_MS = 500;

async function runLiveTrace(
  session: SessionData,
  options: TraceOptions,
  debug: boolean,
  mode: 'start' | 'tail' | 'watch',
  background?: {
    state: BackgroundTraceState;
    onStarted: (canPublish: () => boolean) => Promise<void>;
    onCleanupPending: () => Promise<void>;
  }
): Promise<{
  events: CanonicalTraceEvent[];
  bytesWritten: number;
  stopReason: TraceStopReason;
}> {
  const tracePath = getSessionTracePath(session.id);
  fs.mkdirSync(dirname(tracePath), { recursive: true });

  const sinkPath = options.output ? resolve(options.output) : tracePath;
  fs.mkdirSync(dirname(sinkPath), { recursive: true });
  const { browser, page, viaDaemon } = await attachSession(session, { trace: debug });
  const connection = await createPassiveTraceConnection({
    cdp: page.cdpClient,
    targetId: page.targetId,
    session: session.id,
    viaDaemon,
  }).catch(async (error: unknown) => {
    await browser.disconnect();
    throw error;
  });
  const liveEvents: CanonicalTraceEvent[] = [];
  // Events the page sent before the stop still arrive during cleanup.
  let sinkClosed = false;
  const outputIsTracePath = resolve(sinkPath) === resolve(tracePath);
  let bytesWritten = 0;
  const outcome: { stopReason: TraceStopReason; stopped: boolean; revoked: boolean } = {
    stopReason: 'signal',
    stopped: false,
    revoked: false,
  };
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((resolvePromise) => {
    resolveStop = resolvePromise;
  });
  const stop = (reason: TraceStopReason) => {
    if (outcome.stopped) return;
    outcome.stopped = true;
    outcome.stopReason = reason;
    // Cleanup can wait for another client, and later activity is not part of this trace.
    setTimeout(() => {
      sinkClosed = true;
    }, LATE_EVENT_MS).unref();
    resolveStop();
  };
  const removeRevocationListener = connection.onRevoked(() => {
    sinkClosed = true;
    if (!outcome.stopped) {
      outcome.revoked = true;
      stop('signal');
    }
  });
  const signalStop = () => stop('signal');
  process.once('SIGINT', signalStop);
  process.once('SIGTERM', signalStop);
  const timeoutTimer =
    options.timeout && options.timeout > 0
      ? setTimeout(() => stop('timeout'), options.timeout)
      : undefined;
  const ownsCapture = background && backgroundTraceOwnerCheck(background.state);
  const pollBackgroundStop = () => {
    if (!background || outcome.stopped) return;
    if (!ownsCapture?.()) stop('signal');
    else if (backgroundTraceStopRequested(background.state.stopPath, background.state.captureId))
      stop('requested');
  };
  const stopPoll = background ? setInterval(pollBackgroundStop, 250) : undefined;

  const collector = new LiveTraceCollector(connection.cdp, {
    sessionId: session.id,
    targetId: page.targetId,
    mode: options.mode ?? 'all',
    match: options.match,
    maxPayload: options.maxPayload ?? 256,
    onEvent: (event) => {
      if (sinkClosed) return;
      if (ownsCapture && !ownsCapture()) {
        sinkClosed = true;
        stop('signal');
        return;
      }
      const line = `${JSON.stringify(event)}\n`;
      const lineBytes = Buffer.byteLength(line);
      const writeCopies =
        (mode !== 'tail' ? 1 : 0) + (options.output && !outputIsTracePath ? 1 : 0);
      const physicalBytes = lineBytes * writeCopies;
      if (options.maxBytes && bytesWritten + physicalBytes > options.maxBytes) {
        sinkClosed = true;
        stop('size_limit');
        outcome.stopReason = 'size_limit';
        return;
      }
      liveEvents.push(event);
      bytesWritten += physicalBytes;
      if (mode !== 'tail') {
        fs.appendFileSync(tracePath, line, 'utf-8');
      }
      if (options.output && !outputIsTracePath) {
        fs.appendFileSync(sinkPath, line, 'utf-8');
      }
      if (mode === 'tail') {
        process.stdout.write(line);
      }
    },
  });

  const cleanupCollector = async () => {
    for (;;) {
      try {
        await connection.cleanup(() => collector.stop({ requireCleanup: true }));
        return;
      } catch (error) {
        if (!(error instanceof TraceCleanupPendingError)) throw error;
        sinkClosed = true;
        await background?.onCleanupPending().catch(() => {
          // Publishing progress must not interrupt instrumentation cleanup.
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    }
  };

  if (!options.quiet && mode !== 'tail') {
    process.stderr.write(
      `Tracing session ${session.id} -> ${mode === 'start' ? tracePath : 'stdout'}\n`
    );
  }

  try {
    pollBackgroundStop();
    if (!outcome.stopped) await collector.start();
    if (!outcome.stopped) await connection.pauseControl();
    if (!outcome.stopped) await background?.onStarted(() => !outcome.stopped);
    await stopPromise;
  } finally {
    stop('signal');
    removeRevocationListener();
    process.off('SIGINT', signalStop);
    process.off('SIGTERM', signalStop);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (stopPoll) clearInterval(stopPoll);
    try {
      await cleanupCollector();
    } finally {
      sinkClosed = true;
      await browser.disconnect();
    }
  }
  if (outcome.revoked) throw new Error('Trace subscription was revoked; capture is incomplete');
  return { events: liveEvents, bytesWritten, stopReason: outcome.stopReason };
}

function evaluateWatchAssertion(events: CanonicalTraceEvent[], assertion: string, view: TraceView) {
  if (assertion === 'no-console-errors') {
    const summary = buildTraceSummary(events, 'console') as { errors: number };
    return {
      ok: summary.errors === 0,
      reason:
        summary.errors === 0
          ? 'No console errors detected'
          : `${summary.errors} console/runtime errors detected`,
    };
  }

  if (assertion === 'profile:reconnect' && view === 'ws') {
    const wsEvents = events.filter((event) => event.event.startsWith('ws.'));
    const created = wsEvents.filter((event) => event.event === 'ws.connection.created');
    const closed = wsEvents.filter((event) => event.event === 'ws.connection.closed');
    const reopened = created.length > 1 || closed.length === 0;
    return {
      ok: created.length > 0 && reopened,
      reason:
        created.length === 0
          ? 'No WebSocket connections were observed'
          : reopened
            ? 'WebSocket stayed up or reconnected'
            : 'WebSocket closed without a reconnect',
    };
  }

  return {
    ok: false,
    reason: `Unsupported assertion: ${assertion}`,
  };
}

function formatBackgroundTraceState(state: BackgroundTraceState | null) {
  if (!state) {
    return { active: false, status: 'none' };
  }
  return {
    active: isBackgroundTraceActive(state),
    captureId: state.captureId,
    sessionId: state.sessionId,
    pid: state.pid,
    status: state.status,
    startedAt: state.startedAt,
    expiresAt: state.expiresAt,
    timeoutMs: state.timeoutMs,
    maxMb: Math.round((state.maxBytes / (1024 * 1024)) * 100) / 100,
    tracePath: state.tracePath,
    outputPath: state.outputPath,
    logPath: state.logPath,
    stoppedAt: state.stoppedAt,
    stopReason: state.stopReason,
    events: state.events,
    bytesWritten: state.bytesWritten,
    error: state.error,
    processAlive: isProcessAlive(state.pid),
  };
}

async function spawnBackgroundTraceWorker(
  capture: BackgroundTraceState,
  options: TraceOptions,
  debug: boolean | undefined
): Promise<number> {
  const cliEntry = process.argv[1] ? resolve(process.argv[1]) : undefined;
  if (!cliEntry || !fs.existsSync(cliEntry)) {
    throw new Error('Could not resolve the browser-pilot CLI entry point for background capture');
  }
  const childArgs = [
    cliEntry,
    'trace',
    'start',
    '--background-worker',
    capture.captureId,
    '--timeout',
    String(capture.timeoutMs),
    '--max-mb',
    String(capture.maxBytes / (1024 * 1024)),
    '--quiet',
    '-s',
    capture.sessionId,
  ];
  if (capture.outputPath) childArgs.push('--output', capture.outputPath);
  if (options.match) childArgs.push('--match', options.match);
  if (options.maxPayload) childArgs.push('--max-payload', String(options.maxPayload));
  if (options.mode) childArgs.push(options.mode);
  if (debug) childArgs.push('--debug');

  try {
    fs.unlinkSync(capture.logPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const logFd = fs.openSync(capture.logPath, 'wx');
  try {
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      env: process.env,
      stdio: ['ignore', logFd, logFd],
    });
    await once(child, 'spawn');
    child.unref();
    if (!child.pid) throw new Error('Failed to spawn background trace process');
    return child.pid;
  } finally {
    fs.closeSync(logFd);
  }
}

function traceSessionBinding(
  session: SessionData
): NonNullable<BackgroundTraceState['sessionBinding']> {
  return {
    incarnation: session.incarnation,
    createdAt: session.createdAt,
    endpointFingerprint: endpointFingerprint(session.wsUrl),
  };
}

async function loadBoundTraceSession(
  sessionId: string,
  binding: BackgroundTraceState['sessionBinding']
): Promise<SessionData> {
  const current = await loadSession(sessionId);
  if (
    !binding ||
    current.id !== sessionId ||
    current.incarnation !== binding.incarnation ||
    current.createdAt !== binding.createdAt ||
    endpointFingerprint(current.wsUrl) !== binding.endpointFingerprint
  ) {
    throw new Error(`Session "${sessionId}" changed before the background trace operation`);
  }
  return current;
}

async function startBackgroundTrace(
  options: TraceOptions,
  globalOptions: { session?: string; format?: 'json' | 'pretty'; trace?: boolean }
): Promise<void> {
  const session = await resolveSession(globalOptions.session);
  const timeoutMs = options.timeout ?? DEFAULT_BACKGROUND_TRACE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_BACKGROUND_TRACE_MAX_BYTES;
  const captureId = createCaptureId();
  const { stopPath, logPath } = getBackgroundTracePaths(session.id);
  const sessionBinding = traceSessionBinding(session);

  await withBackgroundTraceState(session.id, async (existing) => {
    await loadBoundTraceSession(session.id, sessionBinding);
    if (existing && isBackgroundTraceActive(existing)) {
      throw new Error(
        `A background trace is already ${existing.status} for session ${session.id}. ` +
          `Run "bp trace status -s ${session.id}" or "bp trace stop -s ${session.id}".`
      );
    }

    fs.mkdirSync(dirname(logPath), { recursive: true });
    clearBackgroundTraceStop(session.id);
    const startedAt = new Date();
    const initialState: BackgroundTraceState = {
      schemaVersion: 1,
      captureId,
      sessionId: session.id,
      sessionBinding,
      pid: 0,
      status: 'starting',
      startedAt: startedAt.toISOString(),
      updatedAt: startedAt.toISOString(),
      expiresAt: new Date(startedAt.getTime() + timeoutMs).toISOString(),
      timeoutMs,
      maxBytes,
      tracePath: getSessionTracePath(session.id),
      ...(options.output ? { outputPath: resolve(options.output) } : {}),
      logPath,
      stopPath,
    };
    writeBackgroundTraceState(initialState);

    try {
      const pid = await spawnBackgroundTraceWorker(initialState, options, globalOptions.trace);
      if (readBackgroundTraceState(session.id)?.captureId !== captureId) {
        throw new Error('Background trace reservation disappeared before worker registration');
      }
      writeBackgroundTraceState({ ...initialState, pid });
    } catch (error) {
      if (readBackgroundTraceState(session.id)?.captureId === captureId) {
        writeBackgroundTraceState({
          ...initialState,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  });

  const state = await waitForBackgroundTraceState(
    session.id,
    captureId,
    (candidate) => candidate.status !== 'starting' || !isProcessAlive(candidate.pid)
  );
  if (state?.status === 'failed') {
    throw new Error(`Background trace failed to start: ${state.error ?? `see ${state.logPath}`}`);
  }
  if (state?.status === 'starting') {
    await withBackgroundTraceState(session.id, (current) => {
      if (current?.captureId === captureId && isBackgroundTraceActive(current)) {
        requestBackgroundTraceStop(current);
      }
    });
  }
  if (!state || state.status !== 'running' || !isProcessAlive(state.pid)) {
    throw new Error(`Background trace did not become ready; see ${logPath}`);
  }

  output(formatBackgroundTraceState(state), globalOptions.format ?? 'pretty');
}

async function runBackgroundTraceWorker(
  options: TraceOptions,
  globalOptions: { session?: string; trace?: boolean }
): Promise<void> {
  const sessionId = globalOptions.session;
  if (!sessionId) throw new Error('Background trace worker requires a session ID');
  const captureId = options.backgroundWorker!;
  const registered = await waitForBackgroundTraceState(
    sessionId,
    captureId,
    (state) => state.pid !== 0 || state.status !== 'starting'
  );
  if (
    !registered ||
    registered.sessionId !== sessionId ||
    registered.pid !== process.pid ||
    (registered.status !== 'starting' && registered.status !== 'stopping')
  ) {
    throw new Error('Background trace worker was not registered by its parent process');
  }

  const updateOwnedState = (update: (state: BackgroundTraceState) => void) =>
    withBackgroundTraceState(sessionId, (state) => {
      if (state?.captureId === captureId && state.pid === process.pid) update(state);
    });
  let completion: Pick<
    BackgroundTraceState,
    'status' | 'stopReason' | 'events' | 'bytesWritten' | 'error'
  > = { status: 'failed' };
  try {
    const session =
      registered.status === 'starting'
        ? await loadBoundTraceSession(sessionId, registered.sessionBinding)
        : undefined;
    const result = session
      ? await runLiveTrace(session, options, globalOptions.trace ?? false, 'start', {
          state: registered,
          onStarted: (canPublish) =>
            updateOwnedState((state) => {
              if (
                canPublish() &&
                state.status === 'starting' &&
                !backgroundTraceStopRequested(state.stopPath, state.captureId)
              ) {
                writeBackgroundTraceState({ ...state, status: 'running' });
              }
            }),
          onCleanupPending: () =>
            updateOwnedState((state) => {
              writeBackgroundTraceState({
                ...state,
                status: 'stopping',
                error: 'cleanup_pending: waiting for exclusive controller ownership',
              });
            }),
        })
      : { stopReason: 'requested' as const, events: [], bytesWritten: 0 };
    completion = {
      status: 'stopped',
      stopReason: result.stopReason,
      events: result.events.length,
      bytesWritten: result.bytesWritten,
      error: undefined,
    };
  } catch (error) {
    completion.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    await updateOwnedState((state) => {
      clearBackgroundTraceStop(sessionId, captureId);
      writeBackgroundTraceState({ ...state, ...completion, stoppedAt: new Date().toISOString() });
    });
  }
}

async function traceStatus(globalOptions: {
  session?: string;
  format?: 'json' | 'pretty';
}): Promise<void> {
  const session = await resolveSession(globalOptions.session);
  output(
    formatBackgroundTraceState(readBackgroundTraceState(session.id)),
    globalOptions.format ?? 'pretty'
  );
}

async function traceStop(globalOptions: {
  session?: string;
  format?: 'json' | 'pretty';
}): Promise<void> {
  const session = await resolveSession(globalOptions.session);
  const { requested, inactive } = await withBackgroundTraceState(session.id, async (state) => {
    await loadBoundTraceSession(session.id, traceSessionBinding(session));
    if (!state || !isBackgroundTraceActive(state)) return { inactive: state };
    requestBackgroundTraceStop(state);
    return { requested: state };
  });
  if (!requested) {
    output(formatBackgroundTraceState(inactive), globalOptions.format ?? 'pretty');
    return;
  }

  let stopped = await waitForBackgroundTraceState(
    session.id,
    requested.captureId,
    (candidate) => !isBackgroundTraceActive(candidate)
  );
  const exited =
    stopped !== null &&
    stopped.status !== 'stopped' &&
    stopped.status !== 'failed' &&
    !isProcessAlive(stopped.pid);
  if (exited) {
    // The worker can publish its final state and exit after the waiter's last read.
    const latest = readBackgroundTraceState(session.id);
    stopped = latest?.captureId === requested.captureId ? latest : null;
  }
  if (!stopped) throw new Error('Background trace changed before its stop could be confirmed');
  if (stopped.status === 'failed') {
    throw new Error(`Background trace failed to stop cleanly: ${stopped.error ?? stopped.logPath}`);
  }
  if (stopped.status !== 'stopped') {
    if (exited) {
      throw new Error(
        `Background trace worker exited before confirming stop; see ${stopped.logPath}`
      );
    }
    throw new Error(`Background trace stop is still pending: ${stopped.error ?? stopped.logPath}`);
  }
  output(formatBackgroundTraceState(stopped), globalOptions.format ?? 'pretty');
}

async function traceStart(
  options: TraceOptions,
  globalOptions: { session?: string; format?: 'json' | 'pretty'; trace?: boolean }
): Promise<void> {
  if (options.background) {
    await startBackgroundTrace(options, globalOptions);
    return;
  }
  if (options.backgroundWorker) {
    await runBackgroundTraceWorker(options, globalOptions);
    return;
  }
  if (!options.quiet) {
    process.stderr.write(
      'Foreground trace capture is blocking; stop with Ctrl+C or --timeout. ' +
        'Use --background to return immediately.\n'
    );
  }
  const session = await resolveSession(globalOptions.session);
  const result = await runLiveTrace(session, options, globalOptions.trace ?? false, 'start');
  output(
    {
      success: true,
      events: result.events.length,
      bytesWritten: result.bytesWritten,
      stopReason: result.stopReason,
      output: getSessionTracePath(session.id),
    },
    globalOptions.format ?? 'pretty'
  );
}

async function traceTail(
  options: TraceOptions,
  globalOptions: { session?: string; trace?: boolean }
): Promise<void> {
  await runLiveTrace(
    await resolveSession(globalOptions.session),
    options,
    globalOptions.trace ?? false,
    'tail'
  );
}

async function traceSummary(
  options: TraceOptions,
  globalOptions: { session?: string; format?: 'json' | 'pretty' }
): Promise<void> {
  const source = await resolveTraceSource(options.source, globalOptions.session);
  const filtered =
    options.mode === 'ws'
      ? source.events.filter((event) => event.channel === 'ws')
      : options.mode === 'http'
        ? source.events.filter((event) => event.channel === 'http')
        : source.events;
  const summary = buildTraceSummary(filtered, options.view ?? 'session');
  output(
    {
      source: source.path,
      view: options.view ?? 'session',
      summary,
    },
    globalOptions.format ?? 'pretty'
  );
}

async function traceWatch(
  options: TraceOptions,
  globalOptions: { session?: string; format?: 'json' | 'pretty'; trace?: boolean }
): Promise<void> {
  const view = options.view ?? 'session';
  const events = options.source
    ? (await resolveTraceSource(options.source, globalOptions.session)).events
    : (
        await runLiveTrace(
          await resolveSession(globalOptions.session),
          options,
          globalOptions.trace ?? false,
          'watch'
        )
      ).events;

  const assertion = options.assert ?? (view === 'ws' ? 'profile:reconnect' : 'no-console-errors');
  const result = evaluateWatchAssertion(events, assertion, view);

  if (!result.ok) {
    throw new Error(result.reason);
  }

  output(
    {
      success: true,
      assertion,
      reason: result.reason,
      summary: buildTraceSummary(events, view),
    },
    globalOptions.format ?? 'pretty'
  );
}

async function traceExport(
  options: TraceOptions,
  globalOptions: { session?: string; format?: 'json' | 'pretty' }
): Promise<void> {
  if (!options.output) {
    throw new Error('trace export requires -o <output.json>');
  }

  const source = await resolveTraceSource(options.source, globalOptions.session);
  const payload = {
    source: source.path,
    exportedAt: new Date().toISOString(),
    summary: buildTraceSummary(source.events, options.view ?? 'session'),
    views: buildTraceSummaries(source.events),
    events: source.events,
  };

  fs.mkdirSync(dirname(resolve(options.output)), { recursive: true });
  fs.writeFileSync(resolve(options.output), JSON.stringify(payload, null, 2));
  output({ success: true, output: resolve(options.output) }, globalOptions.format ?? 'pretty');
}

async function traceMerge(
  options: TraceOptions,
  globalOptions: { session?: string; format?: 'json' | 'pretty' }
): Promise<void> {
  if (options.sources.length === 0) {
    throw new Error('trace merge requires at least one artifact or trace file');
  }
  if (!options.output) {
    throw new Error('trace merge requires -o <output.json>');
  }

  const merged: CanonicalTraceEvent[] = [];
  for (const sourcePath of options.sources) {
    const source = await resolveTraceSource(sourcePath, globalOptions.session);
    merged.push(...source.events);
  }

  merged.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  const payload = {
    mergedAt: new Date().toISOString(),
    summary: buildTraceSummary(merged, options.view ?? 'session'),
    views: buildTraceSummaries(merged),
    events: merged,
  };

  fs.mkdirSync(dirname(resolve(options.output)), { recursive: true });
  fs.writeFileSync(resolve(options.output), JSON.stringify(payload, null, 2));
  output(
    { success: true, output: resolve(options.output), events: merged.length },
    globalOptions.format ?? 'pretty'
  );
}

export async function traceCommand(
  args: string[],
  globalOptions: { session?: string; format?: 'json' | 'pretty'; trace?: boolean; help?: boolean }
): Promise<void> {
  const options = parseTraceArgs(args);

  if (options.help || globalOptions.help) {
    console.log(TRACE_HELP);
    return;
  }

  switch (options.subcommand) {
    case 'start':
      await traceStart(options, globalOptions);
      break;
    case 'status':
      await traceStatus(globalOptions);
      break;
    case 'stop':
      await traceStop(globalOptions);
      break;
    case 'tail':
      await traceTail(options, globalOptions);
      break;
    case 'summary':
      await traceSummary(options, globalOptions);
      break;
    case 'watch':
      await traceWatch(options, globalOptions);
      break;
    case 'export':
      await traceExport(options, globalOptions);
      break;
    case 'merge':
      await traceMerge(options, globalOptions);
      break;
    default:
      console.log(TRACE_HELP);
  }
}
