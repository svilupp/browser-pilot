import { expect, test } from 'bun:test';
import { createSession, deleteSession, sessionRefStore } from '../../src/cli/session.ts';

test('a saved ref is valid only for its own document, element and session', async () => {
  const now = new Date().toISOString();
  const session = await createSession({
    id: `ref-store-${crypto.randomUUID()}`,
    provider: 'generic',
    wsUrl: 'ws://localhost:1/devtools/browser/fixture',
    targetId: 'page-1',
    createdAt: now,
    lastActivity: now,
    currentUrl: 'https://fixture.test/',
  });
  try {
    const store = sessionRefStore(session);
    const save = { backendNodeId: 7, role: 'button', name: 'Save' };
    const { refs } = await store.publish(
      {
        document: 'document-1',
        url: 'https://fixture.test/',
        expectedRevision: 0,
        discardPrevious: false,
        nodes: [{ ...save, nodeId: 'node-1' }],
      },
      () => true
    );
    const ref = refs.get('node-1')!;

    expect(await store.contains('document-1', ref, save)).toBe(true);
    // Another document can reuse the same backend node ID, role and name.
    expect(await store.contains('document-2', ref, save)).toBe(false);
    expect(await store.contains('document-1', ref, { ...save, backendNodeId: 8 })).toBe(false);
    expect(await store.contains('document-1', ref, { ...save, name: 'Delete' })).toBe(false);
    const otherTab = sessionRefStore({ ...session, targetId: 'page-2' });
    expect(await otherTab.contains('document-1', ref, save)).toBe(false);
  } finally {
    await deleteSession(session.id);
  }
});
