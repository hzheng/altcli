'use client';
import { CommandButton } from './CommandActivity';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ClearContextInput, CommandRecord } from '../contracts/api';
import type { AgentActivity, ManagedSession } from '../contracts/workflow';
import { Glyph, IconButton } from './Hint';
import { api, HttpError } from '../client/api';
import { clearContextCommand } from '../core/clear-context';
import { overrideKey, useMounted, type Override } from './Holds';

/** A deliberate per-agent conversation reset, separate from task instructions and Git/worktree cleanup. */
export function ClearContext({ token, agent, activity, blocked, children, busy, viewKey, override, submit, refresh, onUncertain }: {
  token: string; agent: ManagedSession; activity?: AgentActivity; blocked: string; busy: boolean; viewKey: string;
  override: Override | null;
  children: (button: ReactNode, feedback: ReactNode) => ReactNode;
  submit: (work: () => Promise<void>) => Promise<void>; refresh: () => Promise<void>; onUncertain: (id: string, detail: string) => void;
}) {
  const [confirmation, setConfirmation] = useState(''), [message, setMessage] = useState('');
  const command = clearContextCommand(agent.agentType);
  const reason = blocked || (activity?.state === 'working' ? 'Wait for this agent to finish before clearing context.' : '');
  const intentKey = JSON.stringify([agent, activity, viewKey, reason]);
  const intent = useRef({ key: intentKey, revision: 0 }), mounted = useMounted();
  if (intent.current.key !== intentKey) intent.current = { key: intentKey, revision: intent.current.revision + 1 };
  const key = JSON.stringify([intentKey, overrideKey(override)]);
  useEffect(() => { setConfirmation(''); }, [key]);
  // Releasing the holds changes the override: the receipt or partial-release report of this click must stay visible.
  useEffect(() => { setMessage(''); }, [intentKey]);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!command) return children(null, null);
  async function clear() {
    if (busy || reason || confirmation !== key) return;
    const input: ClearContextInput = { requestId: crypto.randomUUID(), agentId: agent.id, registrationId: agent.registrationId,
      expectedActivityUpdatedAt: activity?.updatedAt ?? null, confirmReady: true };
    const intentRevision = intent.current.revision;
    await submit(async () => {
      setConfirmation(''); setMessage('Sending context reset…');
      let dispatched = false;
      try {
        if (override) {
          await override.clear();
          if (!mounted.current || intent.current.revision !== intentRevision) throw Error('Terminal input was released, but the target or displayed state changed. Inspect and confirm again; nothing was sent.');
        }
        dispatched = true;
        const result = await api<CommandRecord>(token, 'sessions/clear-context', { body: input });
        if (result.status === 'delivered') setMessage(`${command} sent to ${agent.label}. Check the terminal for the fresh conversation.`);
        else if (result.status === 'rejected') setMessage(result.error ?? 'The server refused the context reset.');
        else {
          setMessage('');
          onUncertain(input.requestId, result.error ?? 'Delivery could not be confirmed.');
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'The request failed.';
        if (dispatched && (!(error instanceof HttpError) || error.status >= 500 || error.code === 'CLEAR_PENDING')) {
          setMessage('');
          onUncertain(input.requestId, detail);
        } else setMessage(detail);
      } finally { await refresh(); }
    });
  }
  const blockedReason = reason || (busy ? 'Wait for the current action to finish.' : '');
  const button = <IconButton ref={trigger} icon={<Glyph name="clear" />} label="Clear context…" className="clear-context" aria-disabled={!!blockedReason}
    title={blockedReason || undefined} help={blockedReason || 'Start a fresh conversation in this agent’s existing terminal.'}
    aria-expanded={confirmation === key} onClick={() => {
      if (blockedReason) { setMessage(blockedReason); return; }
      setMessage(''); setConfirmation(confirmation === key ? '' : key);
    }} />;
  return children(button, <>
    {confirmation === key && <section className="notice" aria-label={`Clear context for ${agent.label}`}>
      <p>Send <code>{command}</code> to <strong>{agent.label}</strong> in <code>{agent.cwd ?? agent.repository}</code> and start a fresh conversation? The agent will lose this conversation’s context. Files, commits and the tmux session stay in place.</p>
      <p>Confirm its prompt is empty and the agent and its background work have finished.</p>
      {!!override?.lines.length && <><p>Confirming also accepts:</p><ul className="consequences" aria-label="Consequences of clearing context">{override.lines.map(line => <li key={line}>{line}</li>)}</ul></>}
      <div className="pane-buttons"><CommandButton type="button" disabled={busy || !!reason} onClick={() => clear()}>Clear {agent.label} context</CommandButton>
        <button type="button" onClick={() => { setConfirmation(''); trigger.current?.focus(); }}>Cancel</button></div>
    </section>}
    {message && <p className="fine" role="status">{message}</p>}
  </>);
}
