'use client';
import { useId, useRef, useState } from 'react';
import { api } from '../client/api';
import { useTildify } from '../client/home';
import type { CliInstallation, CliName, CliUpgrade, CliUse, UpgradePreview } from '../contracts/cli-defaults';
import type { AgentRecovery } from '../contracts/launches';
import type { Project } from '../contracts/projects';
import { CommandButton } from './CommandActivity';
import { BackgroundQualification } from './BackgroundQualification';
import { Relaunch } from './Relaunch';
import type { Override } from './Holds';

export const cliNames: Record<CliName,string> = {codex:'Codex',claude:'Claude Code',agy:'Antigravity CLI'};
const layouts: Record<UpgradePreview['layout'],string> = {'homebrew-cask':'Homebrew cask','claude-native':'Native installer'};
type Inspection = {operation: CliUpgrade; groupAlive:boolean|null; matchingProcess:boolean|null; target:string|null; digest:string};
type Located = CliUse & {branch:string|null; checkout:string|null};
type Group = {key:string; title:string; uses:Located[]};
/** Sessions grouped under the project of their checkout: a managed launch's worktree, or a registered pane's recorded repository.
 * A checkout outside every registered project is its own group. Only sessions with no recorded location (Helper, Background) are
 * other sessions, listed last. */
function byProject(uses: CliUse[], projects: Project[]): Group[] {
  const groups = new Map<string,Group>();
  for (const use of uses) {
    const d = use.destination;
    let key = 'other', title = 'Other sessions', branch: string|null = null, checkout: string|null = null;
    if (d?.surface === 'launch') {
      const project = projects.find(p => p.id === d.projectId);
      const tree = project?.worktrees.find(w => w.id === d.worktreeId) ?? projects.flatMap(p => p.worktrees).find(w => w.path === d.repository);
      key = 'project:' + d.projectId; title = project?.name ?? d.repository; branch = tree?.branch ?? null; checkout = d.repository;
    } else if (use.repository) {
      const root = use.repository, project = projects.find(p => p.worktrees.some(w => w.path === root));
      key = project ? 'project:' + project.id : 'checkout:' + root; title = project?.name ?? root;
      branch = project?.worktrees.find(w => w.path === root)?.branch ?? null; checkout = root;
    }
    const group = groups.get(key) ?? {key, title, uses: []};
    group.uses.push({...use, branch, checkout}); groups.set(key, group);
  }
  for (const group of groups.values()) group.uses.sort((a,b) => (a.branch ?? '').localeCompare(b.branch ?? '') || a.name.localeCompare(b.name));
  return [...groups.values()].sort((a,b) => Number(a.key === 'other') - Number(b.key === 'other') || a.title.localeCompare(b.title));
}
function Sessions({uses, projects, actions}: {uses: CliUse[]; projects: Project[];
  actions?: {token:string; enabled:boolean; overrideFor:(root:string)=>Override|null; reload:()=>Promise<void>; open:(dest:NonNullable<CliUse['destination']>)=>void}}) {
  const tilde = useTildify();
  return <>{byProject(uses, projects).map(group => <section className="cli-project" key={group.key} aria-label={tilde(group.title)}>
    <details open>
      <summary><h4><span className="cli-project-name" title={tilde(group.title)}>{tilde(group.title)}</span> <span className="cli-count">{group.uses.length}</span></h4></summary>
      <ul>{group.uses.map(u => <li className="cli-use" key={u.id}>
        <div className="cli-use-head"><strong>{u.name}</strong>
          {u.branch && <span className="branch-chip" title={u.checkout ? tilde(u.checkout) : undefined}>{u.branch}</span>}
          {!u.branch && u.checkout && <span className="fine">{tilde(u.checkout)}</span>}
          {u.busy && <span className="badge warning">Busy</span>}
          {actions && u.destination && <button type="button" className="quiet" onClick={()=>actions.open(u.destination!)}>Open {u.name}</button>}
          {actions && u.relaunch && u.destination?.surface==='launch' && <Relaunch token={actions.token} projectId={u.destination.projectId}
            launchId={u.destination.launchId} label={u.name} override={actions.overrideFor(u.destination.repository)} disabled={!actions.enabled||u.busy||!u.next} onChanged={actions.reload}/>}</div>
        {actions && <dl className="cli-paths"><dt>Launched with</dt><dd><code className="was">{u.recorded}</code></dd>
          {u.recorded!==u.next && <><dt>{u.installedDefault?'CLI default':'Current profile uses'}</dt><dd>{u.next ? <code className="next">{u.next}</code> : <span className="missing">unavailable</span>}</dd></>}</dl>}
      </li>)}</ul>
    </details>
  </section>)}</>;
}
const attention = (row: CliInstallation) => row.problem || row.latest?.status === 'uncertain' ? 'warn' : row.latest?.status === 'applying' ? 'busy' : null;
export function CliInstallations({rows, recoveries, projects, selected, onSelect, enabled, token, overrideFor, reload, onUpgrade, open}: {
  overrideFor:(root:string)=>Override|null;
  rows: CliInstallation[]; recoveries: AgentRecovery[]; projects: Project[]; selected: CliName; onSelect: (cli:CliName)=>void;
  enabled:boolean; token:string; reload:()=>Promise<void>; onUpgrade:(op:CliUpgrade)=>void; open:(dest:NonNullable<CliUse['destination']>)=>void;
}) {
  const id = useId(), dialog = useRef<HTMLDialogElement>(null);
  const [edit,setEdit] = useState<{cli:CliName;path:string;revision:number}|null>(null);
  const [upgrading,setUpgrading] = useState<CliName|null>(null);
  const [preview,setPreview] = useState<UpgradePreview|null>(null);
  const [inspection,setInspection] = useState<Inspection|null>(null);
  const [busy,setBusy] = useState(false), [error,setError] = useState('');
  /** Only a submitted confirmation keeps the dialog open; busy also covers the preview and the list refresh that follows it. */
  const [confirming,setConfirming] = useState(false);
  async function act(work:()=>Promise<void | CliUpgrade>) {
    setBusy(true); setError('');
    try {
      const op = await work();
      if (op) onUpgrade(op);
      if (op?.status !== 'applying') await reload();
    }
    catch (e) { setError(e instanceof Error ? e.message : 'Installation changed. Recheck and try again.'); }
    finally { setBusy(false); }
  }
  function save(cli:CliName,path:string|null,revision:number) {
    return act(async () => {
      await api(token,`cli-installations/${cli}`,{method:'PATCH',body:{executable:path,expectedRevision:revision}});
      setEdit(null);
    });
  }
  function dismiss() { dialog.current?.close(); setUpgrading(null); setPreview(null); setError(''); }
  /** The confirmation is modal: it opens before the preview arrives and shows a preview only while it is still open. */
  const begin = (cli:CliName) => act(async () => {
    setEdit(null); setPreview(null); setUpgrading(cli); dialog.current?.showModal();
    const next = await api<UpgradePreview>(token,`cli-installations/${cli}/upgrades/preview`,{method:'POST'});
    if (dialog.current?.open) setPreview(next);
  });
  const p = upgrading && preview?.cli===upgrading ? preview : null;
  // A session can be retired while an older installation list or upgrade preview is still on screen.
  const retired = new Set(recoveries.filter(r => r.intent==='stopped' && !r.pendingLaunchId).map(r=>r.launchId));
  const visible = (use:CliUse) => use.busy || use.destination?.surface!=='launch' || !retired.has(use.destination.launchId);
  const affected = p?.sessions.filter(visible) ?? [];
  const select = (cli:CliName) => { onSelect(cli); document.getElementById(`${id}-${cli}-tab`)?.focus(); };
  return <section className="panel" aria-label="CLI installations"><div className="section-heading"><h2>CLI installations</h2>
    <CommandButton type="button" disabled={busy} onClick={()=>act(async()=>{setEdit(null);setInspection(null);})}>Recheck</CommandButton></div>
    {error && !upgrading && <p role="alert">{error}</p>}
    {!!rows.length && <div className="cli-tabs" role="tablist" aria-label="CLI tools">
      {rows.map((row,i) => { const mark = attention(row), current = row.cli===selected;
        return <button type="button" role="tab" key={row.cli} id={`${id}-${row.cli}-tab`} aria-controls={`${id}-${row.cli}-panel`}
          aria-selected={current} tabIndex={current ? 0 : -1} onClick={()=>onSelect(row.cli)} onKeyDown={event => {
            const step = {ArrowLeft:-1, ArrowRight:1}[event.key], last = rows.length - 1;
            const to = event.key === 'Home' ? 0 : event.key === 'End' ? last : step ? (i + step + rows.length) % rows.length : null;
            if (to === null) return;
            event.preventDefault(); select(rows[to]!.cli);
          }}>
          {cliNames[row.cli]}
          {mark && <><span className={`cli-tab-mark ${mark}`} aria-hidden="true"/><span className="sr-only">{mark==='warn'?' · needs attention':' · upgrading'}</span></>}
        </button>; })}
    </div>}
    {rows.map(row => {
      const cli=row.cli, path=`cli-installations/${cli}/upgrades`, op=row.latest;
      const applying = op?.status === 'applying';
      const unchanged = op?.status==='done' && op.after?.target===op.preview.target && op.after.version===op.preview.version;
      const sessions = [...row.drift,...(row.currentSessions??[])].filter(visible);
      const inspecting=inspection?.operation.preview.requestId===op?.preview.requestId ? inspection : null;
      return <div role="tabpanel" key={cli} id={`${id}-${cli}-panel`} aria-labelledby={`${id}-${cli}-tab`} hidden={cli!==selected}>
        <section className="cli-installation" aria-label={cliNames[cli]}>
        <dl className="cli-facts">
          <dt>{row.default.path?'Configured launcher':'Host PATH'}</dt><dd><code>{row.default.path ?? row.launcher ?? cli}</code></dd>
          {row.resolved && <><dt>Resolved executable</dt><dd><code>{row.resolved}</code>{row.version && <span className="badge">{row.version}</span>}</dd></>}
        </dl>
        {row.problem && <p role="status" className="cli-problem">{row.problem}</p>}
        {cli==='codex' && <p className="fine">Automatic recovery requires the original executable and matching profile arguments, including <code>--no-daemon</code>.</p>}
        {row.qualified.background && <p className="fine">Background supports {row.qualified.background.join(' or ')} with built-in checks.</p>}
        {(cli==='claude' || cli==='codex') && cli===selected && <BackgroundQualification cli={cli} key={row.default.revision} token={token} enabled={enabled && !applying}/>}
        {edit?.cli===cli ? <div className="cli-edit"><label>Default launcher path<input value={edit.path} onChange={e=>setEdit({...edit,path:e.target.value})}/></label>
          <div className="row-tools"><CommandButton type="button" className="primary" disabled={!enabled||busy||!edit.path} onClick={()=>save(cli,edit.path,edit.revision)}>Save path</CommandButton>
          <button type="button" onClick={()=>setEdit(null)}>Cancel</button></div></div> :
          <div className="row-tools cli-actions">
            <button type="button" disabled={!enabled||busy} onClick={()=>setEdit({cli,path:row.default.path??row.launcher??'',revision:row.default.revision})}>Edit path</button>
            {row.default.path && <CommandButton type="button" disabled={!enabled||busy} onClick={()=>save(cli,null,row.default.revision)}>Use PATH</CommandButton>}
            {(row.upgrade.available || applying) && <CommandButton type="button" disabled={!enabled||busy||applying} aria-busy={applying || undefined}
              activityLabel={`Preview ${cliNames[cli]} upgrade`} onClick={()=>begin(cli)}>Upgrade…</CommandButton>}
          </div>}
        {op && <details key={op.preview.requestId} className={`cli-upgrade ${op.status}`}>
          <summary><strong>Update status</strong> · <span role="status">
            {applying ? <><span className="command-spinner" aria-hidden="true" /> Upgrade in progress</>
              : unchanged ? (op.preview.version==='simulated' ? 'Simulated upgrade' : `No upgrade needed · ${op.preview.version} unchanged`)
              : `Upgrade ${op.status}`}
          </span></summary>
          {(!unchanged || op.preview.version==='simulated') && !applying && <p>{op.message}</p>}
          <dl className="cli-paths"><dt>{unchanged?'Installed':'Before'}</dt><dd><code>{op.preview.target}</code> · {op.preview.version}</dd>
            {!unchanged && op.after && <><dt>After</dt><dd><code>{op.after.target}</code> · {op.after.version??'unknown version'}</dd></>}</dl>
          {op.outputTail && <div><h4 className="cli-section-title">Updater output</h4><pre>{op.outputTail}</pre></div>}
          {op.status==='uncertain' && <div className="row-tools"><CommandButton type="button" disabled={busy} onClick={()=>act(async()=>setInspection(await api<Inspection>(token,path+'/'+op.preview.requestId)))}>Inspect upgrade</CommandButton></div>}
          {op.status==='uncertain' && inspecting && <div><p>Updater group · {inspecting.groupAlive===null?'unknown':inspecting.groupAlive?'present':'gone'} · Launcher · {inspecting.target??'unavailable'}</p>
            <CommandButton type="button" disabled={!enabled||busy||!!inspecting.groupAlive} onClick={()=>act(async()=>{await api(token,path+'/'+op.preview.requestId,{body:{digest:inspecting.digest,confirm:true}});setInspection(null);})}>I verified settlement · release upgrade hold</CommandButton></div>}</details>}
        {!applying && !row.upgrade.available && <p className="fine">{row.upgrade.reason}</p>}
        {!!sessions.length && <div className="cli-drift"><h3 className="cli-section-title">Sessions <span className="cli-count">{sessions.length}</span></h3>
          <Sessions uses={sessions} projects={projects} actions={{token,enabled:enabled&&!busy&&!applying&&op?.status!=='uncertain',overrideFor,reload,open}}/></div>}
        </section>
      </div>;
    })}
    <dialog ref={dialog} className="cli-upgrade-dialog" aria-label={upgrading ? `Upgrade ${cliNames[upgrading]}` : 'Upgrade'}
      onCancel={e=>{if(confirming)e.preventDefault();else dismiss();}}>
      {upgrading && <>
        <h2>Upgrade {cliNames[upgrading]}</h2>
        {busy && !p && <p role="status"><span className="command-spinner" aria-hidden="true" /> Checking the installation…</p>}
        {error && <p role="alert" className="cli-problem">{error}</p>}
        {p && <>
          <dl className="cli-facts"><dt>Installation</dt><dd>{layouts[p.layout]}</dd><dt>Current version</dt><dd><span className="badge">{p.version}</span></dd>
            <dt>Target</dt><dd><code>{p.target}</code></dd></dl>
          <div><h3 className="cli-section-title">Command</h3><pre className="cli-command">{JSON.stringify(p.argv)}</pre></div>
          <ul className="cli-notes"><li>Running sessions keep their original executable.</li>
            {p.layout==='homebrew-cask' && <li>Homebrew may remove the previous version directory.{p.cli==='codex' && ' If Codex loses its recorded component, delivery requires a relaunch.'}</li>}
            {(p.cli==='claude' || p.cli==='codex') && <li>If the executable or qualified version changes, stop Background and preview it again before its next job.</li>}
            {p.cli==='codex' && <li>Review the profile and resume command in Relaunch after upgrading.</li>}</ul>
          <div><h3 className="cli-section-title">Affected sessions known to AltCLI <span className="cli-count">{affected.length}</span></h3>
            {affected.length ? <Sessions uses={affected} projects={projects}/> : <p className="fine">None</p>}</div>
          {p.blockers.map((b,i)=><p role="status" className="cli-problem" key={i}>{b}</p>)}
        </>}
        <div className="row-tools">
          {p && <CommandButton type="button" className="primary" disabled={!enabled||busy||!!p.blockers.length}
            activityLabel={`Confirm ${cliNames[p.cli]} upgrade`} onClick={()=>act(async()=>{
            setConfirming(true);
            try {
              const op = await api<CliUpgrade>(token,`cli-installations/${p.cli}/upgrades`,{body:{requestId:p.requestId,digest:p.digest,confirm:true}});
              dismiss();
              return op;
            }
            finally { setConfirming(false); }
          })}>Confirm upgrade</CommandButton>}
          {/* A preview runs nothing: it can be dismissed while it or the list refresh after it is pending. */}
          <button type="button" disabled={confirming} onClick={dismiss}>{p ? 'Cancel upgrade' : 'Close'}</button>
        </div>
      </>}
    </dialog>
  </section>;
}
