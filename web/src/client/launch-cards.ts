import type { LaunchInstance } from '../contracts/launches.ts';
import { removedSessionName } from '../core/session-names.ts';

/** One card per replacement chain in a worktree. Names can be reused by unrelated launches. */
export function launchCards(launches: LaunchInstance[]) {
  const byId = new Map(launches.map(item => [item.id, item]));
  const children = new Map<string, number>();
  for (const { recreates } of launches) {
    if (recreates) children.set(recreates.launchId, (children.get(recreates.launchId) ?? 0) + 1);
  }
  const historical = new Set<string>();
  const cards = launches.filter(item => !item.closed || removedSessionName(item)).map(item => {
    const previous: LaunchInstance[] = [];
    const seen = new Set([item.id]);
    let parentId = item.recreates?.launchId;
    while (parentId && children.get(parentId) === 1) {
      const parent = byId.get(parentId);
      if (!parent) break;
      if (seen.has(parent.id)) return { item, previous: [] };
      seen.add(parent.id);
      previous.push(parent);
      parentId = parent.recreates?.launchId;
    }
    for (const parent of previous) historical.add(parent.id);
    return { item, previous };
  });
  return cards.filter(({ item }) => !historical.has(item.id));
}
