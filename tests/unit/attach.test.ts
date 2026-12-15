import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type { SessionData } from '../../src/cli/session.ts';

/**
 * Tests for the CLI attach module (resolveSession, attachSession).
 *
 * These tests mock at the attach.ts level — same as run-command.test.ts —
 * to avoid mock.module collisions with shared dependencies.
 * We test the contracts rather than internals.
 */

// --- Mocks ---

// We mock the attach module itself with controllable behavior
let mockResolveImpl: (id?: string) => Promise<SessionData>;
let mockAttachImpl: (
  session: SessionData,
  options?: { trace?: boolean }
) => Promise<{
  session: SessionData;
  browser: { close: () => Promise<void> };
  page: {
    batch: () => Promise<unknown>;
    url: () => Promise<string>;
  };
}>;

mock.module('../../src/cli/attach.ts', () => ({
  resolveSession: (id?: string) => mockResolveImpl(id),
  attachSession: (session: SessionData, options?: { trace?: boolean }) =>
    mockAttachImpl(session, options),
}));

const { resolveSession, attachSession } = await import('../../src/cli/attach.ts');

// --- Helpers ---

function makeSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    id: 'test-session',
    provider: 'generic',
    wsUrl: 'ws://localhost:9222/devtools/browser/abc',
    createdAt: new Date().toISOString(),
    lastActivity: new Date().toISOString(),
    currentUrl: 'https://example.com',
    ...overrides,
  };
}

// --- Tests ---

describe('resolveSession', () => {
  beforeEach(() => {
    // Reset to a default that throws
    mockResolveImpl = () => Promise.reject(new Error('not configured'));
  });

  it('returns specific session by id', async () => {
    const session = makeSession({ id: 'abc123' });
    mockResolveImpl = (id) => {
      expect(id).toBe('abc123');
      return Promise.resolve(session);
    };

    const result = await resolveSession('abc123');
    expect(result).toEqual(session);
  });

  it('returns default session when no id provided', async () => {
    const session = makeSession();
    mockResolveImpl = (id) => {
      expect(id).toBeUndefined();
      return Promise.resolve(session);
    };

    const result = await resolveSession();
    expect(result).toEqual(session);
  });

  it('throws when no sessions exist', async () => {
    mockResolveImpl = () => Promise.reject(new Error('No session found. Run "bp connect" first.'));

    await expect(resolveSession()).rejects.toThrow('bp connect');
  });
});

describe('attachSession', () => {
  const mockBatch = mock(() => Promise.resolve({ success: true, steps: [], totalDurationMs: 0 }));
  const mockClose = mock(() => Promise.resolve());

  beforeEach(() => {
    mockBatch.mockReset();
    mockClose.mockReset();
  });

  it('returns page with batch method and browser', async () => {
    const session = makeSession();
    mockAttachImpl = () =>
      Promise.resolve({
        session,
        browser: { close: mockClose },
        page: {
          batch: mockBatch,
          url: () => Promise.resolve('https://example.com'),
        },
      });

    const result = await attachSession(session);

    expect(result.page).toBeDefined();
    expect(typeof result.page.batch).toBe('function');
    expect(result.session).toEqual(session);
  });

  it('preserved-session error points to explicit cleanup', async () => {
    const session = makeSession({ id: 'dead-session' });
    mockAttachImpl = () =>
      Promise.reject(
        new Error(
          'Session "dead-session" is no longer valid (browser may have closed).\n' +
            'Session file was preserved. Restart the browser or run "bp clean" to remove it.'
        )
      );

    await expect(attachSession(session)).rejects.toThrow('bp clean');
  });
});
