import { describe, expect, test } from 'bun:test';
import {
  createTargetFingerprint,
  recoverPinnedTarget,
  type TargetInfo,
} from '../../src/browser/target-pin.ts';

function makeTarget(overrides: Partial<TargetInfo> = {}): TargetInfo {
  return {
    targetId: 'target-1',
    type: 'page',
    url: 'https://example.com',
    title: 'Example',
    attached: false,
    ...overrides,
  };
}

describe('recoverPinnedTarget', () => {
  const pin = createTargetFingerprint('t1', 'https://example.com', 'Example');
  const byId = makeTarget({ targetId: 't1', url: 'https://other.com', title: 'Other' });
  const byUrl = makeTarget({ targetId: 't2', title: 'Different' });
  const byTitle = makeTarget({ targetId: 't3', url: 'https://other.com' });
  const byUrlAndTitle = makeTarget({ targetId: 't5' });
  const unrelated = makeTarget({ targetId: 't4', url: 'https://other.com', title: 'Other' });

  // A title-only match scores 0.3, below the default threshold of 0.4.
  test.each([
    [
      'exact ID over URL and title',
      [byUrlAndTitle, byTitle, byUrl, byId],
      undefined,
      't1',
      'exact',
      1,
    ],
    ['URL over title', [byTitle, byUrl], undefined, 't2', 'url_match', 0.6],
    ['title below the default threshold', [byTitle], 0.25, 't3', 'title_match', 0.3],
  ] as const)('matches %s', (_name, targets, threshold, targetId, method, confidence) => {
    expect(recoverPinnedTarget(pin, [...targets], threshold)).toEqual({
      targetId,
      method,
      confidence,
    });
  });

  test('returns null when no target reaches the threshold', () => {
    expect(recoverPinnedTarget(pin, [])).toBeNull();
    expect(recoverPinnedTarget(pin, [unrelated])).toBeNull();
    expect(recoverPinnedTarget(pin, [byTitle])).toBeNull();
  });

  test('non-page types get penalized', () => {
    const pageTarget = makeTarget({
      targetId: 't2',
      url: 'https://example.com',
      title: 'Example',
      type: 'page',
    });
    const workerTarget = makeTarget({
      targetId: 't3',
      url: 'https://example.com',
      title: 'Example',
      type: 'service_worker',
    });

    // Worker alone should still match but with lower confidence
    const workerResult = recoverPinnedTarget(pin, [workerTarget]);
    expect(workerResult).not.toBeNull();
    expect(workerResult!.confidence).toBeLessThan(0.9);

    // Page should win over worker when both present
    const result = recoverPinnedTarget(pin, [workerTarget, pageTarget]);
    expect(result).not.toBeNull();
    expect(result!.targetId).toBe('t2');
  });

  test('same origin partial URL match scores above zero', () => {
    const pin = createTargetFingerprint('t1', 'https://example.com/page1', 'Page 1');
    const targets = [
      makeTarget({ targetId: 't2', url: 'https://example.com/page2', title: 'Page 2' }),
    ];
    // Same origin (0.3) but below default threshold (0.4), so null with default threshold
    const resultDefault = recoverPinnedTarget(pin, targets);
    expect(resultDefault).toBeNull();
    // But with a lower threshold it matches
    const result = recoverPinnedTarget(pin, targets, 0.2);
    expect(result).not.toBeNull();
    expect(result!.method).toBe('best_guess');
    expect(result!.confidence).toBeGreaterThanOrEqual(0.3);
  });
});
