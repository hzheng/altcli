'use client';
import { useEffect, useState } from 'react';
import type { NoticeSettings, NoticeReceipt, NoticeUpdate } from '../contracts/notices';
import { noticeProblem } from '../core/notices';
import { api } from '../client/api';
import { CommandButton } from './CommandActivity';

export function PhoneNotices({token,origins,enabled}:{token:string;origins:string[];enabled:boolean}) {
  const [saved,setSaved] = useState<NoticeSettings>(), [form,setForm] = useState<NoticeSettings>();
  const [mode,setMode] = useState<NoticeUpdate['credential']>('keep'), [secret,setSecret] = useState('');
  const [busy,setBusy] = useState(false), [error,setError] = useState(''), [message,setMessage] = useState('');
  function reset(value: NoticeSettings) {
    setSaved(value); setForm(value); setSecret(''); setMode('keep');
  }
  useEffect(() => {
    const controller = new AbortController();
    api<NoticeSettings>(token,'notices',{signal:controller.signal}).then(value => {
      if (!controller.signal.aborted) reset(value);
    }).catch(() => { if (!controller.signal.aborted) setError('Unable to load phone notices.'); });
    return () => controller.abort();
  },[token]);
  async function act(action: 'save'|'test'|'refresh') {
    if (busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      if (action === 'save' && form) {
        const {enabled,details,server,topic,consoleOrigin,revision} = form;
        const input: NoticeUpdate = {enabled,details,server,topic,consoleOrigin,expectedRevision:revision,
          ...(mode === 'replace' ? {credential:mode,token:secret} : {credential:mode})};
        const problem = noticeProblem(input,origins);
        if (problem) throw new Error(problem);
        reset(await api<NoticeSettings>(token,'notices',{method:'PATCH',body:input}));
        setMessage('Saved. No test was sent.');
      } else {
        if (action === 'test' && saved) {
          const receipt = await api<NoticeReceipt>(token,'notices/test',{body:{expectedRevision:saved.revision,requestId:crypto.randomUUID()}});
          setMessage(`Test notice ${receipt.status} (${receipt.code}).`);
        }
        reset(await api<NoticeSettings>(token,'notices'));
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Phone notice request failed.'); }
    finally { setBusy(false); if (action === 'save') setSecret(''); }
  }
  return <section aria-label="Phone notices">
    <h3>Phone notices</h3>
    <p className="fine">The server and topic subscribers can read each decision title and Console link. Use a private topic. Tests use the saved destination even when notices are off. Sent means the server accepted the message.</p>
    {form && <fieldset disabled={!enabled || busy}>
      <label className="readiness"><input type="checkbox" checked={form.enabled} onChange={e=>setForm({...form,enabled:e.target.checked})}/> Send phone notices</label>
      <label>HTTPS server<input type="url" value={form.server} placeholder="https://ntfy.sh" onChange={e=>setForm({...form,server:e.target.value})}/></label>
      <label>Topic<input value={form.topic} maxLength={64} onChange={e=>setForm({...form,topic:e.target.value})}/></label>
      <label>Publishing token ({form.hasToken ? 'saved' : 'none'})<select value={mode} onChange={e=>{setMode(e.target.value as typeof mode);setSecret('');}}>
        <option value="keep">Keep</option><option value="replace">Replace</option><option value="clear">Clear</option>
      </select></label>
      {mode === 'replace' && <label>New publishing token<input type="password" autoComplete="new-password" value={secret} onChange={e=>setSecret(e.target.value)}/></label>}
      <label>Console origin<select value={form.consoleOrigin} onChange={e=>setForm({...form,consoleOrigin:e.target.value})}>
        {origins.map(o=><option key={o}>{o}</option>)}</select></label>
      {form.consoleOrigin && ['localhost','127.0.0.1','[::1]'].includes(new URL(form.consoleOrigin).hostname) && <p className="notice">Loopback links cannot reach this host from your phone.</p>}
      <label className="readiness"><input type="checkbox" checked={form.details} onChange={e=>setForm({...form,details:e.target.checked})}/> Include the project or branch name</label>
      <div className="pane-buttons"><CommandButton type="button" onClick={()=>act('save')}>Save phone notices</CommandButton>
        <CommandButton type="button" className="quiet" disabled={!saved?.revision || form !== saved || mode !== 'keep'} onClick={()=>act('test')}>Send test notice</CommandButton></div>
    </fieldset>}
    {message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
    {saved && <><p>{saved.used} of {saved.limit} attempts in the last hour</p>
      <ol>{saved.recent.map(r=><li className="fine" key={r.id}>{new Date(r.at).toLocaleString()} · {r.kind} · {r.status} ({r.code}) {r.messageId}</li>)}</ol></>}
    <CommandButton type="button" className="quiet" disabled={busy} onClick={()=>act('refresh')}>Reload saved notices</CommandButton>
  </section>;
}
