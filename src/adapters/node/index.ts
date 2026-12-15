/**
 * browser-pilot/adapters/node — Node/Bun implementations of the core ports.
 *
 * Use these with `browser-pilot/core` (`connectCore`, `createProvider`) when
 * running on a Node-compatible runtime.
 */

import { NodeArtifactSink, type NodeArtifactSinkOptions } from '../../artifacts/node.ts';
import type { SecretsPort } from '../../core/ports.ts';
import { getEnv } from '../../runtime/env.ts';
import {
  loadCookieStateFile,
  resolveCookieStateRef,
  saveCookieStateFile,
} from './cookie-state-files.ts';

export { NodeArtifactSink, type NodeArtifactSinkOptions };
export { loadCookieStateFile, resolveCookieStateRef, saveCookieStateFile };
export { systemClock as nodeClock } from '../../runtime/clock.ts';
export { createNodeDownloadAdapter, type NodeDownloadAdapterOptions } from './download.ts';

/**
 * Env-backed secrets. Reads through `src/runtime/env.ts`, so `setEnvOverrides`
 * / `withEnv` injections are honored alongside `process.env`.
 */
export const nodeSecrets: SecretsPort = { get: getEnv };

export { createNodeTransportFactory } from './transport.ts';

import {
  type InProcessSessionOwnerOptions,
  InProcessSessionOwner as PortableLegacyOwner,
} from '../../core/sessions/legacy-owner.ts';
export type { InProcessSessionOwnerOptions };
/** Compatibility owner for declared reconnectable providers. Prefer ConnectionSessionOwner for held connections. */
export class InProcessSessionOwner extends PortableLegacyOwner {
  constructor(options: InProcessSessionOwnerOptions = {}) {
    super({ ...options, secrets: options.secrets ?? nodeSecrets });
  }
}

export {
  borrowNamedSession,
  type NamedSessionBorrow,
  type NamedSessionHandback,
  type NamedSessionOptions,
} from './named-session.ts';
export {
  describeObservationSession,
  type ObservedSession,
  type ObserveSessionOptions,
  observeSession,
} from './observe-session.ts';
export { type OwnerActionDaemonOptions, startOwnerActionDaemon } from './owner-action-daemon.ts';
export { type BorrowedOwnerActions, borrowOwnerActions } from './owner-actions.ts';
export { nodeRecordingIo } from './recording.ts';
export { ConnectionSessionOwner } from './session-owner.ts';
