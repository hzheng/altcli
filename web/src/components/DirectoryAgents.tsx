'use client';
import { CommandButton, useCommandField } from './CommandActivity';
import { useState } from 'react';
import { api } from '../client/api';
import { useTildify } from '../client/home';
import type { DirectoryAgent, PaneAdoptionPreview } from '../contracts/launches';
import { NativeTerminal } from './NativeTerminal';

interface Props {
  manualSessions: import('../contracts/terminals').ManualSession[];
  agents: DirectoryAgent[]; token: string; enabled: boolean; disabled: boolean; terminalEnabled: boolean;
  clientInstanceId: string; viewEpoch?: number; onChanged: (notice: string) => Promise<void>;
}

export function DirectoryAgents(props: Props) {
  return <DirectoryRoster key={JSON.stringify([props.token, props.viewEpoch])} {...props}/>;
}

function DirectoryRoster({ agents, manualSessions, token, enabled, disabled, terminalEnabled, clientInstanceId, onChanged }: Props) {
  const tilde = useTildify();
  const [preview, setPreview] = useState<PaneAdoptionPreview | null>(null);
  const profile = useCommandField('Checking launch profile');
  const [release, setRelease] = useState<string | null>(null);
  const [view, setView] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const external = agents.filter(a => !a.managementId);
  const managed = agents.filter(a => a.managementId);
  const selected = managed.find(a => a.managementId === view?.id && a.cliPid);
  const holds = manualSessions.filter(s => !s.scope || selected?.directory === s.scope.root ||
    selected?.directory.startsWith(s.scope.root + '/') || s.targets.some(t => 'launchId' in t && t.launchId === selected?.managementId));
  const pending = preview && external.some(a => a.identity.paneId === preview.identity.paneId &&
    a.identity.serverPid === preview.identity.serverPid && a.cliPid === preview.cliPid && a.directory === preview.checkout) ? preview : null;
  const act = async (action: () => Promise<void>) => {
    setError(''); setBusy(true);
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const capture = async (id: string) => {
    const pane = await api<{ text: string }>(token, 'launches/' + encodeURIComponent(id) + '/capture');
    setView({ id, text: pane.text });
  };
  const label = (a: DirectoryAgent) => <>
    <span className="directory-agent-info" title={`${a.location} · ${a.provider} · ${a.identity.paneId} · ${a.directory}`}>
      <strong>{a.location}</strong> · {a.provider === 'codex' ? 'Codex' : 'Claude'} · {a.identity.paneId} · <span className="mono muted">{tilde(a.directory)}</span>
    </span>
    {a.reason && <span className="directory-agent-reason muted" title={tilde(a.reason)}>{tilde(a.reason)}</span>}
  </>;
  const locked = busy || disabled;
  const previewAgent = (a: DirectoryAgent | PaneAdoptionPreview, profileId?: string) => act(async () => {
    if (!profileId) setPreview(null);
    const scope = a.projectId && a.worktreeId ? { projectId: a.projectId, worktreeId: a.worktreeId, profileId } : { directory: 'directory' in a ? a.directory : a.checkout };
    try {
      setPreview(await api<PaneAdoptionPreview>(token, 'pane-adoptions/preview', { body: { ...scope, identity: a.identity, cliPid: a.cliPid } }));
    } catch (error) { setPreview(null); throw error; }
  });
  return <>
    {!!external.length && <section aria-label="External agents"><h3>External agents</h3>
      <ul className="directory-agent-list">{external.map(a =>
        <li key={a.identity.paneId} className="directory-agent-row">{label(a)}
          <CommandButton type="button" className="quiet" title={`Add ${a.location} to AltCLI`} disabled={locked || !enabled || !a.cliPid || !!a.reason}
          onClick={() => previewAgent(a)}>Add agent…</CommandButton></li>)}</ul>
      {pending && <div className="confirm"><h3>Add {pending.sessionName} to AltCLI?</h3>
        <p>{pending.provider === 'codex' ? 'Codex' : 'Claude'} · {pending.identity.paneId} · PID {pending.cliPid} · <span className="mono">{tilde(pending.checkout)}</span></p>
        {pending.conversationId && <p>Conversation <code>{pending.conversationId}</code></p>}
        {pending.profileChoices && <label>Launch profile{profile.pending && <span className="command-spinner" aria-hidden="true" />}
          <select disabled={locked} value={pending.recoveryProfile?.id ?? ''} aria-busy={profile.pending || undefined}
          onChange={e => void profile.run(previewAgent(pending, e.target.value))}>
          <option value="" disabled>Choose a matching Codex profile</option>
          {pending.profileChoices.profiles.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select></label>}
        {pending.recoveryProfile && <p>Saved profile <strong>{pending.recoveryProfile.label}</strong> · <code>{JSON.stringify([pending.recoveryProfile.executable,...pending.recoveryProfile.args])}</code></p>}
        <p>{pending.projectId ? 'Confirm to add this agent to its checkout and record the repository.' : 'Confirm to manage the running agent in this directory.'}
          {' '}{pending.recoveryReady ? 'Recovery ready with ' + pending.recoveryProfile?.label + '.' : 'Management applies to this live instance. Automatic recovery is unavailable.'}</p>
        <CommandButton type="button" activityLabel={`Adding ${pending.sessionName}`} disabled={locked || !enabled || (!!pending.profileChoices && !pending.recoveryProfile)} onClick={() => act(async () => {
          await api(token, 'pane-adoptions', { body: { requestId: pending.requestId, digest: pending.digest, confirm: true } });
          setPreview(null); await onChanged('Added ' + pending.sessionName + ' to AltCLI.');
        })}>Add agent</CommandButton> <button type="button" disabled={busy} onClick={() => setPreview(null)}>Cancel</button>
      </div>}
    </section>}
    {!!managed.length && <section aria-label="Managed directory agents"><h3>Managed directory agents</h3>
      <ul className="directory-agent-list">{managed.map(a => <li key={a.managementId}><div className="directory-agent-row">{label(a)}
        <CommandButton type="button" className="quiet" disabled={locked || !a.cliPid}
        onClick={() => act(() => capture(a.managementId!))}>View pane</CommandButton> <button type="button" className="quiet" disabled={locked || !enabled}
        onClick={() => setRelease(a.managementId!)}>Stop managing…</button></div>
        {release === a.managementId && <div className="confirm"><p>Stop managing {a.location}? The tmux pane stays open.</p>
          <CommandButton type="button" disabled={locked || !enabled} onClick={() => act(async () => {
            await api(token, 'pane-adoptions/' + encodeURIComponent(a.managementId!), { method: 'DELETE', body: { confirm: true } });
            setRelease(null); if (view?.id === a.managementId) setView(null); await onChanged('Stopped managing ' + a.location + '.');
          })}>Confirm stop managing</CommandButton> <button type="button" onClick={() => setRelease(null)}>Cancel</button></div>}</li>)}</ul>
      {selected && view && <><button type="button" onClick={() => setView(null)}>Close view</button>
        {terminalEnabled ? <NativeTerminal key={view.id} token={token} target={{ launchId: view.id }} clientInstanceId={clientInstanceId}
          label={selected.location} fallback={<pre>{view.text}</pre>} held={!!holds.length} holder={holds.length && !holds.some(h => h.live) ? 'unresolved' : null} inputEnabled={enabled}
          refresh={async () => {
            try {
              const pane = await api<{ text: string }>(token, 'launches/' + encodeURIComponent(view.id) + '/capture');
              setView(current => current?.id === view.id ? { id: view.id, text: pane.text } : current);
            } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          }}/> : <pre>{view.text}</pre>}</>}
    </section>}
    {error && <p className="notice error" role="alert">{tilde(error)}</p>}
  </>;
}
