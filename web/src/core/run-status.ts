import type { Checkpoint } from "../contracts/interactions";
import type { RelayRun } from "../contracts/workflow";

/** The one next step the console offers for the run that owns a checkout. Every value only navigates or pauses, except `next_turn`,
 * which is the existing explicit, readiness-confirmed continuation. */
export type RunStep = "inspect_handoff" | "inspect_checkpoint" | "take_control" | "review_plan" | "next_turn" | "pause";
export function runGuidance(step?: RunStep): string {
  switch (step) {
    case 'review_plan': return 'Review the plan in Activity.';
    case 'next_turn': return 'Check readiness in Activity before choosing Next turn.';
    case 'inspect_checkpoint': return 'Inspect the checkpoint in Activity.';
    case 'inspect_handoff': return 'Inspect the queued handoff in Activity.';
    default: return 'Inspect the terminals and review Control access.';
  }
}

export interface RunStatus { phrase: string; step: RunStep }

/** What the owned run is doing, as one phrase, and its next step. A state with no known continuation offers takeover, never one. */
export function runStatus(run: RelayRun, checkpoints: Checkpoint[]): RunStatus {
  if (run.recovery) return { phrase: run.recovery.state === 'confirm' ? run.recovery.next : run.recovery.detail, step: 'inspect_handoff' };
  const label = (id: string) => run.participants.find((p) => p.id === id)?.label ?? id;
  const next = run.implementation?.next;
  if (run.status === "paused") {
    if (next && run.implementation?.latestPublication?.entry.commandId === run.currentCommandId)
      return { phrase: `Result received; ${label(next.agentId)}’s ${next.action === "work" ? "work" : "review"} is paused.`, step: "inspect_handoff" };
    const held = !!run.blockedHandoff || checkpoints.some((cp) => cp.runId === run.id && cp.commandId === run.currentCommandId);
    return held ? { phrase: "Controller paused · inspect the checkpoint", step: "inspect_checkpoint" }
      : { phrase: "Controller paused", step: "take_control" };
  }
  if (run.status === "waiting") {
    const plan = run.planning; const current = plan?.current;
    if (plan && current && !run.implementation && !plan.next) {
      const agreed = current.briefRevision === plan.briefRevision && !Object.keys(plan.objections).length && plan.required.every((id) => plan.endorsements[id] === current.revision);
      const state = agreed ? plan.required.length === 1 ? "Plan ready (solo)" : "Plan agreed" : "Plan under review";
      return { phrase: `${state} · v${current.revision} — waiting for your decision`, step: "review_plan" };
    }
    if (run.implementation || plan?.next) return { phrase: "Controller waiting for your Next turn", step: "next_turn" };
    return { phrase: "Controller waiting for you", step: "take_control" };
  }
  return { phrase: "Controller is driving the agents", step: "pause" };
}
