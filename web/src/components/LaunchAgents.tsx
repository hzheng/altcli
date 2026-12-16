'use client';
import { ExecutableSourceLabel } from './ExecutableSourceLabel';
import { CommandButton } from './CommandActivity';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SessionRegistration } from '../contracts/api';
import type { AgentRecovery, FileReadDiagnostic, LaunchBatch, LaunchInstance, LaunchPreview, LaunchProfile, LaunchSessionRename } from '../contracts/launches';
import type { Workspace, WorkspaceAgent } from '../contracts/workflow';
import type { ProjectWorktree } from '../contracts/projects';
import { api, HttpError } from '../client/api';
import { launchCards } from '../client/launch-cards';
import { useTildify } from '../client/home';
import { isDirectCodexProfile, lacksCodexNoDaemon, usesCodexCodeModeHost } from '../core/policy';
import { isTmuxAgentName, removedSessionName, resumableAfterStop, TMUX_AGENT_NAME_HINT } from '../core/session-names';
import type { ConsoleAgentLink } from './Workspaces';
import { LaunchCleanup } from './LaunchCleanup';
import { Relaunch } from './Relaunch';
import { prepared, useLatest, useMounted, useOverride, type Override } from './Holds';
/** Only agent profiles launch worktree agents; Helper and Background assistant profiles never do. */
const agentProfiles = (all: LaunchProfile[]) => all.filter(p => p.purpose === 'agent');
export function LaunchAgents({onProfiles,token,projectId,tree,workspace,sessions,enabled,inputEnabled,override,onChanged,viewEpoch=0,requested=0,reveal,consoleLink,busy:outerBusy=false,children}:{onProfiles:()=>void;token:string;projectId:string;tree:ProjectWorktree;workspace?:Workspace;sessions:SessionRegistration[];enabled:boolean;inputEnabled:boolean;override:Override|null;onChanged:(notice:string)=>Promise<void>;viewEpoch?:number;requested?:number;consoleLink:ConsoleAgentLink;reveal?:{launchId:string;nonce:number};busy?:boolean;children:(rowActions:(agent:WorkspaceAgent)=>ReactNode)=>ReactNode}) {
  const [open,setOpen]=useState(false),[profiles,setProfiles]=useState<LaunchProfile[]>([]),[agents,setAgents]=useState<{profileId:string}[]>([]),[preview,setPreview]=useState<LaunchPreview|null>(null),[batches,setBatches]=useState<LaunchBatch[]>([]);
  const [recoveries,setRecoveries]=useState<AgentRecovery[]>([]),[selectedId,setSelectedId]=useState<string|null>(null);
  const [release,setRelease]=useState<string|null>(null);
  const [missing,setMissing]=useState<string[]>([]),[recreating,setRecreating]=useState<string[]|null>(null);
  // Manual input holds launches; one acknowledgement stops and records it before the preview and again before launching.
  const proceed=useOverride(override,'this launch'),held=!proceed.ok,epoch=useLatest(viewEpoch),mounted=useMounted();
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[unknown,setUnknown]=useState<string|null>(null),[inspectId,setInspectId]=useState<string|null>(null),[note,setNote]=useState('');
  const [inspections,setInspections]=useState<Record<string,{state:'checking'|'reading'|'done'|'error';message:string}>>({});
  const form=useRef<HTMLElement>(null),scrolledRequest=useRef(0),tilde=useTildify();
  const sessionOf=(item:LaunchInstance)=>sessions.find(s=>s.repository===item.worktree.root&&item.identity&&
    s.identity.socketPath===item.identity.socketPath&&s.identity.serverPid===item.identity.serverPid&&s.identity.serverStarted===item.identity.serverStarted&&
    s.identity.paneId===item.identity.paneId&&s.identity.panePid===item.identity.panePid);
  const labelOf=(item:LaunchInstance)=>removedSessionName(item)??sessionOf(item)?.label??item.sessionName;
  const refresh=async()=>{setMissing([]);setBatches(await api<LaunchBatch[]>(token,'launches'));setRecoveries(await api<AgentRecovery[]>(token,'recovery/run'));setMissing(await api<string[]>(token,'launches/missing'));};
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  useEffect(() => {
    if (!requested) return;
    setOpen(true); setRecreating(null); setSelectedId(null); setPreview(null);
  }, [requested]);
  useEffect(() => {
    if (!open || recreating) return;
    const controller = new AbortController();
    setLoadingProfiles(true); setProfiles([]); setError('');
    void api<LaunchProfile[]>(token, 'launch-profiles', {signal: controller.signal}).then(all => {
      if (controller.signal.aborted) return;
      const available = agentProfiles(all);
      setProfiles(available);
      setAgents(rows => rows.map(a => available.some(p => p.enabled && p.id === a.profileId) ? a : {profileId: ''}));
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingProfiles(false); });
    return () => controller.abort();
  }, [open, recreating, requested, token]);
  // The explicit launch shortcut selects Agents before scrolling to its form.
  useEffect(()=>{if(open&&requested&&requested!==scrolledRequest.current){form.current?.focus({preventScroll:true});form.current?.scrollIntoView({block:'start'});scrolledRequest.current=requested;}},[open,requested]);
  useEffect(()=>{setPreview(null);setRelease(null);},[viewEpoch,tree.head,tree.branch,enabled,held]);
  useEffect(()=>{void refresh().catch(e=>setError(e.message));},[token,viewEpoch]);
  async function act(work:()=>Promise<void>){if(busy)return;setBusy(true);setError('');try{await work();}catch(e){setError(e instanceof Error?e.message:'Request failed.');}finally{setBusy(false);}}
  // A refused decision bound to a record digest reloads the records, so the next confirmation covers their current state.
  async function decide(request:()=>Promise<unknown>){try{await request();}catch(e){await refresh().catch(()=>{});throw e;}}
  async function checkFileRead(item: LaunchInstance) {
    await act(async () => {
      setInspections(previous => ({ ...previous, [item.id]: { state: 'reading', message: `Testing file access with ${tilde(item.executable)}…` } }));
      try {
        const result = await api<FileReadDiagnostic>(token, `launches/${item.id}/file-read`, { body: {} });
        const message = result.status === 'verified' ? `Verified SHA-256 ${result.digest}`
          : `${result.status === 'timeout' ? 'File read timed out' : 'File read failed'}. ${result.detail}`;
        setInspections(previous => ({ ...previous, [item.id]: { state: result.status === 'verified' ? 'done' : 'error', message: `${tilde(result.executable)} — ${message}` } }));
      } catch (e) {
        setInspections(previous => ({ ...previous, [item.id]: { state: 'error', message: e instanceof Error ? e.message : 'File-read check failed.' } }));
      }
    });
  }
  async function inspect(item:LaunchInstance){await act(async()=>{
    setInspections(previous=>({...previous,[item.id]:{state:'checking',message:'Checking launch status…'}}));
    let result:LaunchInstance;
    try{result=await api<LaunchInstance>(token,`launches/${item.id}/inspect`,{body:{}});}
    catch(e){setInspections(previous=>({...previous,[item.id]:{state:'error',message:`Could not check launch status: ${e instanceof Error?e.message:'Request failed.'}`}}));return;}
    setBatches(previous=>previous.map(batch=>({...batch,items:batch.items.map(saved=>saved.id===result.id?result:saved)})));
    const unchanged=result.status===item.status&&result.message===item.message&&!result.closed;
    const message=`Checked at ${new Date().toLocaleTimeString()} — ${result.status}${unchanged?' (unchanged)':''}. ${result.message}`;
    setInspections(previous=>({...previous,[item.id]:{state:'done',message}}));
    await refresh();
    await onChanged(`${labelOf(item)}: ${message}`);
  });}
  const launches=batches.flatMap(b=>b.items).filter(i=>i.worktreeId===tree.id);
  const records=recoveries.filter(r=>r.worktreeId===tree.id);
  const cards=launchCards(launches).map(card=>{
    const {item,previous}=card;
    // A replacement that never started may still have its recovery actions bound to the previous launch.
    const record=records.find(r=>r.launchId===item.id||r.pendingLaunchId===item.id)??records.find(r=>!r.pendingLaunchId&&previous.some(p=>p.id===r.launchId));
    const target=previous.find(p=>p.id===record?.launchId)??item;
    const isMissing=missing.includes(target.id),isStopped=record?.intent==='stopped';
    const needsAttention=isMissing||item.cleanup?.status==='uncertain'||(!isStopped&&(
      ['exited','uncertain','failed'].includes(item.status)||record?.status==='needs-inspection'||record?.status==='conversation-mismatch'||record?.code==='awaiting-provider'));
    const inRecovery=isStopped||needsAttention||record?.pendingLaunchId===item.id||record?.status==='awaiting-provider'||!!removedSessionName(item);
    return {...card,record,target,isMissing,isStopped,needsAttention,inRecovery};
  });
  const items=cards.map(card=>card.item);
  function previewRecreation(item:LaunchInstance,conversationId?:string) {
    return act(async()=>{
      const currentEpoch=epoch.current;
      setRecreating([item.id]);setSelectedId(conversationId??null);setOpen(true);setPreview(null);
      if(override?.lines.length){requestAnimationFrame(()=>form.current?.focus());return;}
      setInspections(previous=>({...previous,[item.id]:{state:'checking',message:conversationId?'Checking the saved conversation…':'Checking whether this session can be recreated…'}}));
      try {
        const result=await api<LaunchPreview>(token,'launches/preview',{body:{projectId,recreateLaunchIds:[item.id],...(conversationId?{resume:true,conversationIds:{[item.id]:conversationId}}:{})}});
        if(!mounted.current||currentEpoch!==epoch.current)return;
        setPreview(result);setInspections(previous=>({...previous,[item.id]:{state:result.blockers.length?'error':'done',message:result.blockers.join(' ')||`${conversationId?'Resume':'Recreation'} preview for ${result.items[0]!.sessionName} is ready.`}}));
        requestAnimationFrame(()=>form.current?.focus());
      } catch(e) {
        if(!mounted.current||currentEpoch!==epoch.current)return;
        setOpen(false);setSelectedId(null);setRecreating(null);
        setInspections(previous=>({...previous,[item.id]:{state:'error',message:e instanceof Error?e.message:'Could not preview this launch.'}}));
      }
    });
  }
  function rowActions(agent:WorkspaceAgent) {
    if(!agent.dead)return null;
    const matches=launches.filter(i=>!i.closed && i.identity && i.identity.paneId===agent.identity.paneId && i.identity.panePid===agent.identity.panePid &&
      i.identity.serverPid===agent.identity.serverPid && i.identity.serverStarted===agent.identity.serverStarted && i.identity.socketPath===agent.identity.socketPath);
    if(matches.length!==1 || matches[0]?.adopted)return null;
    const item=matches[0]!,name=agent.location.slice(0,agent.location.lastIndexOf(':'));
    return <div className="row-tools"><LaunchCleanup key={item.id} token={token} item={item} label={name} deadSessionName={name}
      enabled={inputEnabled&&!busy&&!outerBusy} recreateEnabled={enabled&&!unknown&&!tree.error} viewEpoch={viewEpoch}
      onChanged={async result=>{
        if(result && removedSessionName(result) && mounted.current && epoch.current===viewEpoch)await previewRecreation(result);
        await refresh();await onChanged('Cleanup result recorded.');
      }}/></div>;
  }
  const displayed=new Set(cards.flatMap(({item,previous})=>[item.id,...previous.map(p=>p.id)]));
  const stopped=records.filter(r=>r.intent==='stopped'&&!displayed.has(r.launchId));
  const recoveryCards=cards.filter(card=>card.inRecovery),statusCards=cards.filter(card=>!card.inRecovery);
  const recoveryCount=recoveryCards.length+stopped.length;
  const revealedCard=cards.find(({item,previous})=>item.id===reveal?.launchId||previous.some(p=>p.id===reveal?.launchId));
  const revealedId=revealedCard||stopped.some(r=>r.launchId===reveal?.launchId)?reveal?.launchId:undefined;
  useEffect(()=>{
    if(!revealedId)return;
    const entry=document.getElementById(`launch-card-${revealedId}`);
    for(let history=entry?.closest<HTMLDetailsElement>('details.launch-history');history;history=history.parentElement?.closest<HTMLDetailsElement>('details.launch-history'))
      history.open=true;
    entry?.focus();
  },[revealedId,revealedCard?.inRecovery,reveal?.nonce]);
  const runningRecords=records.filter(r=>r.intent==='running');
  const restoredCount=runningRecords.filter(r=>r.status==='reused'||r.status==='restored').length;
  const missingItems=items.filter(i=>missing.includes(i.id));
  const recoveryPreview=preview?.items.some(i=>i.recreates)??false;
  function renderCard({item,previous,record,target,isMissing,isStopped,needsAttention}: (typeof cards)[number]){
      const history=previous.length>0&&<details className="launch-history"><summary>Previous launches ({previous.length})</summary>
        {previous.map(p=>{
          const past=records.find(r=>r.launchId===p.id),stop=past?.stoppedBy;
          const status=p.cleanup?.status==='done'?'Session removed':stop?`Stopped by ${stop.kind}`:p.closed?'Replaced':'Earlier launch';
          const at=p.closed?.at??stop?.at??p.updatedAt;
          return <p key={p.id} id={`launch-card-${p.id}`} tabIndex={-1}>{p.sessionName} · {status} · {new Date(at).toLocaleString()}
            {past?.conversationId&&` · Last observed conversation ${past.conversationId.slice(0,8)}…`}</p>;
        })}</details>;
      const removedName=removedSessionName(item);
      const inspection=inspections[item.id];
      if(removedName)return <div className="launch-card" key={item.id} id={`launch-card-${item.id}`} tabIndex={-1} role="group" aria-label={`Launch ${removedName}`}><strong>{removedName} · session removed</strong><p>A fresh agent can use this name.</p>
        <CommandButton type="button" disabled={!enabled||busy||outerBusy||!!unknown||!!tree.error} onClick={()=>previewRecreation(item)}>Recreate {removedName}…</CommandButton>
        {inspection&&<p role={inspection.state==='error'?'alert':'status'}>{inspection.message}</p>}{history}</div>;
      const resumeCheck=target.id===item.id?undefined:inspections[target.id];
      const pending=record?.pendingLaunchId===item.id;
      const canReconcile=!item.adopted&&!item.cleanup&&(pending||!['running','reconciled','failed','applying'].includes(item.status));
      const session = sessionOf(item);
      const label = session?.label ?? item.sessionName;
      const agent = session && workspace?.agents.find(a => a.session?.id === session.id);
      const tmuxName = agent ? agent.location.slice(0, agent.location.lastIndexOf(':')) : item.sessionName;
      const warning=needsAttention||inspection?.state==='error';
      return <div className={`launch-card${warning?' needs-attention':''}`} key={item.id} id={`launch-card-${item.id}`} tabIndex={-1} role="group" aria-label={`Launch ${label}`}><strong>{label} · {isStopped?'stopped':isMissing?'tmux session missing':`last observed: ${item.status}`}</strong>
      {consoleLink(tree, agent?.session ?? { launchId: item.id })}
      {warning&&<span className="badge warning">Needs attention</span>}
      {record&&<div className="fine"><p>{record.status} · {record.detail}</p>
        <p>Last verified name {record.sessionName} ({record.nameSource}, {new Date(record.nameAt).toLocaleString()}). {record.lastActivity&&`Last observed ${record.lastActivity.state} at ${new Date(record.lastActivity.at).toLocaleString()}.`}
          {record.lastExit&&` Exit status ${record.lastExit.status??'unknown'}, signal ${record.lastExit.signal??'unknown'}${record.lastExit.at?' at '+new Date(record.lastExit.at).toLocaleString():''}.`}</p>
        {record.conversationId&&<p>{!isStopped&&!isMissing&&record.conversation==='verified'?'Current conversation':'Last observed conversation'} {record.conversationId.slice(0,8)}…{!isStopped&&!isMissing&&` · ${record.conversation}`}</p>}
        {(record.intent==='running'&&!record.pendingLaunchId&&isMissing||resumableAfterStop(target,record))&&record.history.map(h=><CommandButton type="button" disabled={!enabled||busy||outerBusy||!!unknown||!!tree.error} key={h.id} onClick={()=>previewRecreation(target,h.id)}>
          Resume saved conversation {h.id.slice(0,8)}… · {new Date(h.at).toLocaleString()}</CommandButton>)}
        {pending&&record.status==='conversation-mismatch'&&<CommandButton type="button" disabled={!enabled||busy} onClick={()=>act(async()=>{
          await decide(()=>api(token,`recovery/${record.agentId}/adopt`,{body:{confirm:true,expectedDigest:record.stateDigest,conversationId:record.conversationId}}));await refresh();
        })}>Adopt observed conversation {record.conversationId?.slice(0,8)}</CommandButton>}
      </div>}
      {label!==tmuxName&&<div className="row-tools"><span className="fine">tmux session: {tmuxName}</span>
        {agent && !item.adopted && !item.cleanup && (isTmuxAgentName(label) ? <CommandButton type="button" className="quiet" disabled={!agent.eligible || !inputEnabled || busy || outerBusy}
          onClick={() => act(async () => {
            const body: LaunchSessionRename = { expectedSessionName: tmuxName, label };
            await api<LaunchInstance>(token, `launches/${item.id}/rename`, { body });
            await refresh();
            await onChanged(`Renamed tmux session “${tmuxName}” to “${label}”.`);
          })}>Rename tmux to {label}</CommandButton> : <span className="fine">{TMUX_AGENT_NAME_HINT}</span>)}
      </div>}{(!(isMissing||isStopped)||item.status!=='running')&&<p>{tilde(item.message)}</p>}<div className="row-tools launch-actions">
      <CommandButton type="button" disabled={busy} onClick={()=>inspect(item)}>{inspection?.state==='checking'?'Checking…':'Refresh launch status'}</CommandButton>
      {item.status==='running'&&!item.cleanup&&!isMissing&&!isStopped&&record?.launchId===item.id&&!record.pendingLaunchId&&
        <Relaunch token={token} projectId={projectId} launchId={item.id} label={label} override={override} disabled={!enabled||!inputEnabled||busy||outerBusy||!!unknown||!!tree.error}
          onChanged={async()=>{await refresh();await onChanged('Relaunch status refreshed.');}}/>}
      {usesCodexCodeModeHost(item)&&<CommandButton type="button" disabled={!enabled||!inputEnabled||busy} onClick={()=>checkFileRead(item)}>{inspection?.state==='reading'?'Checking file read…':'Check Codex file read'}</CommandButton>}
      {item.adopted ? release===item.id ? <><span>Stop tracking this agent and its recovery? The pane stays open.</span>
        <CommandButton type="button" disabled={!enabled||busy||outerBusy} onClick={()=>act(async()=>{
          await api(token,'pane-adoptions/'+item.id,{method:'DELETE',body:{confirm:true}});setRelease(null);await refresh();await onChanged('Stopped managing '+label+'.');
        })}>Confirm stop managing</CommandButton><button type="button" onClick={()=>setRelease(null)}>Cancel</button></> :
        <button type="button" disabled={!enabled||busy||outerBusy||!!record?.pendingLaunchId} onClick={()=>setRelease(item.id)}>Stop managing…</button> :
      <LaunchCleanup restoreAvailable={record?.code==='generation-unverifiable'} token={token} item={item} label={label} enabled={inputEnabled&&!busy&&!outerBusy} viewEpoch={viewEpoch} onChanged={async()=>{await refresh();await onChanged('Cleanup result recorded; launch history retained.');}} />}
      {missing.includes(item.id)&&!record?.pendingLaunchId&&<CommandButton type="button" disabled={!enabled||busy||outerBusy||!!unknown||!!tree.error} onClick={()=>previewRecreation(item)}>Recreate {record?.sessionName??item.sessionName}…</CommandButton>}
      {canReconcile&&<button type="button" onClick={()=>{setInspectId(item.id);setNote('');}}>Reconcile after host inspection…</button>}</div>
      {inspection&&<p className="launch-inspection" role={inspection.state==='error'?'alert':'status'}>{inspection.message}</p>}
      {resumeCheck&&<p className="launch-inspection" role={resumeCheck.state==='error'?'alert':'status'}>{resumeCheck.message}</p>}
      {canReconcile&&inspectId===item.id&&<div><p>Inspect the original operation, all possible sessions and background effects on the host. A missing session does not prove the program never ran. This releases the reservation and retains that uncertainty in history.</p><label>Inspection note<input value={note} maxLength={1000} onChange={e=>setNote(e.target.value)}/></label><CommandButton type="button" disabled={!note.trim()||busy} onClick={()=>act(async()=>{await decide(()=>api(token,`launches/${item.id}/reconcile`,{body:{requestId:crypto.randomUUID(),confirmInspected:true,note,...(pending?{expectedDigest:record?.stateDigest}:{})}}));setInspectId(null);await refresh();await onChanged('Launch reconciled by human inspection. Nothing was replayed.');})}>Record inspected reconciliation</CommandButton><button type="button" onClick={()=>setInspectId(null)}>Cancel</button></div>}
      {history}
    </div>;
  }
  return <><div className="launch-agents" id={`launch-${tree.id}`}>
    {runningRecords.length>1&&<p>{restoredCount} of {runningRecords.length} expected agents verified running.</p>}
    {!!recoveryCount&&<details className="launch-history" open={recoveryCards.some(card=>!card.isStopped)}><summary>Stopped agents and recovery ({recoveryCount})</summary>
      {recoveryCards.map(renderCard)}
      {stopped.map(r=>{const launch=launches.find(i=>i.id===r.launchId),check=launch&&inspections[launch.id];
        return <div key={r.agentId} id={`launch-card-${r.launchId}`} tabIndex={-1}><p>{r.label} · stopped by {r.stoppedBy?.kind}</p>
          {launch&&resumableAfterStop(launch,r)&&r.history.map(h=><CommandButton type="button" disabled={!enabled||busy||outerBusy||!!unknown||!!tree.error} key={h.id} onClick={()=>previewRecreation(launch,h.id)}>
            Resume saved conversation {h.id.slice(0,8)}… · {new Date(h.at).toLocaleString()}</CommandButton>)}
          {check&&<p className="launch-inspection" role={check.state==='error'?'alert':'status'}>{check.message}</p>}</div>;})}</details>}
    {!!statusCards.length&&<section className="worktree-agent-status" aria-label={`Agent status in ${tree.path}`}><h3>Agent status</h3>
      {statusCards.map(renderCard)}</section>}
    <div className="row-tools"><CommandButton type="button" disabled={!enabled||busy||outerBusy||!!unknown||!!tree.error} onClick={()=>act(async()=>{setOpen(x=>!x);setRecreating(null);setSelectedId(null);setPreview(null);await refresh();})}>Launch agents…</CommandButton>
    {!!items.length&&<CommandButton type="button" disabled={busy} onClick={()=>act(async()=>{await api(token,'recovery/run',{body:{}});await refresh();})}>Check for missing sessions</CommandButton>}
    {!!missingItems.length&&<button type="button" disabled={!enabled||busy||outerBusy||!!unknown||!!tree.error} onClick={()=>{setOpen(true);setSelectedId(null);setRecreating(missingItems.slice(0,6).map(i=>i.id));setPreview(null);setError('');}}>Recreate missing sessions…</button>}</div>
    {!enabled && <p className="fine">{inputEnabled ? 'Launch is disabled on this host.' : 'This host is read-only.'}</p>}
    {open&&<section ref={form} tabIndex={-1} aria-label={`Launch agents in ${tree.path}`}><h3>Launch agents in {tree.branch??'detached HEAD'}</h3><p className="mono">{tilde(tree.path)}</p>
      {recreating?<p>{selectedId?'Agent':'Verified missing'}: {launches.filter(i=>recreating.includes(i.id)).map(i=>labelOf(i)).join(', ')}. {selectedId?`Resume the explicitly selected conversation ${selectedId}. The replacement reserves this checkout until its identity is confirmed or reconciled.`:<>Recreate fresh sessions using the current saved profiles, up to six at a time. Previous conversations and tasks are not resumed.</>} Confirm that any work left outside these sessions has been inspected before launching.</p>:loadingProfiles ? <p role="status">Loading workspace profiles…</p>
        : !error && !profiles.some(p=>p.enabled) && <p>No enabled workspace profiles. <button type="button" className="inline-link" onClick={onProfiles}>Open workspace profiles</button></p>}
      {proceed.node}
      {!recreating&&agents.map((agent,i)=><div key={i} className="launch-agent"><label>Agent {i+1}<select aria-label={`Agent ${i+1} profile`} value={agent.profileId} disabled={busy||!!unknown} onChange={e=>{setAgents(agents.map((a,n)=>n===i?{profileId:e.target.value}:a));setPreview(null);}}><option value="">Choose profile</option>{profiles.filter(p=>p.enabled).map(p=><option value={p.id} key={p.id}>{p.label}</option>)}</select></label><button type="button" aria-label={`Remove agent ${i+1}`} disabled={busy||!!unknown} onClick={()=>{setAgents(agents.filter((_,n)=>n!==i));setPreview(null);}}>Remove agent</button></div>)}
      <div className="row-tools">{!recreating&&<button type="button" disabled={busy||!!unknown||agents.length>=6||!profiles.some(p=>p.enabled)} onClick={()=>{setAgents([...agents,{profileId:profiles.find(p=>p.enabled)?.id??''}]);setPreview(null);}}>Add agent</button>}
      {(!recreating||!preview||preview.blockers.length>0)&&<CommandButton type="button" disabled={busy||outerBusy||!enabled||held||(!recreating&&(loadingProfiles||!agents.length||agents.some(a=>!profiles.some(p=>p.enabled&&p.id===a.profileId))))||!!unknown} onClick={()=>act(async()=>{if(!await prepared(proceed,setError))return;setPreview(await api<LaunchPreview>(token,'launches/preview',{body:{projectId,...(recreating?{recreateLaunchIds:recreating,...(selectedId?{resume:true,conversationIds:{[recreating[0]!]:selectedId}}:{})}:{items:agents.map(a=>({...a,worktreeId:tree.id,count:1}))})}}));})}>{recreating?'Preview recreation':'Preview launch'}</CommandButton>}</div>
      {preview&&<div className="notice"><table><thead><tr><th>Session</th><th>Literal executable and arguments</th><th>Commit</th></tr></thead><tbody>{preview.items.map(i=><tr key={i.id}><td>{i.sessionName}{i.resume&&<small> · {i.resume.environment==='current'?'current host environment':'recorded environment'}</small>}</td><td><code>{JSON.stringify([i.executable,...(i.resume?.args??i.profile.args)])}</code>{i.executableSource && <ExecutableSourceLabel source={i.executableSource}/>}</td><td>{i.head.slice(0,12)}</td></tr>)}</tbody></table>
        <p>Creates dedicated sessions with your host permissions. With automatic recovery enabled, a verified conversation may resume at backend startup. Startup requires fresh evidence of readiness. An uncertain launch keeps the checkout reserved for inspection.</p>{preview.blockers.map(b=><p key={b}>{b}</p>)}
        {[...new Set(preview.items.filter(i=>lacksCodexNoDaemon(i.profile)).map(i=>i.profile.label))].map(label=><p key={label} className="warning-text" role="status">Profile {label} runs Codex without <code>--no-daemon</code>: with Codex 0.157+ AltCLI cannot track these sessions' turns. Add it in <button type="button" className="inline-link" onClick={onProfiles}>workspace profiles</button> and preview again.</p>)}
        {[...new Set(preview.items.filter(i=>i.profile.adapterHint==='codex'&&!isDirectCodexProfile(i.profile)).map(i=>i.profile.label))].map(label=><p key={label} role="status">Profile {label} uses a shell or wrapper. Check that its Codex command includes <code>--no-daemon</code>; AltCLI cannot verify that command.</p>)}
        <CommandButton type="button" disabled={busy||outerBusy||!enabled||held||!!preview.blockers.length||!!unknown} onClick={()=>act(async()=>{const confirmedEpoch=viewEpoch;if(!await prepared(proceed,setError,()=>mounted.current&&epoch.current===confirmedEpoch))return;setUnknown(preview.requestId);try{await api<LaunchBatch>(token,'launches',{body:{requestId:preview.requestId,previewDigest:preview.digest,confirm:true,...(preview.items.some(i=>i.resume)?{resume:true}:{})}});}catch(e){if(e instanceof HttpError&&e.status<500)setUnknown(null);throw e;}setUnknown(null);setPreview(null);if(recreating)setOpen(false);setRecreating(null);setSelectedId(null);await refresh();await onChanged('Launch results recorded. Inspect startup before starting a task.');})}>{recoveryPreview&&preview.items.length===1?`${preview.items[0]!.resume?'Resume in':'Recreate'} ${preview.items[0]!.sessionName}`:`${recoveryPreview?'Recreate':'Launch'} ${preview.items.length} sessions`}</CommandButton></div>}
      {unknown&&<p role="alert">Launch {unknown} needs inspection. <CommandButton type="button" onClick={()=>act(async()=>{await refresh();const all=await api<LaunchBatch[]>(token,'launches');if(all.some(b=>b.requestId===unknown))setUnknown(null);})}>Inspect recorded request</CommandButton></p>}
    </section>}
    {error&&<p role="alert">{error}</p>}
  </div>{children(rowActions)}</>;
}
