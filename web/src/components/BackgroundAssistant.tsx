'use client';
import { ExecutableSourceLabel } from './ExecutableSourceLabel';
import { CommandButton, useReportWorkStarted } from './CommandActivity';
import { useEffect, useRef, useState } from 'react';
import { MAX_SETTLE_SECONDS, type BackgroundPreview, type BackgroundView, type BackgroundProvider } from '../contracts/background';
import type { AttentionDestination, AttentionFeed } from '../contracts/attention';
import { api, HttpError } from '../client/api';
import { AttentionList } from './AttentionList';
import { BackgroundActions } from './BackgroundActions';

const waits = new Map([[20, '20 seconds'], [60, '1 minute'], [300, '5 minutes'], [900, '15 minutes']]);
function InvestigationWait({ seconds, disabled, save }: { seconds: number; disabled: boolean; save: (seconds: number) => Promise<void> }) {
  const [preset, setPreset] = useState(waits.has(seconds) ? String(seconds) : 'custom');
  const [custom, setCustom] = useState(String(seconds));
  const value = Number(preset === 'custom' ? custom : preset);
  const valid = Number.isInteger(value) && value >= 1 && value <= MAX_SETTLE_SECONDS;
  return <>
    <label>Wait before investigating
      <select value={preset} disabled={disabled} onChange={e => setPreset(e.target.value)}>
        {[...waits].map(([n, label]) => <option key={n} value={n}>{label}</option>)}
        <option value="custom">Custom</option>
      </select>
    </label>
    {preset === 'custom' && <label>Custom wait in seconds
      <input type="number" min={1} max={MAX_SETTLE_SECONDS} step={1} disabled={disabled} value={custom} onChange={e => setCustom(e.target.value)} />
    </label>}
    {!valid && <p role="alert">Enter a whole number of seconds from 1 to {MAX_SETTLE_SECONDS}.</p>}
    <p className="fine">Applies to new and waiting issues. Resolving an issue during the wait skips investigation. Phone notices (ntfy) still go out immediately.</p>
    <CommandButton type="button" disabled={disabled || !valid || value === seconds} onClick={() => save(value)}>Save wait</CommandButton>
  </>;
}

export function BackgroundAssistant({ onInstallations, linkedIssue, token, section, feed, stale, onOpen, onChanged }: {
  onInstallations: (cli: BackgroundProvider)=>void; linkedIssue?: string; token: string; section: 'attention' | 'activity' | 'settings' | 'log'; feed: AttentionFeed | undefined; stale: boolean;
  onOpen: (destination: AttentionDestination) => void; onChanged: () => Promise<void>;
}) {
  const [versionError,setVersionError] = useState(false);
  const [view, setView] = useState<BackgroundView | null>(null), [profileId, setProfileId] = useState('');
  const [preview, setPreview] = useState<BackgroundPreview | null>(null), [requestId, setRequestId] = useState('');
  const [confirmed, setConfirmed] = useState(false), [stopConfirm, setStopConfirm] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [current, setCurrent] = useState(false);
  const reportWorkStarted = useReportWorkStarted();
  const readSequence = useRef(0);
  async function refresh(signal?: AbortSignal) {
    const sequence = ++readSequence.current;
    const next = await api<BackgroundView>(token, 'background', { signal });
    if (signal?.aborted || sequence !== readSequence.current) return;
    setView(next); setCurrent(true); setProfileId(old => old || next.profiles[0]?.id || '');
  }
  useEffect(() => {
    const abort = new AbortController(); let reading = false;
    const read = async () => {
      if (reading) return; reading = true;
      try { await refresh(abort.signal); } catch (e) { if (!abort.signal.aborted) { setCurrent(false); setError(e instanceof Error ? e.message : 'Could not read Background status.'); } }
      finally { reading = false; }
    };
    void read(); const timer = setInterval(() => void read(), 3000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [token]);
  async function act(body: { action: string; [key: string]: unknown }) {
    if (busy) return; setBusy(true); setError('');
    try {
      await api(token, 'background', { body });
      if (['retry', 'resume', 'enable'].includes(body.action)) reportWorkStarted();
      await Promise.all([refresh(), onChanged()]); return true;
    }
    catch (e) { setVersionError(e instanceof HttpError && e.code==='ADAPTER_VERSION'); setError(e instanceof Error ? e.message : 'Background operation failed.'); return false; }
    finally { setBusy(false); }
  }
  const instance = view?.settings.instance, settings = view?.settings;
  const selected = view?.profiles.find(p => p.id === profileId);
  const provider = instance && instance.status !== 'retired' ? instance.profile.adapterHint : selected?.adapterHint;
  const control = (action: string, extra = {}) => act({ action, instanceId: instance?.id, ...extra });
  return <>
    {error && <p className="notice error" role="alert">{error}</p>}
    {view && !current && section !== 'attention' && <p className="warning-text">Showing the last reported Background status.</p>}
    {(versionError || settings?.startup?.code==='ADAPTER_VERSION') && <button type="button" onClick={() => onInstallations(provider === 'codex' ? 'codex' : 'claude')}>Qualify this release for Background in CLI installations</button>}
    {section === 'attention' && <AttentionList linkedIssue={linkedIssue} token={token} feed={feed} stale={stale} onOpen={onOpen} onChanged={onChanged} attempts={current ? view?.explanations : []} />}
    {section === 'activity' && <section className="panel" aria-label="Background activity">
      <div className="section-heading"><h2>Activity</h2><span className="badge">{!settings ? error ? 'Unavailable' : 'Loading' : settings.enabled ? settings.paused ? 'Paused' : 'Enabled' : 'Disabled'}</span></div>
      <p>{settings?.message ?? (!error && 'Reading Background status…')}</p>
      {instance && <p className="fine">{instance.profile.label} · {instance.sessionName} · {instance.status}</p>}
      {view && (!view.attempts.length ? current && <p>No Background jobs have run.</p> : <ul className="attention-items">{view.attempts.map(a => <li key={a.id}>
        <div className="section-heading"><strong>{(a.status === 'claimed' || a.status === 'running') && <span className="command-spinner" aria-hidden="true" />} {a.status}</strong><span className="fine">{new Date(a.admittedAt).toLocaleString()}</span></div>
        <p>{a.message}</p><p className="fine">Issue {a.itemId} · revision {a.itemRevision} · {a.calls} tool calls · {a.model ?? 'model not reported'}</p>
        {a.assessment && <p>{a.assessment.summary}</p>}
        {['failed', 'canceled'].includes(a.status) && <CommandButton type="button" disabled={busy || !current || !settings?.enabled || settings.paused} onClick={() => control('retry', { attemptId: a.id })}>Retry diagnosis</CommandButton>}
      </li>)}</ul>)}
      <p className="fine">The latest 20 attempts are shown. Attention notices remain available when diagnosis fails.</p>
    </section>}
    {section === 'settings' && <section className="panel background-settings" aria-label="Background assistant settings">
      <div className="section-heading"><h2>Settings</h2><span className="badge">{!settings ? error ? 'Unavailable' : 'Loading' : settings.enabled ? settings.paused ? 'Paused' : 'Enabled' : 'Disabled'}</span></div>
      <p>{settings?.message ?? (!error && 'Reading Background status…')}</p>
      <p>Background uses its own private tmux session and your chosen Claude Code or Codex profile to investigate attention items. Its terminal stays closed.
        Profile names, models and reasoning effort are customized in Profiles. Saving a profile does not enable jobs.</p>
      {view && !view.available && <p className="notice">Enable host input, native terminals and agent launch to use Background. Attention remains available.</p>}
      {view && <InvestigationWait key={view.settings.settleRevision} seconds={view.limits.settleMs / 1000} disabled={busy || !current || !view.available}
        save={async seconds => {
          if (await act({ action: 'wait', settleMs: seconds * 1000, expectedRevision: view.settings.settleRevision })) {
            setPreview(null); setConfirmed(false);
          }
        }} />}
      {(!instance || instance.status === 'retired') ? <>
        <label>Background profile <select value={profileId} disabled={busy} onChange={e => { setProfileId(e.target.value); setVersionError(false); setError(''); setPreview(null); setConfirmed(false); }}>
          <option value="">Choose a profile</option>{view?.profiles.map(p => <option value={p.id} key={p.id}>{p.label}</option>)}</select></label>
        <CommandButton type="button" disabled={busy || !view?.available || !profileId || !current} onClick={() => {
          setBusy(true); setError(''); setConfirmed(false); setVersionError(false);
          return api<BackgroundPreview>(token, 'background', { body: { action: 'preview', profileId } })
            .then(p => { setPreview(p); setRequestId(crypto.randomUUID()); }).catch(e => {setVersionError(e instanceof HttpError && e.code==='ADAPTER_VERSION');setError(e.message);}).finally(() => setBusy(false));
        }}>Preview enablement</CommandButton>
        {view && !view.profiles.length && <p>Create a named Background profile in Profiles first.</p>}
        {preview && preview.limits.settleMs === view?.limits.settleMs && <div className="notice">
          <h3>Enable {preview.profile.label}</h3><p>{preview.disclosure}</p>
          <p className="mono">{preview.executable} {preview.args.join(' ')}</p>{preview.executableSource && <ExecutableSourceLabel source={preview.executableSource}/>}<p className="fine">{preview.providerVersion} · {preview.sessionName}</p>
          <label><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /> I confirm this profile, provider usage, scoped data sharing and the limits below.</label>
          <CommandButton type="button" disabled={busy || !confirmed} onClick={() => act({ action: 'enable', id: preview.id, digest: preview.digest, requestId, confirm: true }).then(ok => { if (ok) setPreview(null); })}>Enable Background</CommandButton>
        </div>}
      </> : <>
        <p><strong>{instance.profile.label}</strong> · {instance.profile.adapterHint}</p>
        <p className="mono">{instance.executable} {instance.args.join(' ')}</p>
        <p className="fine">Private session: {instance.sessionName}. Profile changes require stopping this instance and previewing the new configuration.</p>
        <div className="pane-buttons">
          <CommandButton type="button" disabled={busy || !current} onClick={() => control('inspect')}>Inspect Background</CommandButton>
          {settings?.enabled && <CommandButton type="button" disabled={busy || !current} onClick={() => control(settings.paused ? 'resume' : 'pause', settings.paused ? { confirm: true } : {})}>{settings.paused ? 'Resume Background' : 'Pause Background'}</CommandButton>}
          {settings?.enabled && <CommandButton type="button" disabled={busy || !current} onClick={() => control('disable')}>Disable Background</CommandButton>}
        </div>
        <details><summary>Stop this Background session</summary><p>Stop only {instance.sessionName}. Disable and inspect any unfinished job first.</p>
          <label><input type="checkbox" checked={stopConfirm} onChange={e => setStopConfirm(e.target.checked)} /> Stop and retire this exact private session.</label>
          <CommandButton type="button" disabled={busy || !current || !stopConfirm} onClick={() => control('stop', { confirm: true })}>Stop Background</CommandButton>
        </details>
      </>}
      <h3>Job limits</h3>
      <p className="fine">One job at a time. {view && <>An issue must stay unchanged for {waits.get(view.limits.settleMs / 1000) ?? `${view.limits.settleMs / 1000} seconds`}. </>}
        At most 10 starts per hour and at least 30 seconds between starts.
        Each job has 120 seconds, 12 tool calls, 64 KiB of evidence and an 8 KiB answer. Three consecutive failures pause admission.
        One automatic attempt per issue version; retry is explicit, and a completed action may request a bounded follow-up. Closing or locking the browser does not stop enabled jobs.</p>
    </section>}
    {(section === 'log' || section === 'settings') && <BackgroundActions token={token} mode={section} />}
  </>;
}
