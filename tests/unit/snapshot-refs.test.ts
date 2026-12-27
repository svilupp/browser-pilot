import { expect, test } from 'bun:test';
import {
  allocateSnapshotRefs,
  emptySnapshotRefState,
  invalidateSnapshotRefState,
  isSnapshotRefState,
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

function refNodes(count: number, role: string, offset = 0): SnapshotRefCapture['nodes'] {
  return Array.from({ length: count }, (_, i) => ({
    nodeId: String(i + offset),
    backendNodeId: i + offset + 1,
    role,
    name: String(i + offset),
  }));
}

test('structural refs have their own budget and evicted refs are never reused', () => {
  const nodes = refNodes(4097, 'heading');
  const controls = refNodes(5000, 'button', 4097);
  const first = allocateSnapshotRefs(emptySnapshotRefState(), {
    ...capture(controls),
    structuralNodes: nodes,
  });
  expect(isSnapshotRefState(first.state)).toBe(true);
  expect(first.structuralRefsTruncated).toBe(true);
  expect(Object.keys(first.state.entries)).toHaveLength(9096);
  expect(first.refs.get('9096')).toBe('e5000');
  expect(first.refs.get('4096')).toBeUndefined();

  const shifted = allocateSnapshotRefs(first.state, {
    ...capture(controls),
    structuralNodes: nodes.slice(1),
  });
  expect(shifted.structuralRefsTruncated).toBe(false);
  expect(shifted.removedRefs).toEqual(['e5001']);
  expect(shifted.refs.get('1')).toBe('e5002');
  expect(shifted.refs.get('4096')).toBe('e9097');

  const returned = allocateSnapshotRefs(shifted.state, {
    ...capture(controls),
    structuralNodes: nodes.slice(0, 1),
  });
  expect(returned.refs.get('0')).toBe('e9098');
  expect(returned.removedRefs).toHaveLength(4096);
});

test('65,536 interactive refs and 4,096 structural refs fit, and overflow preserves the previous state', () => {
  const nodes = refNodes(65_537, 'button');
  const structuralNodes = refNodes(4096, 'heading', nodes.length);
  const first = allocateSnapshotRefs(emptySnapshotRefState(), {
    ...capture(nodes.slice(0, -1)),
    structuralNodes,
  });
  expect(first.refs.size).toBe(69_632);
  expect(isSnapshotRefState(first.state)).toBe(true);
  expect(() => allocateSnapshotRefs(first.state, capture(nodes))).toThrow(/65,536 interactive/);
  expect(first.state.highWater).toBe(69_632);
  expect(first.state.revision).toBe(1);
  expect(Object.keys(first.state.entries)).toHaveLength(69_632);
});
