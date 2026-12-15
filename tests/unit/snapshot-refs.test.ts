import { expect, test } from 'bun:test';
import {
  allocateSnapshotRefs,
  emptySnapshotRefState,
  invalidateSnapshotRefState,
  type SnapshotRefCapture,
} from '../../src/browser/refs.ts';

function capture(nodes: SnapshotRefCapture['nodes'], document = 'document-a'): SnapshotRefCapture {
  return {
    document,
    url: 'http://fixture.test',
    expectedRevision: 0,
    discardPrevious: false,
    nodes,
  };
}

test('refs are only reused for the same document, backend node and semantics', () => {
  const old = { nodeId: 'ax-1', backendNodeId: 10, role: 'button', name: 'Alpha' };
  const first = allocateSnapshotRefs(emptySnapshotRefState(), capture([old]));
  const reordered = allocateSnapshotRefs(first.state, capture([{ ...old, nodeId: 'ax-2' }]));
  expect(reordered.refs.get('ax-2')).toBe(first.refs.get('ax-1'));
  const renamed = allocateSnapshotRefs(reordered.state, capture([{ ...old, name: 'Bravo' }]));
  expect(renamed.removedRefs).toEqual(['e1']);
  expect(renamed.refs.get('ax-1')).toBe('e2');

  const newDocument = allocateSnapshotRefs(renamed.state, capture([old], 'document-b'));
  expect(newDocument.removedRefs).toEqual(['e2']);
  expect(newDocument.refs.get('ax-1')).toBe('e3');

  const invalidated = invalidateSnapshotRefState(newDocument.state);
  expect(invalidated.entries).toEqual({});
  expect(invalidated.highWater).toBe(newDocument.state.highWater);
  expect(invalidated.revision).toBe(newDocument.state.revision + 1);
  const recaptured = allocateSnapshotRefs(invalidated, capture([old], 'document-b'));
  expect(recaptured.refs.get('ax-1')).toBe('e4');
});

test('an evicted node gets a new ref when it returns to the active map', () => {
  const nodes = Array.from({ length: 4097 }, (_, i) => ({
    nodeId: String(i),
    backendNodeId: i + 1,
    role: 'button',
    name: String(i),
  }));
  const first = allocateSnapshotRefs(emptySnapshotRefState(), capture(nodes));
  expect(Object.keys(first.state.entries)).toHaveLength(4096);
  expect(first.refs.get('4096')).toBeUndefined();

  const shifted = allocateSnapshotRefs(first.state, capture(nodes.slice(1)));
  expect(shifted.removedRefs).toEqual(['e1']);
  expect(shifted.refs.get('1')).toBe('e2');
  expect(shifted.refs.get('4096')).toBe('e4097');

  const returned = allocateSnapshotRefs(shifted.state, capture(nodes.slice(0, 1)));
  expect(returned.refs.get('0')).toBe('e4098');
  expect(returned.removedRefs).toHaveLength(4096);
});
