'use client';
import { CommandButton } from './CommandActivity';
import { useEffect, useId, useRef, useState } from 'react';
import type { Checkpoint, InteractionInput, InteractionRecord } from '../contracts/interactions';
import type { ManagedSession, RelayRun, WorkflowState } from '../contracts/workflow';
import { api, HttpError } from '../client/api';
import { useRemembered } from '../client/memory';
import { normalizeDraft } from '../core/validation';
import { Acknowledgement, overrideKey, useMounted, type Override } from './Holds';

export function InteractionComposer({ token, state, run, agent: card, draftKey, blockedReason, viewEpoch, refresh, onSent, active, override }: {
  token: string; state: WorkflowState; run: RelayRun; agent?: ManagedSession; draftKey: string;
  blockedReason: string; viewEpoch: number; refresh: () => Promise<void>;
  /** A delivered input: the console shows the agent's terminal. */
  onSent: (id: string) => void;
  /** The selected card: only it shows its inspection check. */
  active: boolean;
  /** Manual input this input overrides, listed in the check and cleared before sending. The run itself is kept. */
  override: Override | null;
}) {
  const [text, setText] = useRemembered(`${draftKey}:text`, '');
  const [present, setPresent] = useState(false); const [escape, setEscape] = useState(false);
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState(''); const [unknown, setUnknown] = useState(false);
  const reasonId = useId();
  const [unchecked, setUnchecked] = useRemembered<string[]>(`${draftKey}:unchecked`, []);
  const choices = (card ? [card] : run.participants).map(agent => {
    const turn = state.executions.find(t => t.runId === run.id && t.agentId === agent.id);
    const pane = state.panes.find(p => p.identity.socketPath === agent.identity.socketPath && p.identity.paneId === agent.identity.paneId);
    const problem = run.discussion?.answers.some(answer => answer.agentId === agent.id) ? 'Answer submitted'
      : !turn ? 'No assigned turn'
      : turn.status !== 'delivered' || turn.completion ? turn.status === 'finished' || turn.completion ? 'Turn finished' : 'No active delivery'
      : run.discussion?.turns?.find(t => t.commandId === turn.commandId)?.error
      || (!turn.sessionId || !turn.sourceTurnId ? 'Waiting for the exact native start acknowledgment.'
        : !state.sessions.some(s => s.id === agent.id && s.registrationId === agent.registrationId) ||
          (state.mode === 'tmux' && !state.instances.some(s => s.agentId === agent.id && s.status === 'current')) ? 'Check the current CLI instance.'
        : pane?.inMode ? 'Exit tmux copy mode.' : pane?.synchronized ? 'Disable synchronized input.'
        : state.snapshots.find(s => s.agentId === agent.id)?.status !== 'available' ? 'Recheck the unavailable terminal.' : '');
    return { agent, turn, problem };
  });
  const selected = card ? choices : choices.filter(c => !c.problem && !unchecked.includes(c.agent.id));
  const { agent, turn: assigned } = selected[0] ?? choices[0]!;
  const [answer, setAnswer] = useRemembered(`${draftKey}:answer:${agent.id}`, '');
  const turn = assigned ?? state.executions.find(t => t.commandId === run.currentCommandId);
  const terminalTurn = run.status === 'paused' && turn?.agentId === agent.id ? turn.terminalTurn : undefined;
  const revision = run.interaction?.revision ?? 0;
  const target = JSON.stringify([selected.map(c => [c.agent.registrationId, c.turn?.commandId, c.turn?.sessionId, c.turn?.sourceTurnId, c.turn?.status, c.problem]),
    terminalTurn, run.status, run.pauseRequested, revision, viewEpoch, active]);
  useEffect(() => { setPresent(false); setEscape(false); }, [target, blockedReason, JSON.stringify(overrideKey(override))]);
  // What the check authorizes except the manual input it clears: any change while that input is cleared cancels the send.
  const intent = JSON.stringify([target, text, answer]);
  const intentRef = useRef({ key: intent, revision: 0 });
  if (intentRef.current.key !== intent) intentRef.current = { key: intent, revision: intentRef.current.revision + 1 };
  const mounted = useMounted();
  const pending = state.interactions?.some((r) => r.input.runId === run.id && ['recorded','sending','uncertain'].includes(r.status));
  const publication = run.implementation?.latestPublication?.entry;
  const humanObjection = publication?.commandId === run.currentCommandId && publication.decision === 'object' && publication.needsHuman;
  const reason = blockedReason || (unknown ? 'The response is unknown. Inspect input history before doing anything else.'
    : pending ? 'An input delivery is pending or uncertain. Inspect it before sending again.'
    : terminalTurn ? ''
    : turn?.terminalTurn ? `Select ${run.participants.find(p => p.id === turn.agentId)?.label ?? turn.agentId} to update the terminal follow-up.`
    : run.status === 'paused' && run.discussion ? 'Inspect the answers and terminals, then open Control access to review this paused discussion.'
    : run.status === 'paused' ? humanObjection
      ? 'This run paused after an objection requiring human direction. Inspect the terminals, then use Take control here to end this run and send a new instruction.'
      : run.interaction?.origin === 'keyboard' && turn?.agentId === agent.id && !run.pauseCause
      ? 'No active follow-up is verified in this conversation. Inspect the terminal or review the paused run in Control access.'
      : 'The controller is paused; the agent may still be working. Review the checkpoint in Control access, or inspect the terminals and use Take control here to send a new instruction.'
    : run.status === 'waiting' ? 'This run is waiting at a checkpoint. Review it in Control access before continuing, or use Take control here to send a new instruction.'
    : run.status !== 'running' || run.pauseRequested || run.interaction?.fault ? 'Wait for the checkpoint or reconcile the paused controller.'
    : choices.some(c => c.turn?.status === 'planned' || c.turn?.status === 'dispatching') ? 'Initial delivery is still in progress. Nothing will be queued.'
    : !card && !selected.length ? 'Select a working agent with an acknowledged turn. Nothing will be queued.'
    : turn?.agentId !== agent.id ? 'Another agent owns this checkout. This draft has not been sent.'
    : selected[0]?.problem ?? '');
  const requiresCheck = !!override || !!terminalTurn;
  const off = !!reason || busy || (requiresCheck && !present) || !active;
  async function send(purpose: InteractionInput['purpose'], key?: 'Enter' | 'Escape') {
    if (off || !selected.length || !turn?.sessionId || !turn.sourceTurnId || ((terminalTurn || selected.length > 1) && purpose !== 'detail')) return;
    setBusy(true); setMessage(''); setPresent(false); setEscape(false);
    const intentRevision = intentRef.current.revision; const sent = purpose === 'answer' ? answer : text;
    // The check accepted the listed manual input; it is stopped and recorded first. A failed step, any change to the draft, turn or
    // view meanwhile, or this composer going away (Lock, another workspace) sends nothing, and is never reported as an unknown input
    // result. The recorded decision stands; only the pending input is dropped.
    if (override) {
      try {
        await override.clear();
        if (!mounted.current) return;
        if (intentRef.current.revision !== intentRevision) throw Error('Manual input was recorded, but the draft, turn or view changed. Inspect and confirm again; nothing was sent.');
      } catch (error) { if (!mounted.current) return; setMessage(error instanceof Error ? error.message : 'Manual input could not be cleared. Nothing was sent.'); setBusy(false); await refresh(); return; }
    }
    const delivered: string[] = [];
    let finishedDuringDelivery = false;
    const prefix = () => delivered.length ? `Delivered to ${delivered.join(', ')}. ` : '';
    try {
      // One click freezes the exact turns. Each receipt consumes one run revision. A refusal stops the remaining writes.
      for (const recipient of selected) {
        if (!mounted.current) return;
        const { turn: target, agent: worker } = recipient;
        if (!target?.sessionId || !target.sourceTurnId) return;
        const record = await api<InteractionRecord>(token, 'interactions', { body: { requestId: crypto.randomUUID(), runId: run.id, commandId: target.commandId, agentId: worker.id, registrationId: worker.registrationId,
          sessionId: target.sessionId, sourceTurnId: target.sourceTurnId, terminalTurn, expectedRevision: revision + delivered.length, purpose, confirmPresent: true,
          ...(purpose === 'key' ? { key, ...(key === 'Escape' ? { confirmInterrupt: true } : {}) } : { text: purpose === 'detail' ? normalizeDraft(sent) : sent }) } });
        if (record.status !== 'delivered') {
          setMessage(`${prefix()}${worker.label}: ${record.status}. ${record.error ?? ''} No further input sent.`);
          if (record.status === 'uncertain') setUnknown(true);
          return;
        }
        delivered.push(worker.label);
        if (record.overlappedCompletion) { finishedDuringDelivery = true; break; }
      }
      setMessage(finishedDuringDelivery ? `${prefix()}${delivered.at(-1)} finished during delivery. Inspect the terminal before sending more. No further input sent.`
        : terminalTurn ? 'Update sent to the terminal. The controller stays paused.'
        : purpose === 'answer' ? 'Answer delivered. The controller will check this turn’s result before continuing.' : `${prefix()}Review the input when the turn finishes.`);
      if (delivered.length < selected.length) return;
      // Only the delivered draft is cleared; a newer one survives.
      const consumed = (current: string) => current === sent ? '' : current;
      if (purpose === 'detail') setText(consumed);
      if (purpose === 'answer') setAnswer(consumed);
      onSent(agent.id);
    } catch (error) {
      setMessage(`${prefix()}${selected[delivered.length]?.agent.label}: ${error instanceof Error ? error.message : 'Input response is unknown.'} No further input sent.`);
      if (!(error instanceof HttpError) || error.status >= 500) setUnknown(true);
    } finally {
      if (!card && delivered.length && delivered.length < selected.length) setUnchecked([...unchecked, ...selected.slice(0, delivered.length).map(c => c.agent.id)]);
      await refresh(); setBusy(false);
    }
  }
  const names = selected.map(c => c.agent.label).join(' and ');
  return <section className="pane-actions" aria-label={card ? `Input for ${agent.label}` : 'Update working agents'}>
    {card ? <p className="zone-label"><span aria-hidden="true">⌨️</span> Input to {agent.label} · {run.status === 'paused' ? 'controller paused' : run.status === 'waiting' ? 'waiting at checkpoint' : 'run in progress'}{terminalTurn ? ' · terminal follow-up in progress' : turn?.status === 'finished' && ' · turn finished'}</p>
      : <div className="control-choices" role="group" aria-label="Update recipients">{choices.map(c => <label key={c.agent.id}>
        <input type="checkbox" disabled={busy || !!c.problem} checked={selected.includes(c)} onChange={e =>
          setUnchecked(e.target.checked ? unchecked.filter(id => id !== c.agent.id) : [...unchecked, c.agent.id])} />
        {c.agent.label}{c.problem && ` · ${c.problem}`}</label>)}</div>}
    <label>Add detail to this task<textarea aria-label={card ? `Add detail for ${agent.label}` : 'Add detail to this task'} rows={2} value={text} maxLength={1900} onChange={(e) => setText(e.target.value)} /></label>
    {terminalTurn ? <p className="fine">This update goes to the follow-up in {agent.label}’s terminal. The controller stays paused.</p>
      : run.discussion ? <p className="fine">Send more updates to the checked agents while they work. They answer independently. Submitted answers are final.</p>
      : run.stage ? <p className="fine">Sending an update stops further Stage relay handoffs. Inspect the work and take control after the turn.</p>
      : turn?.status !== 'finished' && <p className="fine">After the current task: {run.implementation ? turn?.input.handoff ? 'publish the assigned result, then review with the peer' : 'publish the assigned result, then stop' : run.planning ? 'continue the configured planning workflow' : 'stop after the instruction'}. This update does not change that choice.</p>}
    {active ? <div role="group" aria-label={`Input check for ${agent.label}`}>
      {requiresCheck && <Acknowledgement label={`I inspected ${names}’s terminal and intend this input`} checked={present} disabled={!!reason || busy} onChange={setPresent} lines={override?.lines ?? []}>
        I inspected the selected terminals and intend to send {terminalTurn ? 'this update to the current conversation' : 'input to this run'}.</Acknowledgement>}
      {reason && <p id={reasonId} className="fine" role="status">{reason}</p>}
    </div> : <p className="fine">Select {agent.label} to send input.</p>}
    <CommandButton type="button" disabled={off || !text.trim()} onClick={() => send('detail')}>Send update{names && ` to ${names}`}</CommandButton>
    {/* The selected card explains a blocker beside its check; another card says it here. */}
    {reason ? !active && <p className="fine" role="status">{reason}</p> : requiresCheck && !present && active && <p className="fine">Confirm your terminal inspection above.</p>}
    {!terminalTurn && !run.discussion && !run.stage && selected.length === 1 && <details className="pane-disclosure"><summary>Terminal controls</summary>
      <p className="fine">Inspect the capture and its time above. Use Send answer for the current question. The controller can continue automatically after this exact turn finishes. Updates and keys require review.</p>
      <label>Literal answer<textarea aria-label={`Literal answer for ${agent.label}`} rows={1} maxLength={1900} value={answer} onChange={(e) => setAnswer(e.target.value)} /></label>
      <div className="pane-buttons"><CommandButton disabled={off || !answer.trim()} onClick={() => send('answer')}>Send answer</CommandButton><CommandButton disabled={off} onClick={() => send('key', 'Enter')}>Enter</CommandButton><button disabled={off} onClick={() => setEscape(true)}>Esc…</button></div>
      {escape && <div className="notice"><p>Escape may dismiss the dialog or interrupt {agent.label}. An interrupted assignment requires reconciliation.</p><CommandButton disabled={off} onClick={() => send('key', 'Escape')}>Send Escape</CommandButton><button onClick={() => setEscape(false)}>Cancel</button></div>}
    </details>}
    {message && <p role="status">{message}</p>}
  </section>;
}

export function CheckpointControls({ token, checkpoint, disabled, refresh, override, viewEpoch }: {
  token: string; checkpoint: Checkpoint; disabled: boolean; refresh: () => Promise<void>; override: Override | null; viewEpoch: number;
}) {
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState('');
  const blocked = checkpoint.fault || Object.values(checkpoint.external).some((e) => e.state !== 'clear');
  const mounted = useMounted();
  // Clearing manual input is expected to change that hold. A changed checkpoint or view still cancels continuation, even if restored.
  const intent = JSON.stringify([token, checkpoint, disabled, viewEpoch]);
  const intentRef = useRef({ key: intent, revision: 0 });
  if (intentRef.current.key !== intent) intentRef.current = { key: intent, revision: intentRef.current.revision + 1 };
  if (checkpoint.kind === 'waiting' && !Object.keys(checkpoint.external).length) return null;
  async function confirm() {
    if (blocked || busy || disabled) return;
    setBusy(true); setMessage('');
    const revision = intentRef.current.revision;
    if (override) {
      try {
        await override.clear();
        if (!mounted.current) return;
        if (intentRef.current.revision !== revision) throw Error('Manual input was recorded, but the checkpoint or view changed. Inspect again; the controller was not continued.');
      } catch (error) {
        if (!mounted.current) return;
        setMessage(error instanceof Error ? error.message : 'Manual input could not be recorded. The controller was not continued.'); setBusy(false); await refresh(); return;
      }
    }
    try {
      await api(token, 'checkpoints', { body: { requestId: crypto.randomUUID(), runId: checkpoint.runId, commandId: checkpoint.commandId, expectedRevision: checkpoint.revision, action: checkpoint.kind === 'waiting' ? 'restore' : 'review_input', confirmReady: true } });
      setMessage('Checkpoint reconciled. Inspect the current controller state.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Checkpoint response unknown. Refresh before another action.'); }
    finally { setBusy(false); await refresh(); }
  }
  return <section className="notice" aria-label="Input checkpoint">
    <p>{blocked ? checkpoint.reason || 'Missing activity evidence; inspect the workers and take over if needed.' : 'The original result is validated. Check every checkout terminal, queued input and background writer before continuing.'}</p>
    {!blocked && <p className="fine">Continuing tells the controller every checkout writer is settled: empty prompts, no queued input.</p>}
    {!blocked && override && <><p className="fine">Continuing also accepts these manual-input consequences. This controller run is kept:</p>
      <ul aria-label="Consequences of continuing">{override.lines.map(line => <li key={line}>{line}</li>)}</ul></>}
    <CommandButton disabled={disabled || busy || blocked} onClick={() => confirm()}>{checkpoint.kind === 'waiting' ? 'Restore checkpoint' : 'Review input and continue'}</CommandButton>
    {message && <p role="status">{message}</p>}
  </section>;
}
