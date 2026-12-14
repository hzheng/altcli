import { expect, test } from "vitest";
import type { Checkpoint } from "../contracts/interactions";
import type { RelayRun } from "../contracts/workflow";
import { runStatus } from "./run-status";

const participants = [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }];
const run = (more: Record<string, unknown>) => ({ id: "run", currentCommandId: "command", participants, status: "running", ...more }) as unknown as RelayRun;
const publication = { entry: { commandId: "command" } };
const checkpoint = { runId: "run", commandId: "command" } as Checkpoint;
const plan = (more: Record<string, unknown> = {}) => ({ current: { revision: 3, briefRevision: 1 }, briefRevision: 1, objections: {}, required: ["codex", "claude"],
  endorsements: { codex: 3, claude: 3 }, next: null, ...more });

test("a paused run names a queued handoff, a checkpoint to inspect, or takeover", () => {
  expect(runStatus(run({ status: "paused", implementation: { next: { agentId: "codex", action: "review" }, latestPublication: publication } }), []))
    .toEqual({ phrase: "Result received; Codex’s review is paused.", step: "inspect_handoff" });
  expect(runStatus(run({ status: "paused", implementation: { next: { agentId: "claude", action: "work" }, latestPublication: publication } }), []).phrase).toBe("Result received; Claude’s work is paused.");
  // A queued successor for an older command is not this turn's result.
  expect(runStatus(run({ status: "paused", implementation: { next: { agentId: "codex", action: "review" }, latestPublication: { entry: { commandId: "older" } } } }), []).step).toBe("take_control");
  expect(runStatus(run({ status: "paused", blockedHandoff: { revision: 1 } }), [])).toEqual({ phrase: "Controller paused · inspect the checkpoint", step: "inspect_checkpoint" });
  expect(runStatus(run({ status: "paused" }), [checkpoint]).step).toBe("inspect_checkpoint");
  expect(runStatus(run({ status: "paused" }), [{ ...checkpoint, commandId: "older" }]))
    .toEqual({ phrase: "Controller paused", step: "take_control" });
});
test("a waiting Plan asks for a decision; other waiting runs offer Next turn only with a continuation", () => {
  expect(runStatus(run({ status: "waiting", planning: plan() }), [])).toEqual({ phrase: "Plan agreed · v3 — waiting for your decision", step: "review_plan" });
  expect(runStatus(run({ status: "waiting", planning: plan({ required: ["codex"], endorsements: { codex: 3 } }) }), []).phrase).toBe("Plan ready (solo) · v3 — waiting for your decision");
  expect(runStatus(run({ status: "waiting", planning: plan({ objections: { claude: "Scope" } }) }), []).phrase).toBe("Plan under review · v3 — waiting for your decision");
  expect(runStatus(run({ status: "waiting", planning: plan({ next: { agentId: "claude", action: "review" } }) }), []).step).toBe("next_turn");
  expect(runStatus(run({ status: "waiting", implementation: {} }), [])).toEqual({ phrase: "Controller waiting for your Next turn", step: "next_turn" });
  expect(runStatus(run({ status: "waiting" }), []).step).toBe("take_control");
});
test("a running run offers Pause, which never interrupts a worker", () => {
  expect(runStatus(run({}), [])).toEqual({ phrase: "Controller is driving the agents", step: "pause" });
});
