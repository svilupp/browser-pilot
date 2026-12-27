import { isRecord } from '../utils/json.ts';

const MAX_STRUCTURAL_REFS = 4096;
const MAX_INTERACTIVE_REFS = 65_536;
const LEGACY_REF_LIMIT = 4096;

export interface RefBinding {
  backendNodeId: number;
  role: string;
  name: string;
}

export interface SnapshotRefState {
  version: 1;
  highWater: number;
  revision: number;
  document?: string;
  entries: Record<string, RefBinding>;
}

export interface SnapshotRefCapture {
  document: string;
  url: string;
  expectedRevision: number;
  discardPrevious: boolean;
  retiredRefs?: ReadonlySet<string>;
  nodes: Array<RefBinding & { nodeId: string }>;
  structuralNodes?: SnapshotRefCapture['nodes'];
}

export interface SnapshotRefPublication {
  state: SnapshotRefState;
  refs: Map<string, string>;
  removedRefs: string[];
  structuralRefsTruncated: boolean;
}

export interface SnapshotRefStore {
  publish(
    capture: SnapshotRefCapture,
    captureIsCurrent: () => boolean
  ): Promise<SnapshotRefPublication>;
  contains(document: string, ref: string, binding: RefBinding): Promise<boolean>;
}

export class SnapshotRefConflict extends Error {
  constructor() {
    super('Session or snapshot refs changed during capture. Take a fresh snapshot.');
    this.name = 'SnapshotRefConflict';
  }
}

export function emptySnapshotRefState(): SnapshotRefState {
  return { version: 1, highWater: 0, revision: 0, entries: {} };
}

export function refNumber(ref: string): number {
  const id = /^e([1-9]\d*)$/.exec(ref)?.[1];
  return id && Number.isSafeInteger(Number(id)) ? Number(id) : 0;
}

export function isSnapshotRefState(value: unknown): value is SnapshotRefState {
  if (!isRecord(value) || value['version'] !== 1) return false;
  const { highWater, revision, document, entries } = value;
  if (
    typeof highWater !== 'number' ||
    !Number.isSafeInteger(highWater) ||
    highWater < 0 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (document !== undefined && (typeof document !== 'string' || !document)) ||
    !isRecord(entries)
  ) {
    return false;
  }
  const bindings = Object.entries(entries);
  return (
    bindings.length <= MAX_INTERACTIVE_REFS + MAX_STRUCTURAL_REFS &&
    (bindings.length === 0 || typeof document === 'string') &&
    bindings.every(([ref, entry]) => {
      const id = refNumber(ref);
      return (
        id > 0 &&
        id <= highWater &&
        isRecord(entry) &&
        typeof entry['backendNodeId'] === 'number' &&
        Number.isSafeInteger(entry['backendNodeId']) &&
        entry['backendNodeId'] > 0 &&
        typeof entry['role'] === 'string' &&
        typeof entry['name'] === 'string'
      );
    })
  );
}

export function encodeSnapshotRefState(state: SnapshotRefState | undefined) {
  if (!state || Object.keys(state.entries).length <= LEGACY_REF_LIMIT) return state;
  // Keep the allocator header readable by 0.10 so it never starts renumbering at e1.
  return { ...state, entries: {}, extendedEntries: state.entries };
}

export function decodeSnapshotRefState(value: unknown): SnapshotRefState | undefined {
  if (!isRecord(value)) return undefined;
  const { extendedEntries, ...state } = value;
  if (!isSnapshotRefState(state)) return undefined;
  // Old clients invalidate the document or replace entries whenever they change refs.
  if (state.document && Object.keys(state.entries).length === 0 && extendedEntries !== undefined) {
    const extended = { ...state, entries: extendedEntries };
    if (!isSnapshotRefState(extended)) return invalidateSnapshotRefState(state);
    return extended;
  }
  return state;
}

function bindingKey({ backendNodeId, role, name }: RefBinding): string {
  return JSON.stringify([backendNodeId, role, name]);
}

export function invalidateSnapshotRefState(state: SnapshotRefState): SnapshotRefState {
  return { ...state, document: undefined, revision: state.revision + 1, entries: {} };
}

export function allocateSnapshotRefs(
  previous: SnapshotRefState,
  capture: SnapshotRefCapture
): SnapshotRefPublication {
  let highWater = previous.highWater;
  const reusable = new Map<string, string>();
  if (capture.document === previous.document && !capture.discardPrevious) {
    for (const [ref, binding] of Object.entries(previous.entries)) {
      if (!capture.retiredRefs?.has(ref)) reusable.set(bindingKey(binding), ref);
    }
  }

  const refs = new Map<string, string>();
  const assigned = new Map<string, string>();
  const entries: SnapshotRefState['entries'] = {};
  function allocate(nodes: SnapshotRefCapture['nodes'], limit: number): boolean {
    let truncated = false;
    const start = assigned.size;
    for (const { nodeId, ...binding } of nodes) {
      const key = bindingKey(binding);
      let ref = assigned.get(key);
      if (ref === undefined) {
        if (assigned.size - start === limit) {
          truncated = true;
          continue;
        }
        ref = reusable.get(key);
        if (ref === undefined) {
          if (highWater === Number.MAX_SAFE_INTEGER) {
            throw new Error('Snapshot ref allocator exhausted. Start a fresh session.');
          }
          ref = `e${++highWater}`;
        }
        entries[ref] = binding;
        assigned.set(key, ref);
      }
      refs.set(nodeId, ref);
    }
    return truncated;
  }
  if (allocate(capture.nodes, MAX_INTERACTIVE_REFS))
    throw new Error('Snapshot exceeds the limit of 65,536 interactive refs.');
  const structuralRefsTruncated = allocate(capture.structuralNodes ?? [], MAX_STRUCTURAL_REFS);

  return {
    state: {
      version: 1,
      highWater,
      revision: previous.revision + 1,
      document: capture.document,
      entries,
    },
    refs,
    removedRefs: Object.keys(previous.entries).filter((ref) => !Object.hasOwn(entries, ref)),
    structuralRefsTruncated,
  };
}
