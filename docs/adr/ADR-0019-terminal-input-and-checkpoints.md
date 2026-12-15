# ADR-0019: Terminal input and evidence-bound checkpoints

> September 24 extension: ADR-0020 adds native keyboard-origin whole-run holds plus a durable server-wide manual barrier. Original correlation, fault and checkpoint restoration conditions remain; keyboard release never resumes a run.


Date: 2026-09-22. Status: implementation proposal from the approved terminal-input plan; installed-provider and physical-device acceptance remain open.

## December 14, 2026 amendment

An explicit Ask, Start or Send confirms the request on screen. Preserve server
readiness checks and additional consent for overrides, new branches and commits
that include existing work. Plan approval remains a distinct decision.

The owner can send detail to one or both active Discuss or Plan turns. Bind
each delivery to its own registration, command, native session and source turn.
Use consecutive run revisions and stop on refusal or uncertainty. Finish
collecting independent answers under the hold, then review input before closing
the discussion. A Stage update keeps the existing manual-input restriction
on further relay. No update changes the participants or grants a new task.

The toolbar interrupt is a single pane-directed Ctrl+C under the manual
keyboard barrier. Pause affected automation before writing, retain ownership
and inspect the terminal. Never infer cancellation or replay an uncertain key.

## December 13, 2026 amendment

[ADR-0017](ADR-0017-phase-orchestration-and-evidence.md#handoff-recovery-december-13-2026)
and [ADR-0020](ADR-0020-native-terminals.md#keyboard-recovery-amendment-december-13-2026)
supersede the manual-only continuation and blanket restart restrictions below.
During concurrent planning, each acknowledged author can receive a reply for
their own active draft. A verified reply followed by the original turn's valid
result can resume the saved policy. A write that overlaps completion still
requires inspection. Preserve the original checkpoint and invalidate its old
confirmation when the controller restarts. An authorized role change at a
waiting boundary updates only the recorded policy and next action.

### Returning from Terminal to Control

Codex can report the same native start again when the owner adds detail during
a turn. A new sequence number in the same observation stream leaves the original
receipt valid when the rest of the start, including the prompt, is identical.

When keyboard input leaves a modern assignment paused, the owner can send an
inspected text update to a later, active terminal prompt in the same CLI
conversation. Keep the assigned command, registration, session and source turn
intact. Bind the update separately to the new source turn and start time.
Recheck the foreground CLI, pane, checkout, live hook and pairing slot before
typing. A display badge alone cannot identify the recipient. The input check
also covers the listed keyboards. This path preserves the pause and any fault,
grants no handoff authority and cannot answer a checkpoint or send keys.
Explicit Pause, Stage, Discuss and human objections retain their restrictions.

## Decision

A running modern Plan, Implementation or standalone assignment may receive an explicit human update, literal answer, Enter, or separately confirmed Escape. The current holder alone is eligible. The composer remains editable when delivery is blocked. The original assignment's follow-up policy stays frozen; an update adds no commit, review, branch or integration authority. Legacy staging keeps its existing contract.

Input is a separate durable interaction, never a new CommandRecord or assignment. Its request ID, run, command, registration, exact acknowledged native session/turn and hold revision must match. Before terminal bytes, an immediate SQLite transaction reserves the input and a hold covering the entire run/index. Exact duplicates return the existing receipt; conflicting duplicates fail. A preflight refusal sends nothing. Any failure after transport starts is uncertain and is never replayed. Restart retains ownership and invalidates live recovery evidence.

The hold is distinct from human pause. It blocks peer dispatch, no-successor release and automatic Plan approval. An exact original completion must still carry its valid publication or captured Plan result and source-specific settled/background evidence. The controller records that result once and saves the disposition it would otherwise apply. Only **Review input and continue**, with fresh confirmation of all writers and empty prompts, may apply that disposition once.

Neither equal prompt text nor a reservation identifies a later native prompt. Existing Codex same-turn steering retains only its original verified binding. An uncorrelated/new turn during an unfinished assignment faults the run; a later completion cannot repair that missing authority. Claude's ordinary prompt-submission hooks are not a universal dialog-answer acknowledgment. Enter and Escape are transport receipts, not semantic success.

## Transitions

| Event/state | Result and permitted next action |
| --- | --- |
| Valid update/answer/key to current acknowledged holder | Reserve whole-run hold, then type; no new assignment or marker |
| Stale target/revision, nonholder, unknown binding or concurrent input | Refuse before bytes |
| Preflight refusal | Record rejection; remove only this reservation's hold, preserving earlier input or concurrent faults |
| Transport begins then fails, or host restarts | Durable uncertainty; inspect and deliberately take over, never retry |
| Original valid completion under an input hold | Capture original result/disposition; stay paused and retain ownership |
| Original completion has missing/invalid result, unknown background work, interruption or unrelated native work | Fault; no resumable input checkpoint |
| Review input and continue at unchanged validated checkpoint | Apply saved complete/automatic/manual/Plan disposition once, preserving budget and approval policy |
| Unrelated native work after an already validated waiting checkpoint | Pause; separately observe exact external start/completion and all writers |
| Restore checkpoint after that external work settles without changed content, identities or evidence | Return to waiting, send nothing, preserve counters; next progression requires an explicit action |
| Missing external start/finish, conflicting evidence, new instance, changed files/result/Plan, restart or old paused run without checkpoint | Refuse restore; retain ownership for deliberate takeover |
| Duplicate checkpoint confirmation | Return prior decision; never repeat a transition |

A checkpoint records its capture time and includes the exact finished command, saved result and pending disposition/policy, checkout fingerprint/branch, eligible checkout agents, CLI registrations and process baselines. Restoration revalidates files, original result/Plan artifacts, current inventory, native settlement and background evidence. External starts must be newer than the checkpoint; delayed older evidence cannot authorize restoration. Native observations invalidate stale confirmations before asynchronous checks. It does not revive an unfinished assignment or reset the automatic budget. Unknown/unidentified checkout panes prevent capture. Reconciliation remains observational plus human confirmation, not OS isolation or proof against hidden external writers.

## Squash advice

The Projects integration preview may ask an eligible, settled agent for read-only ordered batch endpoints and messages, rationale and dependencies. The prompt names exact source/target revisions and the prior batch baseline. This is an ordinary standalone instruction with existing readiness and ownership checks. Output stays literal agent text. Humans copy the proposed endpoint/message and obtain a new preview and confirmation for each batch. No advice grants integration authority; stale, conflicting and uncertain operations retain existing refusal behavior.

## Deferred

Reliable native input acknowledgments, semantic dialog recognition, automatic permissions, queued-turn reassignment, autonomous app mutations, N-agent rollout and unattended recovery are not introduced. Installed-version observations must be recorded separately from fake lifecycle and harmless tmux tests; unsupported/unverified providers require manual inspection and fail-closed recovery.
