'use client';
import { CommandButton } from './CommandActivity';
import type { BlockedHandoff as Handoff } from '../contracts/workflow';

export function BlockedHandoff({ handoff, disabled, onRecheck }: { handoff: Handoff; disabled: boolean; onRecheck: () => Promise<void> }) {
  const summary = handoff.backgroundSummary;
  return <section className="notice" aria-label="Blocked handoff">
    <h3>Handoff pending</h3>
    <ul className="handoff-facts">
      <li>{handoff.publishedSha ? <>Published result observed at <code>{handoff.publishedSha.slice(0, 12)}</code>. It has not been accepted for relay.</> : 'No validated publication has been observed.'}</li>
      {handoff.publicationError && <li>Publication check: {handoff.publicationError}</li>}
      <li>Completion gate: {handoff.gate}</li>
      <li>Background state: {handoff.backgroundState}{summary && <> · Tasks: {summary.tasks ?? 'unknown'} · Scheduled wakeups: {summary.crons ?? 'unknown'}{summary.taskTypes.length > 0 && <> · Types: {summary.taskTypes.join(', ')}</>}</>}</li>
    </ul>
    <p className="fine">Recheck validates this turn’s completion, current workers, result and checkout; missing clear evidence keeps the run paused and the original command is never resent. Relaying tells the controller every checkout writer is settled: empty prompts, no queued input or background work.</p>
    <CommandButton disabled={disabled} onClick={onRecheck}>Recheck and relay</CommandButton>
  </section>;
}
