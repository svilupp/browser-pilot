import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { OwnerLeaseError } from '../owner/lease-controller.ts';
import { parseJsonRecord } from '../utils/json.ts';
import { inspectDaemonControl } from './control.ts';
import { isDaemonAlive } from './lifecycle.ts';
import type { DaemonInfo } from './types.ts';

export interface OwnerJournalLocation {
  path: string;
  runtime?: Pick<DaemonInfo, 'pid' | 'socketPath'>;
}

/** An unfinished owner survives daemon death. Recovery is an explicit operator decision. */
export class OwnerJournal {
  constructor(
    private readonly path: string,
    private readonly socketPath: string,
    private readonly endpointFingerprint?: string,
    private readonly legacyJournals: OwnerJournalLocation[] = []
  ) {}

  claim(ownerEpoch: string, grantId: string): OwnerJournalLocation | undefined {
    const legacy = this.legacyJournals.find(({ path }) => existsSync(path));
    if (legacy) return legacy;
    let fd: number;
    try {
      fd = openSync(this.path, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { path: this.path };
      throw error;
    }
    try {
      writeFileSync(
        fd,
        JSON.stringify({
          endpointFingerprint: this.endpointFingerprint,
          ownerEpoch,
          grantId,
          pid: process.pid,
          socketPath: this.socketPath,
        })
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return undefined;
  }

  clear(grantId: string): void {
    try {
      const record = parseJsonRecord(readFileSync(this.path, 'utf8'));
      if (
        record['grantId'] === grantId &&
        record['endpointFingerprint'] === this.endpointFingerprint
      )
        unlinkSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async explainConflict(location: OwnerJournalLocation): Promise<OwnerLeaseError> {
    const { path, runtime } = location;
    const busy = new OwnerLeaseError(`session_busy: browser owner is busy (${path})`);
    let record: ReturnType<typeof parseJsonRecord>;
    try {
      record = parseJsonRecord(readFileSync(path, 'utf8'));
    } catch {
      return busy;
    }
    const legacy = path !== this.path;
    const recordedPid = record['pid'];
    const pid = typeof recordedPid === 'number' ? recordedPid : runtime?.pid;
    const socketPath =
      typeof record['socketPath'] === 'string' ? record['socketPath'] : runtime?.socketPath;
    const ownerEpoch = record['ownerEpoch'];
    const state =
      pid !== undefined && Number.isSafeInteger(pid) && pid > 0 && !isDaemonAlive(pid)
        ? 'gone'
        : socketPath
          ? await inspectDaemonControl(
              { socketPath, pid, endpointFingerprint: this.endpointFingerprint },
              { allowLegacyIdentity: legacy, timeout: 250 }
            )
          : undefined;
    const replaced =
      state !== undefined &&
      state !== 'gone' &&
      pid !== undefined &&
      state.pid === pid &&
      typeof ownerEpoch === 'string' &&
      typeof state.ownerEpoch === 'string' &&
      state.ownerEpoch !== ownerEpoch;
    if (state === 'gone' || replaced) {
      if (legacy && existsSync(path)) {
        // Keep a dead owner's marker outside the session directory before cleanup can remove it.
        try {
          writeFileSync(
            this.path,
            JSON.stringify({
              endpointFingerprint: this.endpointFingerprint,
              ownerEpoch,
              grantId: record['grantId'],
              pid,
              socketPath,
              legacyPath: path,
            }),
            { flag: 'wx', mode: 0o600 }
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      return this.unfinished(legacy ? `${this.path}; legacy marker: ${path}` : path);
    }
    if (state?.ownerUncertain && state.ownerEpoch === ownerEpoch && state.pid === pid)
      return this.unfinished(path);
    return busy;
  }

  unfinished(path = this.path): OwnerLeaseError {
    return new OwnerLeaseError(
      `session_busy: unfinished prior owner requires reconciliation (${path})`
    );
  }
}
