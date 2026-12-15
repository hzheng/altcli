'use client';
import { CommandButton, CommandForm } from './CommandActivity';
import { useEffect, useState } from 'react';
import type { Project, WorktreeCreation, WorktreePreview } from '../contracts/projects';
import { api, HttpError } from '../client/api';
import { useRemembered } from '../client/memory';
import { useTildify } from '../client/home';

/** Explicit setup only; no effects create worktrees, bind agents, or start runs. */
export function CreateWorktree({ project, token, disabled, onChanged, onLaunch, viewEpoch = 0 }: {
  project: Project; token: string; disabled: boolean; onChanged: (notice: string) => Promise<void>;
  /** Increases whenever the view changes; hiding the form revokes its confirmation but keeps its inputs. */
  viewEpoch?: number; onLaunch?: (path: string) => void;
}) {
  const tilde = useTildify();
  const sources = project.worktrees.filter((w) => w.identity && w.head && !w.error);
  // Ordinary inputs are remembered per project in page memory; previews and confirmations are not.
  const [open, setOpen] = useRemembered(`create:${project.id}:open`, false); const [sourceId, setSourceId] = useRemembered(`create:${project.id}:source`, sources[0]?.id ?? '');
  const [branch, setBranch] = useRemembered(`create:${project.id}:branch`, ''); const [preview, setPreview] = useState<WorktreePreview | null>(null);
  const [confirmed, setConfirmed] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [readyPath, setReadyPath] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState<string | null>(null);
  const source = project.worktrees.find((w) => w.id === sourceId);
  const sourceKey = JSON.stringify([source?.identity, source?.head, source?.branch, source?.error]);
  useEffect(() => { setPreview(null); setConfirmed(false); }, [sourceKey]);
  useEffect(() => { setConfirmed(false); }, [viewEpoch]);
  const currentPreview = preview && preview.sourceWorktreeId === sourceId && preview.branch === branch && source?.head === preview.sourceHead && source.branch === preview.sourceBranch;
  const held = [...project.creations, ...(project.removals ?? [])].some((op) => ['applying', 'uncertain'].includes(op.status));
  const blocked = disabled || busy || held || !!uncertain;
  const invalidate = () => { setPreview(null); setConfirmed(false); setError(''); };
  async function inspect() {
    setBusy(true); invalidate();
    try { setPreview(await api<WorktreePreview>(token, 'projects/worktrees/preview', { body: { projectId: project.id, sourceWorktreeId: sourceId, branch } })); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Could not preview creation.'); }
    finally { setBusy(false); }
  }
  async function create() {
    if (!preview || !currentPreview || !confirmed || blocked) return;
    setBusy(true); setError(''); setConfirmed(false);
    try {
      const operation = await api<WorktreeCreation>(token, 'projects/worktrees', { body: { ...preview, confirm: true } });
      await onChanged(operation.message);
      if (operation.status === 'ready') { setReadyPath(operation.input.path); setOpen(false); setBranch(''); setPreview(null); }
      else { setError(operation.message); if (operation.status === 'applying' || operation.status === 'uncertain') setUncertain(preview.requestId); }
    } catch (caught) {
      if (!(caught instanceof HttpError) || caught.status >= 500) { setUncertain(preview.requestId); setError('Creation response is unknown. Recheck its result before doing anything else; do not resend.'); }
      else setError(caught.message);
    } finally { setBusy(false); }
  }
  async function reconcile(requestId: string) {
    setBusy(true); setError('');
    try {
      const result = await api<WorktreeCreation>(token, 'projects/worktrees/reconcile', { body: { requestId } });
      await onChanged(result.message);
      if (result.status === 'ready') setReadyPath(result.input.path);
      if (result.status === 'ready' || result.status === 'failed') { setUncertain(null); setPreview(null); setConfirmed(false); }
      else setError(result.message);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Inspection failed. No creation was retried.'); }
    finally { setBusy(false); }
  }
  const unresolved = project.creations.filter((op) => ['applying', 'uncertain'].includes(op.status));
  return <div className="create-worktree">
    {!open && <button type="button" className="quiet" disabled={blocked || !sources.length} onClick={() => setOpen(true)}><span aria-hidden="true">🌱 </span>Create task worktree</button>}
    {open && <CommandForm activityLabel="Preview worktree" className="worktree-form" aria-label="Create task worktree" onSubmit={() => inspect()}>
      <h3>Create task worktree</h3>
      <label>Starting checkout<select aria-label="Starting checkout" value={sourceId} disabled={blocked} onChange={(event) => { setSourceId(event.target.value); invalidate(); }}>
        {sources.map((w) => <option key={w.id} value={w.id}>{w.branch ?? 'detached HEAD'} · {tilde(w.path)}</option>)}
      </select></label>
      <label>New task branch<input aria-label="New task branch" value={branch} maxLength={150} required disabled={blocked} placeholder="feature/login-fix" onChange={(event) => { setBranch(event.target.value); invalidate(); }} /></label>
      <p className="fine">Creates a clean linked worktree from a committed baseline. Staged, unstaged, untracked and ignored source files are not copied. Agents and environments are not moved or installed.</p>
      <div className="row-tools"><button disabled={blocked || !source || !branch}>Preview worktree</button><button type="button" className="quiet" disabled={busy} onClick={() => { setOpen(false); invalidate(); }}>Cancel</button></div>
      {preview && <div className="notice worktree-preview">
        <p>Branch <span className="mono">{preview.branch}</span><br />Starting commit <span className="mono">{preview.sourceHead}</span><br />Destination <span className="mono">{preview.path}</span></p>
        {!currentPreview && <p>The starting checkout changed. Preview again before confirming.</p>}
        <label className="readiness"><input type="checkbox" aria-label="Confirm worktree creation" checked={confirmed && !!currentPreview} disabled={blocked || !currentPreview} onChange={(event) => setConfirmed(event.target.checked)} />I confirm this new branch, starting commit and destination. No existing checkout will be switched.</label>
        <CommandButton type="button" className="primary" disabled={blocked || !currentPreview || !confirmed} onClick={() => create()}>Create confirmed worktree</CommandButton>
      </div>}
    </CommandForm>}
    {unresolved.map((op) => <div className="notice" data-operation="creation" id={`operation-${op.input.requestId}`} tabIndex={-1} key={op.input.requestId}>
      <strong>Worktree creation {op.status}</strong><p>{tilde(op.message)}</p><p className="mono">{tilde(op.input.path)}</p>
      <CommandButton type="button" disabled={busy || op.status === 'applying'} onClick={() => reconcile(op.input.requestId)}>Inspect creation result</CommandButton>
    </div>)}
    {uncertain && !unresolved.some((op) => op.input.requestId === uncertain) && <div className="notice">Creation {uncertain} needs inspection.
      <CommandButton type="button" disabled={busy} onClick={() => reconcile(uncertain)}>Inspect creation result</CommandButton></div>}
    {onLaunch && readyPath && project.worktrees.some(tree => tree.path === readyPath && tree.identity && !tree.error) && <button type="button" disabled={disabled} onClick={() => onLaunch(readyPath)}>Launch agents here</button>}
    {error && <p role="alert" className="notice error">{error}</p>}
  </div>;
}
