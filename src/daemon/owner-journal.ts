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

/** An unfinished owner survives daemon death. Recovery is an explicit operator decision. */
export class OwnerJournal {
  constructor(
    private readonly path: string,
    private readonly endpointFingerprint?: string,
    private readonly legacyPaths: string[] = []
  ) {}

  claim(ownerEpoch: string, grantId: string): void {
    const legacy = this.legacyPaths.find(existsSync);
    if (legacy) throw this.pending(`${this.path}; legacy marker: ${legacy}`);
    let fd: number;
    try {
      fd = openSync(this.path, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw this.pending(this.path);
      throw error;
    }
    try {
      writeFileSync(
        fd,
        JSON.stringify({ endpointFingerprint: this.endpointFingerprint, ownerEpoch, grantId })
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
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

  private pending(path: string): OwnerLeaseError {
    return new OwnerLeaseError(
      `session_busy: unfinished prior owner requires reconciliation (${path})`
    );
  }
}
