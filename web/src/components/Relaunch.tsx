'use client';
import { useEffect, useRef, useState } from 'react';
import { api, HttpError } from '../client/api';
import { useTildify } from '../client/home';
import type { AgentRecovery, LaunchBatch, LaunchPreview, RelaunchOptions } from '../contracts/launches';
import { CommandButton, useCommandField } from './CommandActivity';
import { Acknowledgement, overrideKey, useLatest, useMounted, type Override } from './Holds';

export function Relaunch({token,projectId,launchId,label,disabled,override,onChanged}:{
  token:string; projectId:string; launchId:string; label:string; disabled:boolean; override:Override|null; onChanged:()=>Promise<void>;
}) {
  const dialog=useRef<HTMLDialogElement>(null),tilde=useTildify(),mounted=useMounted();
  const closeButton=useRef<HTMLButtonElement>(null);
  const conversation=useCommandField('Checking saved conversation'), profile=useCommandField('Checking launch profile');
  const [options,setOptions]=useState<RelaunchOptions|null>(null),[selection,setSelection]=useState('');
  const [profileId,setProfileId]=useState('');
  const [preview,setPreview]=useState<LaunchPreview|null>(null),[progress,setProgress]=useState('');
  const [error,setError]=useState(''),[result,setResult]=useState(''),[waiting,setWaiting]=useState('');
  const [consent,setConsent]=useState(''),[accepted,setAccepted]=useState('');
  // Unknown activity: the owner may check the terminal and continue without a native idle report.
  const [unknown,setUnknown]=useState(false),[risk,setRisk]=useState(false),[unverified,setUnverified]=useState(false);
  const key=JSON.stringify([launchId,overrideKey(override),override?.manualNotice]);
  const review=!result && override && key!==accepted ? override : null;
  const pendingReview=useLatest(review?key:'');
  const item=review?undefined:preview?.items[0],busy=!!progress;
  // A new writer or more input invalidates both the acknowledgement and any earlier preview.
  const [seen,setSeen]=useState(key);
  if(seen!==key){
    setSeen(key);setConsent('');setRisk(false);
    if(override){setPreview(null);setOptions(null);setAccepted('');}
  }
  async function choose(choices:RelaunchOptions,id:string,profile:string,accept=unverified) {
    setSelection(id);setProfileId(profile);setPreview(null);setError('');
    if(!id || (choices.profileChoices && !profile))return;
    setProgress('Checking the session and launch command…');
    try {
      const body={projectId,recreateLaunchIds:[launchId],relaunch:true,resume:true,conversationIds:{[launchId]:id},...(profile?{profileId:profile}:{}),
        ...(accept?{unverifiedActivity:true}:{})};
      const next=await api<LaunchPreview>(token,'launches/preview',{body});
      if(!pendingReview.current)setPreview(next);
    } catch(e){setError(e instanceof Error?e.message:'Could not preview the relaunch.');}
    finally{setProgress('');}
  }
  function begin(){
    setOptions(null);setPreview(null);setSelection('');setResult('');setError('');setConsent('');setAccepted('');
    dialog.current?.showModal();
    return check();
  }
  async function check(accept=false){
    // Only Continue opts in. Opening or rechecking starts a fresh review.
    setUnverified(accept);
    setOptions(null);setPreview(null);setSelection('');setError('');setUnknown(false);setRisk(false);setProgress('Checking activity and saved conversations…');
    try {
      const choices=await api<RelaunchOptions>(token,`launches/${launchId}/relaunch${accept?'?activity=unverified':''}`);
      if(!mounted.current || !dialog.current?.open || pendingReview.current)return;
      setOptions(choices);
      await choose(choices,choices.current??'',choices.profileChoices?.preferredId??'',accept);
    } catch(e){
      // The scoped acknowledgement already explains this hold. Show any independent blocker alongside it.
      if(e instanceof HttpError && e.code==='MANUAL_INPUT_HELD' && pendingReview.current)return;
      if(e instanceof HttpError && !accept && (e.code==='UNKNOWN_ACTIVITY'||e.code==='HOOK_PORT_MISMATCH'))setUnknown(true);
      setError(e instanceof Error?e.message:'Cannot verify the session.');
    }
    finally{setProgress('');}
  }
  async function acknowledge(){
    if(!review||consent!==key||disabled||busy)return;
    setConsent('');setError('');setProgress('Recording your manual input review…');
    try{await review.clear();}
    catch(e){setError(e instanceof Error?e.message:'Could not record your review. Check the terminal and try again.');setProgress('');return;}
    if(!mounted.current||!dialog.current?.open)return;
    setAccepted(key);
    await check();
  }
  function continueUnverified(){
    if(!risk||disabled||busy)return;
    return check(true);
  }
  async function confirm(){
    if(!preview||!item?.relaunch||item.resume?.conversationId!==selection)return;
    setProgress('Relaunching in the same tmux pane…');setError('');setPreview(null);
    try {
      const body={requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true,relaunch:true};
      const batch=await api<LaunchBatch>(token,'launches',{body});
      const started=batch.items[0]!;
      if(started.status==='uncertain'||started.status==='failed')setResult(started.message);
      else {setResult('Waiting for the CLI to confirm the selected conversation…');setWaiting(started.id);}
    } catch(e){
      if(e instanceof HttpError && e.status<500)setError(e.message);
      else setResult('The relaunch result is unknown. Inspect the session in Agents before taking further action.');
    } finally{setProgress('');}
  }
  // Only observe the recorded attempt. Closing this dialog never resends the exit or resume.
  useEffect(()=>{
    if(!waiting)return;
    const abort=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    const inspect=async()=>{
      try {
        const records=await api<AgentRecovery[]>(token,'recovery/run',{signal:abort.signal});
        if(abort.signal.aborted)return;
        const r=records.find(a=>a.launchId===waiting||a.pendingLaunchId===waiting);
        if(r?.pendingLaunchId===waiting && (r.attemptStep==='launch-reserved'||r.attemptStep==='verifying')){
          timer=setTimeout(inspect,2000);return;
        }
        setResult(r?.launchId===waiting && r.conversation==='verified' && r.conversationId===selection
          ?`Relaunched ${label} with conversation ${selection}.`:r?.detail||'Inspect the relaunch in Agents.');
      } catch {if(abort.signal.aborted)return;setResult('Cannot check the relaunch. Inspect the session in Agents.');}
      setWaiting('');
    };
    void inspect();
    return ()=>{abort.abort();clearTimeout(timer);};
  },[waiting,token,label,selection]);
  function dismiss(){
    setWaiting('');
    if(!result){dialog.current?.close();return;}
    return onChanged().then(()=>dialog.current?.close()).catch(()=>{
      setError('Could not refresh this session. Recheck its status.');setResult('');setOptions(null);
    });
  }
  return <>
    <CommandButton type="button" disabled={disabled||busy} onClick={begin} activityLabel={`Check ${label} for relaunch`}>Relaunch…</CommandButton>
    <dialog className="cli-upgrade-dialog" ref={dialog} aria-label={`Relaunch ${label}`} onCancel={event=>{event.preventDefault();closeButton.current?.click();}}>
      <h2>Relaunch {label}</h2>
      {review && <>
        <p className="notice">{review.manualNotice}</p>
        <Acknowledgement label="Accept previous manual input" checked={consent===key} disabled={disabled||busy} onChange={yes=>setConsent(yes?key:'')} lines={review.lines}>
          I inspected the terminals and accept the effects of earlier input.
        </Acknowledgement>
        <p className="fine">Acknowledging input lets AltCLI recheck {label}. You’ll confirm the relaunch separately.</p>
      </>}
      {accepted && !review && !result && <p className="fine">Manual input review recorded.</p>}
      {!review && !result && options && (options.conversations.length ? <>
        {!options.current && <p>AltCLI couldn’t verify the current conversation. Choose a saved conversation to resume.</p>}
        <label>Saved conversation{conversation.pending && <span className="command-spinner" aria-hidden="true"/>}
          <select value={selection} disabled={busy} aria-busy={conversation.pending || undefined} onChange={e=>void conversation.run(choose(options,e.target.value,profileId))}>
          <option value="">Choose a conversation</option>
          {options.conversations.map(c=><option key={c.id} value={c.id}>{c.id===options.current?'Current · ':''}{new Date(c.at).toLocaleString()} · {c.id}</option>)}
        </select></label>
        {options.profileChoices && <label>Launch profile{profile.pending && <span className="command-spinner" aria-hidden="true"/>}
          <select value={profileId} disabled={busy} aria-busy={profile.pending || undefined} onChange={e=>void profile.run(choose(options,selection,e.target.value))}>
          <option value="">Choose a matching Codex profile</option>
          {options.profileChoices.profiles.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}
        </select></label>}
      </> : <p>No saved transcript could be verified for this agent. The current CLI will stay open.</p>)}
      {item?.relaunch && <><p>Exit the current CLI{item.relaunch.exitShell?' and its parent shell':''} in <strong>{item.sessionName}</strong> and resume in the same tmux pane <code>{item.relaunch.paneId}</code>. Unsent input may be lost.</p>
        {item.relaunch.installedDefault
          ? <p>No launch profile is linked. AltCLI will use the <strong>{item.profile.label}</strong> installation default with standard resume flags.</p>
          : options?.profileChoices
            ? <p>Confirming links the <strong>{item.profile.label}</strong> profile to the replacement agent for future recovery and relaunch.</p>
            : <p>AltCLI will use the current <strong>{item.profile.label}</strong> profile.</p>}
        {item.relaunch.exitShell && <p>AltCLI will start the replacement directly. Shell-only settings and jobs will not carry over.</p>}
        {item.relaunch.unverifiedActivity && <p className="notice">AltCLI has no idle report for this CLI. You checked the terminal; if {label} is still working, relaunching interrupts its turn.</p>}
        <p>{tilde(item.worktree.root)}</p>
        <pre className="cli-command">{JSON.stringify([item.executable,...item.resume!.args])}</pre>
        {preview?.blockers.map(reason=><p key={reason} role="alert">{reason}</p>)}</>}
      {busy && <p role="status">{!conversation.pending && !profile.pending && <span className="command-spinner" aria-hidden="true"/>} {progress}</p>}
      {error && <p role="alert">{tilde(error)}</p>}
      {unknown && !review && !result && <Acknowledgement label="Relaunch without idle evidence" checked={risk} disabled={disabled||busy} onChange={setRisk} lines={[]}>
        I checked the terminal and {label} is idle. If it is still working, relaunching interrupts its turn.
      </Acknowledgement>}
      {result && <p role="status">{waiting && <span className="command-spinner" aria-hidden="true"/>} {result}</p>}
      <div className="row-tools">
        {review && <CommandButton type="button" className="primary" disabled={disabled||busy||consent!==key} onClick={acknowledge}>Acknowledge and recheck</CommandButton>}
        {!result && !busy && (error||(!review && (!options?.conversations.length||!!preview?.blockers.length))) &&
          <CommandButton type="button" disabled={disabled} onClick={()=>check()}>{review?'Recheck activity':'Recheck'}</CommandButton>}
        {unknown && !review && !result && !busy &&
          <CommandButton type="button" disabled={disabled||!risk} onClick={continueUnverified}>Continue without idle evidence</CommandButton>}
        {item?.relaunch && <CommandButton type="button" className="primary" disabled={busy||disabled||!!preview?.blockers.length} onClick={confirm}>Confirm relaunch</CommandButton>}
        <CommandButton ref={closeButton} type="button" disabled={busy} activityLabel={`Refresh ${label} after relaunch`} onClick={dismiss}>{result?'Close':'Cancel'}</CommandButton>
      </div>
    </dialog>
  </>;
}
