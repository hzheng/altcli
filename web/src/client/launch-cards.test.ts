import { expect, test } from 'vitest';
import type { LaunchInstance } from '../contracts/launches';
import { launchCards } from './launch-cards';

test('a removed or recreated session has one card, including after an intermediate launch closes', () => {
  const original = { id: 'original', sessionName: 'agent', status: 'running' } as LaunchInstance;
  const removed: LaunchInstance = {
    ...original, id: 'removed', recreates: { launchId: original.id, digest: 'original' },
    closed: { cleanupId: 'cleanup', at: 'now' },
    cleanup: { requestId: 'cleanup', status: 'done', digest: 'removed', acknowledgedAt: 'now', deadSession: { name: 'agent', action: 'recreate' } },
  };
  expect(launchCards([original, removed])).toEqual([{ item: removed, previous: [original] }]);

  const consumed = { ...removed, closed: { recoveryId: 'recreated', at: 'later' } };
  const fresh = { ...original, id: 'fresh', recreates: { launchId: consumed.id, digest: 'removed' } };
  const sameName = { ...original, id: 'unrelated' };
  expect(launchCards([fresh, sameName, original, consumed])).toEqual([
    { item: fresh, previous: [consumed, original] }, { item: sameName, previous: [] },
  ]);
});
