'use client';
import { useEffect, useState } from 'react';
import type { BackgroundProvider } from '../contracts/background';
import type { Qualification, QualificationList, QualificationPreview } from '../contracts/qualifications';
import { api } from '../client/api';
import { CommandButton } from './CommandActivity';

export function BackgroundQualification({token,enabled,cli}:{token:string;enabled:boolean;cli:BackgroundProvider}) {
  const path = `cli-installations/${cli}/qualifications`;
  const [list,setList]=useState<QualificationList>(), [profile,setProfile]=useState('');
  const [preview,setPreview]=useState<QualificationPreview>(), [busy,setBusy]=useState(false), [error,setError]=useState('');
  const [confirm,setConfirm]=useState(false), [revision,setRevision]=useState(0);
  const latest=list?.latest, running=latest?.status==='running', held=running || latest?.status==='interrupted';
  useEffect(()=>{
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next=await api<QualificationList>(token,path,{signal:abort.signal});
        if (abort.signal.aborted) return;
        setList(next);
        if (next.latest?.status==='running') timer=setTimeout(read,1500);
      } catch { if (!abort.signal.aborted) setError('Unable to read qualification status.'); }
    }
    void read();
    return ()=>{ abort.abort(); clearTimeout(timer); };
  },[token,path,revision]);
  async function send(action:'preview'|'confirm'|'inspect'|'revoke',op?:Qualification) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (action==='preview') {
        setPreview(undefined); setConfirm(false);
        setPreview(await api<QualificationPreview>(token,path+'/preview',{body:{profileId:profile || null}}));
      } else {
        const body = action==='confirm' ? {requestId:preview!.requestId,digest:preview!.digest,confirm:true}
          : action==='inspect' ? {action} : {action,digest:op!.preview.digest,confirm:true};
        const result=await api<Qualification>(token,op ? path+'/'+op.preview.requestId : path,{body});
        if (action==='confirm') setList(current=>current && {...current,latest:result});
        setPreview(undefined); setConfirm(false); setRevision(n=>n+1);
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Qualification request failed.'); setRevision(n=>n+1); }
    finally { setBusy(false); }
  }
  return <section aria-label="Local Background support">
    <h3>Local Background support</h3>
    <p className="fine">Each local approval applies to one version, path and file hash. Background checks them again before starting work. Qualification leaves Background disabled if it is off.</p>
    {error && <p role="alert">{error}</p>}
    {latest && <div className="notice" role="status">
      <strong>Latest check · {latest.status}</strong>
      <p>{latest.preview.version} · <code>{latest.preview.realpath}</code></p>
      <p>{latest.message}</p>
      {latest.steps.map(s=><p className="fine" key={s.kind}>{s.kind==='native'?'Assessment':'Temporary action'} · {s.status} {s.model}</p>)}
      {latest.status==='interrupted' && <CommandButton type="button" disabled={!enabled || busy} onClick={()=>send('inspect',latest)}>Inspect probe processes</CommandButton>}
    </div>}
    {list?.approvals.map(op=><div key={op.preview.requestId}>
      <p>Local approval · {op.preview.version} · <code>{op.preview.realpath}</code></p>
      <p className="fine mono">SHA-256 {op.preview.sha256}</p>
      <CommandButton type="button" disabled={!enabled || busy} onClick={()=>send('revoke',op)}>Revoke for future jobs</CommandButton>
    </div>)}
    <label>Installation to check<select disabled={!enabled || busy || held} value={profile} onChange={e=>{setProfile(e.target.value);setPreview(undefined);}}>
      <option value="">Installation default</option>{list?.profiles.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}
    </select></label>
    <CommandButton type="button" disabled={!enabled || busy || held || !list} aria-busy={(running && !error) || undefined} onClick={()=>send('preview')}>Qualify this release for Background</CommandButton>
    {preview && <div className="notice">
      <strong>{preview.version}</strong><p><code>{preview.launcher} → {preview.realpath}</code></p>
      <p className="fine mono">SHA-256 {preview.sha256}</p>
      <p>{preview.disclosure}</p>
      <label><input type="checkbox" checked={confirm} onChange={e=>setConfirm(e.target.checked)}/> I confirm the two checks and allowance use.</label>
      <CommandButton type="button" disabled={!enabled || !confirm || busy || held} onClick={()=>send('confirm')}>Run both checks</CommandButton>
      <button type="button" className="quiet" onClick={()=>setPreview(undefined)}>Cancel</button>
    </div>}
  </section>;
}
