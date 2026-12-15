import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { AdapterMode, SessionRegistration } from '../contracts/api.ts';
import type { Workspace, WorkspaceDiscovery } from '../contracts/workflow.ts';
import { messageOf } from '../core/errors.ts';
import { groupWorkspaces, type DirectoryInspection } from '../core/workspaces.ts';
import type { ListedPane, TerminalAdapter } from './adapters/terminal.ts';
import { currentBranch, resolveWorktree, worktreeFingerprint } from './worktree.ts';
import { branchState, squashCandidate, stageRelayEligibility, taskBaseline } from './commit-handoff.ts';

export function liveLaunchSessionIds(workspaces: Workspace[], origins: Pick<SessionRegistration, 'repository' | 'identity'>[]): string[] {
  const ids = new Set<string>();
  for (const workspace of workspaces) for (const { session, observable, identity } of workspace.agents) {
    if (!observable || !session || session.repository !== workspace.worktree.root || !isDeepStrictEqual(identity, session.identity)) continue;
    if (origins.some(origin => origin.repository === session.repository && isDeepStrictEqual(origin.identity, identity))) ids.add(session.id);
  }
  return [...ids];
}
/** Simulated checkouts: the demo project sits on its integration branch, every other directory on a task branch at its baseline. */
const mockBranch = (cwd: string) => cwd === '/demo/project' ? 'main' : `task/${cwd.split('/').filter(Boolean).pop() ?? 'work'}`;
/** Simulated checkouts live under /demo; every other path, such as a test's temporary repository, is read with Git even in mock mode. */
export const mockCheckout = (root: string) => root.startsWith('/demo/') ? { branch: mockBranch(root), head: 'a'.repeat(40), primary: 'main' } : null;
/** Read-only inspection of one pane directory. Mock panes have no filesystem: each directory is its own worktree on "main". */
async function inspect(cwd: string, mode: AdapterMode): Promise<DirectoryInspection> {
  if (mode === 'mock') return { cwd, worktree: { root: cwd, gitDir: `${cwd}/.git`, indexPath: `${cwd}/.git/index` }, branch: mockBranch(cwd) };
  try {
    const canonical = await realpath(cwd);
    const worktree = await resolveWorktree(canonical);
    return { cwd: canonical, worktree, branch: worktree ? await currentBranch(canonical) : null };
  } catch (error) { return { error: messageOf(error) }; }
}
/** Workspace cards from every live pane on the configured tmux server, detached sessions included. Reads tmux, the
 * filesystem and Git; writes nothing and registers nothing. A stale card is never a live session. */
export async function discoverWorkspaces(adapter: TerminalAdapter, mode: AdapterMode, sessions: SessionRegistration[], integrationBranches: string[] = []): Promise<WorkspaceDiscovery & { directories: Workspace[]; panes: ListedPane[] }> {
  const discoveredAt = new Date().toISOString();
  let panes: ListedPane[];
  try { panes = await adapter.listPanes(); } catch (error) { return { workspaces: [], skipped: [], directories: [], panes: [], error: messageOf(error), discoveredAt }; }
  const inspections = new Map<string, DirectoryInspection>();
  await Promise.all([...new Set(panes.map((p) => p.cwd))].map(async (cwd) => { inspections.set(cwd, await inspect(cwd, mode)); }));
  const result = groupWorkspaces(panes, inspections, sessions);
  await Promise.all(result.workspaces.map(async (workspace) => {
    if (mode === 'mock') {
      const branch = mockBranch(workspace.cwd); const head = 'a'.repeat(40);
      workspace.git = { branch, primary: 'main', head, clean: true, changes: [], changeCount: 0, integration: branch === 'main', taskBase: branch === 'main' ? null : head,
        squashLast: null, stageRelay: stageRelayEligibility(branch, 'main', integrationBranches) }; return;
    }
    try {
      // Read before the status: a later edit can then only make the confirmed fingerprint stale and refused, never newer than the display.
      const fingerprint = await worktreeFingerprint(workspace.worktree.root).catch(() => undefined);
      const state = await branchState(workspace.worktree.root);
      const policy = await taskBaseline(workspace.worktree.root, state, integrationBranches);
      const squashLast = await squashCandidate(workspace.worktree.root, state, policy).then(candidate => candidate ?? null).catch(() => undefined);
      workspace.git = { ...state, ...policy, squashLast, ...(!state.clean && fingerprint ? { fingerprint } : {}),
        stageRelay: stageRelayEligibility(state.branch, state.primary, integrationBranches) };
    }
    catch (error) { workspace.gitError = messageOf(error); }
  }));
  return { ...result, panes: panes.map(p => { const directory=inspections.get(p.cwd); return directory && "cwd" in directory ? {...p,cwd:directory.cwd} : p; }), error: null, discoveredAt };
}
