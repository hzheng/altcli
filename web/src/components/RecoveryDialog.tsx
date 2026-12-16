'use client';
import { useEffect, useRef, useState } from 'react';
import { useRemembered } from '../client/memory';
import type { RelayRun } from '../contracts/workflow';
import { CommandButton } from './CommandActivity';

/** A view may open the decision. Only the confirmation button submits its exact revision. */
export function RecoveryDialog({ run, disabled, onAction, inspect }: {
  run: RelayRun; disabled: boolean; onAction: (operation: 'resume' | 'inspect') => Promise<void>; inspect: () => void;
}) {
  const recovery = run.recovery!;
  const dialog = useRef<HTMLDialogElement>(null);
  const keepPaused = useRef<HTMLButtonElement>(null);
  const [dismissed, setDismissed] = useRemembered(`dismissed:${run.id}:${run.currentCommandId}`, false);
  const [displayed, setDisplayed] = useState(recovery.revision);
  const changed = displayed !== recovery.revision;
  const confirm = recovery.state === 'confirm';
  const planning = !!run.planning && !run.planning.frozen && run.planning.next;
  const finish = run.interaction?.disposition === 'complete';
  const title = finish ? 'Finish this run?' : recovery.recipient ? `Continue${planning ? ' planning' : ''} with ${recovery.recipient}?` : 'Continue this run?';
  const close = () => { dialog.current?.close(); setDismissed(true); };
  function show(revision: string) {
    setDisplayed(revision);
    dialog.current?.showModal();
    keepPaused.current?.focus();
  }
  useEffect(() => {
    if (!dismissed && confirm && !disabled && !dialog.current?.open) {
      show(recovery.revision);
    }
  }, [dismissed, confirm, disabled, recovery.revision]);
  return <section className="notice" aria-label="Handoff recovery">
    <p>{recovery.detail} {recovery.next}</p>
    <div className="row-tools">
      {confirm ? <button type="button" disabled={disabled} onClick={() => show(recovery.revision)}>Review handoff…</button>
        : <CommandButton disabled={disabled} onClick={() => onAction('inspect')}>Recheck handoff</CommandButton>}
      <button type="button" onClick={inspect}>Inspect details</button>
    </div>
    <dialog className="recovery-dialog" ref={dialog} aria-label={title} onCancel={close}>
      <h2>{title}</h2>
      <p className="mono">{run.repository}</p>
      {changed && <p role="alert">Input or activity changed. Review the updated handoff before continuing.</p>}
      <p>{recovery.result} {recovery.detail}</p>
      {!!recovery.writers.length && <ul>{recovery.writers.map((line, i) => <li key={i}>{line}</li>)}</ul>}
      <p>Check for unfinished typing and queued prompts. Continuing stops the listed live keyboards and verifies the saved result again.</p>
      <p><strong>{recovery.next}</strong></p>
      <p className="fine">Take control in Control access ends the run and cancels its queued handoff.</p>
      <div className="row-tools">
        {changed && confirm ? <button type="button" onClick={() => setDisplayed(recovery.revision)}>Review updated input</button>
          : <CommandButton disabled={disabled || changed || !confirm} onClick={async () => { close(); await onAction('resume'); }}>
            {finish ? 'Finish this run' : recovery.recipient ? `Continue with ${recovery.recipient}` : 'Continue this run'}</CommandButton>}
        <button type="button" ref={keepPaused} onClick={close}>Keep paused</button>
        <button type="button" onClick={() => { close(); inspect(); }}>Inspect details</button>
      </div>
    </dialog>
  </section>;
}
