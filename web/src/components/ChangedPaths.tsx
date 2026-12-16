import type { WorkspaceGit } from '../contracts/implementation';

/** The host may limit the displayed sample. Keep its full count and rename information. */
export function ChangedPaths({ git, label }: { git: WorkspaceGit; label: string }) {
  return <details className="changed-paths"><summary>{git.changeCount} changed {git.changeCount === 1 ? 'path' : 'paths'}</summary>
    <ul aria-label={label}>{git.changes.map((change) => <li key={change.path}>
      <span>{change.status === '??' ? 'Untracked' : ['DD','AU','UD','UA','DU','AA','UU'].includes(change.status) ? 'Unmerged' : [change.status[0] !== ' ' && 'Staged', change.status[1] !== ' ' && 'Unstaged'].filter(Boolean).join(' + ')}</span>
      <code>{change.originalPath ? `${change.originalPath} → ${change.path}` : change.path}</code>
    </li>)}</ul>
    {git.changeCount > git.changes.length && <p>Showing {git.changes.length} of {git.changeCount} changed paths. Inspect the full list locally with <code>git status</code>.</p>}
  </details>;
}
