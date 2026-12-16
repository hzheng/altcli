'use client';
import { CommandButton } from './CommandActivity';
import { useEffect, useRef, useState } from 'react';
import type { DeadSessionAction, LaunchCleanupPreview, LaunchInstance } from '../contracts/launches';
import { api, HttpError } from '../client/api';

export function LaunchCleanup({restoreAvailable,deadSessionName,recreateEnabled,token,item,label,enabled,viewEpoch,onChanged}:{restoreAvailable?:boolean;deadSessionName?:string;recreateEnabled?:boolean;token:string;item:LaunchInstance;label:string;enabled:boolean;viewEpoch:number;onChanged:(result?:LaunchInstance)=>Promise<void>}) {
  const [preview,setPreview]=useState<LaunchCleanupPreview|null>(null),[ack,setAck]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[lost,setLost]=useState(false);
  const stopping=preview?.state==='live';
  const pending=useRef(false),dialog=useRef<HTMLDialogElement>(null);
  const [choice,setChoice]=useState<DeadSessionAction['action']>('recreate');
  function dismiss(){dialog.current?.close();setPreview(null);setAck(false);}
  useEffect(()=>{dismiss();},[item.id,item.updatedAt,deadSessionName,enabled,viewEpoch]);
  async function act(work:()=>Promise<void>){if(pending.current)return;pending.current=true;setBusy(true);setError('');try{await work();}catch(e){setError(e instanceof Error?e.message:'Cleanup failed.');}finally{pending.current=false;setBusy(false);}}
  async function confirm(){if(!preview||!ack)return;
    let result:LaunchInstance;
    try{result=await api<LaunchInstance>(token,`launches/${item.id}/cleanup`,{body:{requestId:preview.requestId,digest:preview.digest,confirmInspected:true,...(preview.restore?{restore:true}:{}),...(stopping?{confirmStop:true}:{})}});}
    catch(e){if(!(e instanceof HttpError)||e.status>=500){setLost(true);setPreview(null);throw Error('The cleanup response was lost. Inspect its result before continuing.');}throw e;}
    dismiss();await onChanged(result);
  }
  const removed=item.cleanup?.restore&&item.cleanup.status==='done';
  if(item.cleanup&&!removed)return <p className="fine">Cleanup {item.cleanup.status}. Use Refresh launch status to check the result; cleanup is never retried automatically.</p>;
  const confirmation=<>
    {preview&&<section aria-label={`Clean up ${label}`}>
      <p><strong>{label}</strong>: {preview.deadSession?.action==='recreate'?'remove this dead tmux session, then preview a fresh agent under the same name.':preview.restore?'remove the inspected dead pane and keep this agent scheduled for recovery. An unverified conversation requires explicit selection.':preview.state==='missing'?'the recorded session is already gone. Remove its launch card.':preview.state==='dead'?'the pane has exited. Remove its retained tmux session and launch card.':stopping?'close its running tmux session and remove its launch card.':'cleanup is unavailable.'} Launch history is kept.</p>
      {stopping&&<p role="alert">Close agent stops startup recovery. Exiting the CLI in its terminal keeps recovery enabled. Closing this agent interrupts any work it is doing and may lose unsaved session state. Background processes may keep running.</p>}
      {preview.blockers.map(b=><p key={b} role="alert">{b}</p>)}
      {!preview.blockers.length&&<label><input type="checkbox" checked={ack} onChange={e=>setAck(e.target.checked)} disabled={busy}/>{stopping?' I inspected this agent and confirm stopping it, including any unfinished work. I understand background processes may remain.':' I inspected possible background processes and acknowledge that cleanup does not stop them.'}</label>}
      <div className="row-tools"><CommandButton type="button" disabled={busy||!enabled||!ack||!!preview.blockers.length} onClick={()=>act(confirm)}>{preview.deadSession?.action==='recreate'?'Remove and continue to recreation':preview.restore?'Inspect, clean up and restore':stopping?'Close agent':preview.state==='missing'?'Remove launch card':'Remove dead session'}</CommandButton>
      <button type="button" disabled={busy} onClick={dismiss}>Cancel cleanup</button></div>
    </section>}
    {lost&&<CommandButton type="button" disabled={busy} onClick={()=>act(async()=>{const result=await api<LaunchInstance>(token,`launches/${item.id}/inspect`,{body:{}});dismiss();await onChanged(result);setLost(false);})}>Inspect cleanup result</CommandButton>}
    {error&&<p role="alert">{error}</p>}
  </>;
  if(deadSessionName){
    const title=`${choice==='delete'?'Delete':'Recreate'} ${deadSessionName}`;
    return <>
      {lost?<button type="button" onClick={()=>dialog.current?.showModal()}>Inspect cleanup result…</button>:
        (['delete','recreate'] as const).map(action=><CommandButton type="button" key={action}
          disabled={!enabled||busy||(action==='recreate'&&!recreateEnabled)} onClick={()=>act(async()=>{
            setChoice(action);setPreview(null);setAck(false);dialog.current?.showModal();
            const result=await api<LaunchCleanupPreview>(token,`launches/${item.id}/cleanup/preview`,{body:{deadSession:{name:deadSessionName,action}}});
            if(dialog.current?.open)setPreview(result);
          })}>{action==='delete'?'Delete':'Recreate'} {deadSessionName}…</CommandButton>)}
      <dialog ref={dialog} className="dead-session-dialog" aria-label={title}
        onCancel={e=>{if(busy)e.preventDefault();else dismiss();}}>
        <h2>{title}</h2>
        {busy&&!preview&&!lost&&<p role="status"><span className="command-spinner" aria-hidden="true" /> Checking the tmux session…</p>}
        {confirmation}
        {!preview&&<button type="button" disabled={busy} onClick={dismiss}>Close</button>}
      </dialog>
    </>;
  }
  return <>
    {!preview&&!lost&&<CommandButton type="button" disabled={!enabled||busy} onClick={()=>act(async()=>{setAck(false);setPreview(await api<LaunchCleanupPreview>(token,`launches/${item.id}/cleanup/preview`,{body:{}}));})}>{removed?'Stop recovery…':'Clean up…'}</CommandButton>}
    {restoreAvailable&&!preview&&!lost&&<CommandButton type="button" disabled={!enabled||busy} onClick={()=>act(async()=>{setAck(false);setPreview(await api<LaunchCleanupPreview>(token,`launches/${item.id}/cleanup/preview`,{body:{restore:true}}));})}>Inspect, clean up and restore…</CommandButton>}
    {confirmation}
  </>;
}
