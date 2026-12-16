import { runGuidance, type RunStep } from './run-status';
import type { ManualSession } from '../contracts/terminals';

/** Stopped typing in an unowned checkout can be reviewed with the next action. Older
 * grants lack frame receipts. This is display only and never settles a grant. */
export function reviewOnNextAction(period: ManualSession): boolean {
  return !!period.scope && !period.live && !period.runs.length && period.writers.length > 0 &&
    period.writers.every(({ live, identity, frames }) => !live && !!identity &&
      (!frames || (frames.uncertain === 0 && frames.admitted === frames.confirmed + frames.refused)));
}

/** What currently holds Control for the selected checkout, and what to watch for when taking it, as read-only notes for the one Control
 * access panel. Presentation only: nothing here grants or confirms anything. Taking control is the user's call; these notes say what
 * it cannot undo or see, and which holds its one confirmation clears. Each of those steps keeps its own request and server checks. */
export type ControlScope = 'server' | 'checkout';
export interface ControlItem {
  id: string; scope: ControlScope;
  /** Needs a human decision (shown with the attention marker). */
  attention: boolean;
  /** The one Take control confirmation clears it; otherwise the note names what to watch for, or the real blocker and its route. */
  takeControl: boolean;
  short: string;
  text: string;
}
export interface ControlInput {
  /** Aggregate server-reported writers, or null when no manual period exists. */
  keyboard: { kind: 'this-browser' | 'this-browser-elsewhere' | 'other-browser' | 'unresolved'; label: string } | null;
  /** Manual-input records: a live period has one or more writers; stopped periods need reconciliation. */
  manual: { live: boolean; runs: number; scope?: string }[];
  /** Actions still require acknowledgement even while Access has no immediate decision. */
  reviewOnAction?: boolean;
  /** This checkout's owned run, if any. */
  run: { status: string; step?: RunStep } | null;
  /** Other worktrees whose runs a server-wide hold affects. */
  otherWorktrees: string[];
  unknownRequest: boolean; transportHold: boolean;
  /** Agent labels by condition. */
  resetAgents: string[]; unknownAgents: string[]; unknownActivity: string[];
  inputBlocks: { agentId: string; label: string; reason: string }[];
  /** The selected agent's own reason (unregistered, no capture), or empty. */
  agentReason: string;
  setupReason: string; stale: boolean; checking: boolean; inputEnabled: boolean;
}
export interface ControlSummary { summary: string; attention: boolean; items: ControlItem[] }

const list = (labels: string[]) => labels.join(', ');

export function controlItems(input: ControlInput): ControlSummary {
  const items: ControlItem[] = [];
  const add = (id: string, scope: ControlScope, attention: boolean, takeControl: boolean, short: string, text: string) => items.push({ id, scope, attention, takeControl, short, text });
  const k = input.keyboard;
  const manualScope = input.manual.some(m => !m.scope) ? 'server' : 'checkout';
  const unresolved = input.manual.filter((m) => !m.live);
  if (k?.kind === 'this-browser') add('keyboard', manualScope, false, false, `Typing in ${k.label}`, `You are typing in ${k.label}. Confirming an action stops typing and acknowledges the input before the action runs.`);
  else if (k && k.kind !== 'unresolved') add('keyboard', manualScope, true, false, `Typing in ${k.label}`, `Input is active in ${k.label}. Every terminal can type at the same time. Confirming an action stops the listed writers and acknowledges their input.`);
  if (unresolved.length && input.reviewOnAction) add('manual', 'checkout', false, true, 'Previous typing', 'Typing has stopped. Review the earlier input when confirming your next action.');
  else if (unresolved.length) add('manual', manualScope, true, true, 'Earlier input needs reconciliation', `Earlier input may have run commands or left work running. Inspect the terminals. Taking control or confirming your next action lifts the ${manualScope === 'server' ? 'server-wide' : 'checkout'} hold.`);
  // A worktree-scoped period reaches another worktree only through a run whose frozen participants include its target.
  if ((k || input.manual.length) && input.otherWorktrees.length) add('scope', manualScope, false, false, 'Other affected worktrees', `${manualScope === 'server' ? 'This server-wide hold' : 'This worktree’s manual-input hold'} also affects runs in ${list(input.otherWorktrees)}.`);
  const status = input.run?.status;
  if (status === 'running') add('workflow', 'checkout', false, true, 'Controller running', 'Taking control ends the run. The agent may still be working. Check its terminal before sending.');
  else if (status === 'waiting') add('workflow', 'checkout', true, true, 'Controller waiting', `${runGuidance(input.run?.step)} Taking control ends the run.`);
  else if (status === 'paused') add('workflow', 'checkout', true, true, 'Controller paused', `The paused run still holds this checkout. The agent may still be working. ${runGuidance(input.run?.step)} Taking control ends the run.`);
  if (input.unknownRequest) add('request', 'checkout', true, true, 'Request delivery uncertain', 'The request may have reached the terminal. Inspect it before sending again.');
  if (input.transportHold) add('delivery', 'checkout', true, true, 'Earlier delivery uncertain', 'An earlier delivery may have left partial input. Inspect the terminal before typing.');
  if (input.resetAgents.length) add('identity', 'checkout', true, false, `CLI identity changed for ${list(input.resetAgents)}`, `Recheck ${list(input.resetAgents)} to find the current CLI.`);
  // Common after a backend restart and not a hold by itself; the holds it can block (manual input, checkpoints) raise their own attention.
  if (input.unknownActivity.length) add('activity', 'checkout', false, false, 'Activity unknown', `${list(input.unknownActivity)} may still be working. Check for an empty prompt and finished background work before marking an agent ready.`);
  if (input.stale) add('stale', 'checkout', false, false, 'Console out of date', 'The console is not current. Wait for it to reconnect.');
  if (input.checking) add('checking', 'checkout', false, false, 'Rechecking', 'Recheck is running.');
  if (!input.inputEnabled) add('read-only', 'server', false, false, 'Read-only console', 'Read-only console: the host has disabled input.');
  if (input.setupReason) add('setup', 'checkout', false, false, 'Worktree setup needs inspection', input.setupReason);
  for (const block of input.inputBlocks) add(`input:${block.agentId}`, 'checkout', false, false, `Input blocked for ${block.label}`, `${block.label}: ${block.reason}`);
  if (input.unknownAgents.length) add('process', 'checkout', false, false, `Unconfirmed CLI process for ${list(input.unknownAgents)}`, `The host cannot confirm the CLI process for ${list(input.unknownAgents)}. Recheck.`);
  if (input.agentReason) add('agent', 'checkout', false, false, 'Agent needs recheck', input.agentReason);
  const affected = unresolved.reduce((n, m) => n + m.runs, 0);
  // Who holds this checkout's workflow is one of two: the system (the controller's run, in any state) or you. A hold worth naming follows it.
  const holder = status === 'running' || status === 'waiting' || status === 'paused' ? 'system' : 'you';
  const prior = unresolved.length && !input.reviewOnAction ? `manual input unresolved${affected ? ` · ${affected} affected run${affected === 1 ? '' : 's'}` : ''}` : '';
  const typing = k && k.kind !== 'unresolved' ? `typing in ${k.label}${k.kind === 'this-browser' ? ' (this browser)' : ''}` : '';
  const detail = [prior, typing].filter(Boolean).join(' · ') || (status === 'paused' ? 'paused' : status === 'waiting' ? 'waiting for you' : '');
  const summary = detail ? `${holder} · ${detail}` : holder;
  return { summary, attention: items.some((item) => item.attention), items };
}
