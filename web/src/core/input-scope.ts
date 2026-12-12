import type { ManualSession } from '../contracts/terminals.ts';
import type { WorktreeIdentity } from '../contracts/workflow.ts';

/** Null covers every checkout; an operation can cover several exact Git indexes. */
export type InputScopes = readonly string[] | null;
export const scopesFor = (tree: WorktreeIdentity | null | undefined): InputScopes => tree ? [tree.indexPath] : null;
export const scopesOverlap = (a: InputScopes, b: InputScopes): boolean => a === null || b === null || a.some(index => b.includes(index));
export const manualCovers = (manual: ManualSession, scopes: InputScopes): boolean => scopesOverlap(scopesFor(manual.scope), scopes);

/** Explain the actual scope, including an older server-wide keyboard period. */
export function manualInputSummary(sessions: ManualSession[]) {
  const roots = (live: boolean) => [...new Set(sessions.flatMap(s => s.live === live && s.scope ? [s.scope.root] : []))];
  const active = roots(true), stopped = roots(false).filter(root => !active.includes(root));
  const lines: string[] = [];
  if (active.length) lines.push(`Manual terminal input is still enabled for ${active.join(', ')}.`);
  if (stopped.length) lines.push(`Manual terminal input is off for ${stopped.join(', ')}.`);
  if (sessions.some(s => !s.scope)) lines.push(sessions.some(s => !s.scope && s.live)
    ? 'Manual terminal input is active and blocks automation for every worktree on this server.'
    : 'Manual terminal input from an earlier session blocks automation for every worktree on this server.');
  if (sessions.some(s => !s.live)) lines.push(sessions.some(s => !s.live && s.reason?.startsWith('Host restarted'))
    ? 'AltCLI restarted and still needs your review of earlier input.'
    : 'Review the earlier input before continuing.');
  const panes = [...new Set(sessions.flatMap(s => s.writers.flatMap(w => w.identity ? [w.identity.paneId] : [])))];
  if (panes.length) lines.push(`Recorded tmux pane${panes.length === 1 ? '' : 's'} ${panes.join(', ')}.`);
  return lines.join(' ');
}
