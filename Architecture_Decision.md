# AltCLI architecture decisions

**December 13, 2026.** [Shared Control and discussion](#shared-control-and-discussion)
records D58–D61. The local console shares one request across the checked agents.
With two participants, Discuss starts both answers together and Plan starts
both initial drafts together. Later Plan turns and implementation run one at a time.

The December amendments extend Stage relay to task branches and define startup recovery
for managed conversations. Schema 25 records the agent and its provider history. Schema
26 persists host preferences for recovery and new Stage relay runs. [Stage relay](docs/adr/ADR-0014-commit-relay-and-deprecation.md#task-branch-stage-relay-december-5-2026) · [Recovery](docs/adr/ADR-0021-project-entry-and-agent-launch.md#december-7-amendment--startup-recovery)

The [CLI installations amendment to ADR-0021](docs/adr/ADR-0021-project-entry-and-agent-launch.md#cli-installations) covers live host defaults and owner-confirmed upgrades of recognized installations.

**Updated October 2, 2026:** the [ADR-0022 amendment](docs/adr/ADR-0022-app-wide-ai-instances.md#october-2-amendment-attention-first-background-assistant) (D56) accepts an attention-first Background assistant. Deterministic attention, the Agents tab, role profiles, shared read contracts and the assessment validator are implemented locally (schema 22); the Background runtime now adds a recorded private tmux runner, bounded Claude jobs and explicit lifecycle controls (schema 23). D57 adds owner-confirmed/delegated actions and a durable Log (schema 24).

**Updated October 1, 2026:** [ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md) (D54) accepts registered repositories, app-created task workspaces, recorded agent membership and a dedicated tmux endpoint in place of discovery-based enrollment. Its registry, settled-store upgrade gate and migration (schema 20) are implemented locally; listing, admission, the socket and the UI still behave as before until its later increments land. Also October 1: an [ADR-0020 amendment](docs/adr/ADR-0020-native-terminals.md#october-1-amendment-worktree-scoped-manual-input) (D55) scopes manual-input holds to the target's worktree with pane-directed workspace input; implemented locally (schema 21), with installed-host acceptance open.

**Updated September 27, 2026:** the uncommitted relay is now branch-scoped **Stage relay** on main/default (ADR-0014, D51), and linked task worktrees can be updated from main and renamed in place, while directory move remains unimplemented design (ADR-0013, D52). **Updated September 19, 2026.** The new local Implementation path implements the
commit contract of ADR-0014, solo/peer/fixed-role policies of ADR-0015, and the
confirmed new-branch exception of ADR-0013. The project-centered entry layer adds
Git common-directory identity, complete worktree inventory and explicit task-worktree
creation. SQLite v8 retains uncertain creation/removal operations while preserving the v5 mapping of
historical pairs into groups and guards against an implementation-only scheduler
opening phase-aware runs. ADR-0011 remains the lifecycle/ownership
boundary and the legacy staging contract. The local Plan path now supports two concurrent initial
drafts, captured plan documents, exact-version endorsements and the approval
gate of ADR-0016, using ADR-0017's ownership and transition invariants. Larger
rosters, native plan-mode integrations and remote paths remain future direction;
installed-host acceptance remains outstanding.

The current execution boundary is **[ADR-0011](docs/adr/ADR-0011-server-owned-relay-runs.md)**.
Earlier records explain the design's evolution; their superseded statements are
not claims about the current implementation.

| Record | Current interpretation |
| --- | --- |
| [ADR-0001](docs/adr/ADR-0001-tmux-web-controller.md) | External tmux controller; human-first workflow, optional terminal extension and later supervisor |
| [ADR-0002](docs/adr/ADR-0002-typescript-web-stack.md) | TypeScript web stack, web workspace and SQLite; root wrapper later removed |
| [ADR-0003](docs/adr/ADR-0003-manual-dispatch-boundary.md) | Original manual ownership and uncertain-delivery contract; extended by later records |
| [ADR-0004](docs/adr/ADR-0004-observed-process-identity-and-console-registration.md) | Observed process checks and explicit pane registration; instance generations added by ADR-0011 |
| [ADR-0005](docs/adr/ADR-0005-projects-relay-pairs-and-per-worktree-turns.md) | Multiple sessions and named pairs; actual Git root/index identity now required by ADR-0011 |
| [ADR-0006](docs/adr/ADR-0006-no-root-manifest.md) | Only web/package.json; root scripts run repository operations |
| [ADR-0007](docs/adr/ADR-0007-tmux-by-default.md) | tmux product default; host read-only switch and separate mock testing |
| [ADR-0008](docs/adr/ADR-0008-deliveries-settle-themselves.md) | Delivery-only holds remain transport details; superseded as execution authority by ADR-0011 |
| [ADR-0009](docs/adr/ADR-0009-turn-complete-events-from-cli-hooks.md) | Original hook channel; informational-only and prompt-inference assumptions superseded |
| [ADR-0010](docs/adr/ADR-0010-outcome-line-and-auto-relay.md) | Defines the skill's final outcome line; browser scheduler and transcript fallback superseded |
| [ADR-0011](docs/adr/ADR-0011-server-owned-relay-runs.md) | Server-owned runs, explicit immutable pairs, correlated events, persistent execution ownership and safe config installation |

See [ROADMAP.md](ROADMAP.md) for implementation versus remaining acceptance;
executed checks are recorded in each change's commit message. Original roadmap/ADR documents
remain under [docs/history/2026-09-13](docs/history/2026-09-13/), and pre-hardening
operating documents under [docs/history/2026-09-16-pre-hardening](docs/history/2026-09-16-pre-hardening/).

## Native terminal and launch extension

[ADR-0020](docs/adr/ADR-0020-native-terminals.md) and
[ADR-0021](docs/adr/ADR-0021-project-entry-and-agent-launch.md) describe the approved
native terminal, launch preview and captured-text fallback. Setup enables terminal and
launch access for a new host configuration. Independent browser writers hold automation
in the affected worktree, with a host-wide fallback when its scope is unknown (D55).
Host-backed image attachments are implemented for the input surfaces in D53.
Installed-host and device acceptance is tracked in the [testing guide](docs/TESTING.md).

<a id="accepted-collaboration-direction-not-yet-implemented"></a>

## Accepted collaboration direction

The submitted design is owned by the ADRs and guides below; there is no required
standalone collaboration draft. Their implementation updates identify local
Plan/Implementation support; remote publication and other unimplemented portions
remain design direction. Recommendations and open choices retain their labels.
The historical staging compatibility baseline remains `46f228b16658cd120515e717558d1def2e6e6a57`.

| Record | Decision owned here |
| --- | --- |
| [ADR-0012](docs/adr/ADR-0012-workspace-discovery-and-groups.md) | Project-centered discovery, worktrees and explicit groups |
| [ADR-0013](docs/adr/ADR-0013-confirmed-branch-setup.md) | Confirmed branch checkout and task-worktree creation |
| [ADR-0014](docs/adr/ADR-0014-commit-relay-and-deprecation.md) | Commit relay; the uncommitted relay, formerly deprecated, is branch-scoped Stage relay on task branches and main/default |
| [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md) | Shared collaboration policies and solo execution |
| [ADR-0016](docs/adr/ADR-0016-plan-phase-and-approval.md) | Optional Plan phase and explicit implementation approval |
| [ADR-0017](docs/adr/ADR-0017-phase-orchestration-and-evidence.md) | Phase-aware orchestration, evidence, and recovery |
| [ADR-0018](docs/adr/ADR-0018-remote-publication-and-history.md) | Optional remote publication and deliberate history retention |
| [ADR-0019](docs/adr/ADR-0019-terminal-input-and-checkpoints.md) | Explicit terminal input, whole-run holds and evidence-bound checkpoint recovery |

Read [WORKFLOWS](docs/WORKFLOWS.md) for vocabulary and UI; [ROADMAP](ROADMAP.md#migration-and-implementation-sequence) for delivery order; [TESTING](docs/TESTING.md#acceptance-scenarios) for the complete acceptance catalog; [SECURITY](docs/SECURITY.md#validation-and-permissions) for validation boundaries; and [OPEN-DECISIONS](docs/OPEN-DECISIONS.md) for unresolved choices. [DESIGN-MIGRATION](docs/DESIGN-MIGRATION.md) maps the retired draft's sections and decision IDs to their maintained homes.

ADR-0001 through ADR-0011 remain historical/current-runtime records without being rewritten to pretend new features shipped. ADR-0013 owns the confirmed branch/worktree setup exceptions; the legacy staging path still performs no controller Git mutation. Historical `repository` fields and pair IDs retain their worktree-scoped meaning; project navigation does not rewrite frozen runs or vendor event pairing.

### Shared Control and discussion

**Implemented locally, December 13, 2026.** Each worktree has one [Control pane](docs/WORKFLOWS.md#shared-control).
Terminal focus controls observation. The request, participants and roles determine the work.

| Decision | Local behavior |
| --- | --- |
| [D58 · Shared request](docs/adr/ADR-0015-collaboration-policies-and-solo.md#shared-control-for-a-worktree) | Each participant gets the original request on their first assigned turn. [Stage and Commit reviewers](docs/adr/ADR-0014-commit-relay-and-deprecation.md#shared-intent-on-implementation-turns) receive it alongside the incoming change. |
| [D59 · Discuss](docs/adr/ADR-0017-phase-orchestration-and-evidence.md#independent-discussion-answers) | One or two agents answer independently. With two, neither waits for the other’s answer. The controller waits for all dispatched turns and pauses on failure or uncertainty. Only the owner can start a follow-up. |
| [D28 · Initial drafts](docs/adr/ADR-0017-phase-orchestration-and-evidence.md) | Two planners draft concurrently even under manual continuation. One planner combines both verified drafts. Reviews and revisions then alternate. Solo planning produces one recommendation. |
| [D60 · Plan & Implement](docs/adr/ADR-0016-plan-phase-and-approval.md#implementation-policy-and-scope) | Entry into implementation requires the authorized plan, an explicit eligible Stage or Commit choice and branch consent. Only one agent acts at a time. |
| [D61 · Handoff recovery](docs/adr/ADR-0017-phase-orchestration-and-evidence.md#handoff-recovery-december-13-2026) | Recover authorized unsent work once. Preserve owner decisions and inspect ambiguous sends. |

See the [collaboration checks](docs/TESTING.md#shared-control-and-collaboration) for release validation.

## Registered repositories and task workspaces

[ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md) makes records, not observation,
decide membership: owners register repositories with a confirmed base checkout and integration branch, AltCLI
creates and records task workspaces and the agents it launches, and inspection reports their condition. It amends
ADR-0004, ADR-0012, ADR-0013, ADR-0014 (Stage relay's product entry), ADR-0020, ADR-0021 and ADR-0022, and
resolves the app-owned socket choice. Increments I0 and I1 are implemented locally; I2–I7 are listed with their
status in the ADR and the [roadmap](ROADMAP.md#registered-repositories-and-task-workspaces).

<a id="proposed-app-wide-assistance-not-implemented"></a>

## App-wide assistance: A1, attention and proposed direction

The September 30 [selective integration](docs/DESIGN-MIGRATION.md#september-30-selective-next-step-integration)
records the broader proposed architecture from the next-step source. The Global AI A1
read increment is implemented; [GLOBAL-AI](docs/GLOBAL-AI.md) describes its current
behavior and outstanding provider/device acceptance. Since October 2 (D56), deterministic
attention, the Agents tab, role profiles and shared read contracts are also implemented
([guide](docs/BACKGROUND-ASSISTANT.md)). Background jobs and current AI explanations are implemented locally. Owner-configured phone notices and setup items share the Attention reconciliation transaction. Local Codex and Claude Code qualification applies only to Background. The Background wait is configurable independently of phone delivery. See the December 15 amendments to ADR-0021 through ADR-0023. D57 adds confirmed/delegated Background effects and a database Log (schema 24). Source-attributed acceptance
is preserved in [provenance](docs/SOURCES.md#september-30-next-step-design-source);
neither these records nor A1 grant delegated authority.

| Record | Responsibility and implementation status |
| --- | --- |
| [ADR-0022](docs/adr/ADR-0022-app-wide-ai-instances.md) | Separate Global AI and Background assistant instances, lifecycle, bounded jobs and notifications. Implemented: the Global AI A1 read increment ([guide](docs/GLOBAL-AI.md)) and, per its October 2 amendment, deterministic attention and the Agents tab ([guide](docs/BACKGROUND-ASSISTANT.md)). Implemented locally: the opt-in Background runtime with Claude Code and locally qualified Codex adapters |
| [ADR-0023](docs/adr/ADR-0023-app-tools-and-delegated-authority.md) | Shared app tools, authenticated principals and explicit delegated authority. Implemented: read-only tools with output schemas, read principals and the assessment validator. Background has scoped jobs, owner-confirmed or explicitly delegated effects and a durable action Log (D57) |

Optional app-wide assistance is distinct from a mandatory third reviewer,
controller replacement or enabling larger Plan/Implementation groups. Existing
human approval, lifecycle evidence, branch consent and ownership rules remain.
That integration left the D01–D53 ledger unchanged (D56 later recorded the endorsed attention-first plan); source N decisions are mapped separately
rather than promoted into accepted decisions. See the
[roadmap](ROADMAP.md#proposed-app-wide-assistance-and-completion-work),
[open choices](docs/OPEN-DECISIONS.md#proposed-app-wide-assistance-and-completion-choices)
and [planned checks](docs/TESTING.md#proposed-app-wide-assistance-and-completion-checks).

## Scope and decision status

This registry preserves the submitted design's decision IDs and status distinctions after migration into maintained documents. Project-centered task groups, solo operation, optional Plan, committed Implementation, human checkpoints, and confirmed branch/worktree setup are the direction. Quota policy and product-name selection remain out of scope; agent, adapter, and model identity remain relevant to attribution and capabilities. Source and historical versions are provenance, not required reading dependencies. Executed checks are recorded in commit messages; this registry does not claim installed-host acceptance.

Use these labels when implementing:

| Label | Meaning |
| --- | --- |
| **Agreed direction** | A product or architecture choice established in the discussion. |
| **Working specification** | A concrete way to express the direction, including example fields, labels, and state names. Final serialization and APIs are not yet fixed. |
| **Implementation consequence** | A change logically required by the agreed design, but not a claim that the code already makes it. |
| **Open choice** | A policy or detail that still needs a deliberate decision. Do not silently choose it while implementing an unrelated feature. |
| **Recommendation** | A proposed default or ordering judgment. It is not retroactively labeled a user decision or an observed implementation fact. |
| **Reference-baseline fact** | Behavior verified in source at pinned commit `46f228b`. This does not certify installed-host behavior, completed tests, or a later revision; re-pin before applying the claim to another baseline. |
| **New or reaffirmed user requirement** | Project → worktree → task/group navigation, common-Git-directory identity, visible empty worktrees, explicit task-worktree creation under ~/.altcli, no registration UI, checkbox membership, inline names and user-prepared shared agent cwd. Selection is not capped at two; current execution remains one/two-member. |

### Decision ledger

| ID | Decision | Status |
| --- | --- | --- |
| D01 | Make commit-based relay the main long-term **implementation** handoff mechanism. | Agreed direction; scope clarified |
| D02 | The existing index/worktree (uncommitted) relay becomes **Stage relay**, the uncommitted peer-review workflow on a task branch, local `main` or the recorded default. Its protocol stays frozen and gains no new capabilities; branch scoping, a branch/HEAD binding and its labels wrap it. (Originally: deprecate it and remove it after commit relay passed host acceptance.) | September 27, 2026 branch binding. Task-branch entry added in the [December 5 amendment](docs/adr/ADR-0014-commit-relay-and-deprecation.md#task-branch-stage-relay-december-5-2026) |
| D03 | Use one recorded task branch and multiple completed-turn commits, not a PR per turn. Default/configured integration branches and literal `main` are creation bases only; integrate accepted results separately, preferably by squash. Planning does not require additional branches. | Integration-branch policy supersedes the earlier primary-branch opt-in; `main` always included since September 27, 2026; ADR-0013 |
| D04 | Record each implementation turn in AltCLI's append-only handoff journal (app data with export and pre-cleanup archiving); a tracked relay log is an explicit project preference, not the default (ADR-0014, September 20, 2026). Plan drafts are separate, ignored working documents. | Agreed direction; revised |
| D05 | In commit-based implementation, publish the new log entry and any permitted project changes in the same handoff commit. Planning turns do not commit. | Agreed direction; scope clarified |
| D06 | Record review judgment explicitly as `accept` or `object`; derive implementation changes from Git and plan changes from versioned document content. | Agreed direction; scope clarified |
| D07 | Distinguish work/proposal turns from reviews; a worker does not approve its own proposal. | Agreed direction |
| D08 | Use explicit revision identities and review ranges, not an unqualified instruction to review the latest commit. | Agreed direction |
| D09 | Support implementation peer relay and worker/reviewer cooperation through shared execution machinery and distinct policies. Shared-plan refinement uses peer relay initially. | Agreed direction; scope clarified |
| D10 | Keep roles and automatic-successor rules on the server for a run or phase. Buttons do not define lasting roles by themselves. | Agreed direction |
| D11 | Allow collaboration-policy or role changes only at an explicit turn boundary or after reconciliation. | Agreed direction |
| D12 | Separate local publication, remote synchronization, and optional PR integration. | Agreed direction |
| D13 | Committed implementation handoffs and versioned plan completions are phase-specific workflow records. Do not treat terminal activity, file existence, or uncorrelated hooks as authority. | Agreed direction; scope clarified |
| D14 | Preserve human control, bounded automation, duplicate suppression, uncertainty, and explicit recovery. | Agreed direction |
| D15 | Build incrementally, without introducing a third AI, native iOS app, or additional service as a prerequisite. | Agreed direction |
| D16 | Introduce optional **Plan** and **Implementation** phases, separate from collaboration policies. The UI may start in either phase. | Agreed direction |
| D17 | Support initial planning by an N-shaped group in one clean, user-prepared workspace, one assigned draft per participant, and a bounded concurrency cap. N may be 1; initial UI dispatch permits at most 2 members, with 3+ planning retained as a later enablement. | Retained N-capable direction plus latest rollout decision; see D28/D40 |
| D18 | Keep planning drafts in AltCLI's data directory, outside the checkout, so no project ignore rule is needed. Do not stage, force-add, commit, or create candidate branches during planning. | Agreed direction; revised September 21, 2026 from a narrowly ignored in-checkout directory ([ADR-0016](docs/adr/ADR-0016-plan-phase-and-approval.md)) |
| D19 | Withhold peer draft contents until all required initial drafts are finalized; document placement is not a read restriction. | Existing direction generalized to N planners |
| D20 | Preserve N initial drafts and refine one unified plan sequentially: N+1 app-managed working plan documents per task, independent of the number of review turns. | Existing direction generalized to N planners |
| D21 | Require exact-version endorsements from every required planner before multi-agent agreement. No majority/timeout shortcut. N=1 produces a solo plan-ready result, not independent consensus; its approval checkpoint still applies. | Existing invariant extended to solo and later N-party planning |
| D22 | Separate automatic collaboration from **Require my approval before implementation**. The latter is a run-level checkpoint, not a third mode. | Agreed direction |
| D23 | With prior authorization and the checkpoint disabled, agreement may lead automatically into the configured implementation workflow. Unknown state and out-of-scope decisions still stop progression. | Agreed direction |
| D24 | Preserve a frozen final-plan snapshot and its authorization record when entering implementation, even if working draft files are later discarded. | Design refinement from the latest discussion |
| D25 | Share the controller, identity, versioning, budgets, and recovery machinery; use phase-specific permissions, result validation, and storage. | Agreed direction |
| D26 | Concurrent planning is a narrow disjoint-file exception, not permission for simultaneous edits to the unified plan, shared index, a tracked log, or project content. | Implementation consequence |
| D27 | Build commit relay before Plan based on the comparison in [Product purpose, retained architecture, and comparison with the reference implementation](docs/SOURCES.md#product-purpose-retained-architecture-and-comparison-with-the-reference-implementation), whose shipped-code descriptions are verified at the pinned baseline `46f228b`. | Recommendation retained from the supplied revision; baseline pinned by review |
| D28 | Start up to two independent drafts together under one checkout owner. Recheck finalized drafts before synthesis and keep later turns sequential. | December 13, 2026 · Larger rosters remain deferred |
| D29 | Planning membership is an explicit roster of registered instances, not two hard-coded CLI kinds. Gemini is a normal participant, not a supervisor. | New user requirement and implementation consequence |
| D30 | Freeze phase membership separately, while the current UI uses the same sole workspace group for both phases. A separate implementation subset is retained for later larger planning rosters; N-agent planning does not imply N-agent code editing. | Refined by the one-group workspace decision |
| D31 | Store phase, planning epoch, required roster revision, assignment identities, and version-specific endorsements durably. No silent member removal to obtain agreement. | Proposed working specification |
| D32 | Normalize lifecycle and result evidence through CLI-specific capability adapters. A common engine does not require identical vendor event fields. | Proposed compatibility refinement |
| D33 | Parallel validation permits other active assignments to change their own drafts, while protecting project content, finalized drafts, and unassigned files. Do not infer per-writer attribution from snapshots alone. | Correction to the supplied concurrent-write rule |
| D34 | Use collision-resistant controller-assigned draft paths and verify native plan output permissions without weakening project-write restrictions. | Proposed implementation consequence |
| D35 | Reference-baseline source assertions are pinned to `46f228b`; this design record does not certify installed-host behavior, completed tests, or later revisions. | Evidence qualification |
| D36 | Initial commit relay permits one direct, single-parent handoff commit per turn; multiple unpublished checkpoints on that branch require a future multi-commit protocol. | Correction to an inconsistent first-release lineage contract |
| D37 | Use **group** for all cardinalities: one member is solo, two a pair, three or more a larger group. Exact instance binding remains internal; no per-agent registration step is required. | Latest explicit user decision |
| D38 | Discover projects through canonical shared Git metadata, then enumerate their worktrees through Git and groups through tmux cwd. Origins are not identities; empty worktrees remain visible. | Latest project-centered user decision |
| D39 | Count eligible coding-agent instances, not shells, servers, or unknown processes. Detached tmux sessions are discoverable; ambiguous processes need identification before selection. | Implementation consequence of workspace-first discovery |
| D40 | One group per workspace, all eligible agents included by default. Every session has a membership checkbox; saved selections may contain 3+ agents. Add an inline Name column instead of Register/Rename buttons. Click anywhere on a card to select it and open Console; border/background alone marks selection. Current execution limits remain explicit, separate from selection. | Latest user UI clarification; larger execution remains a separate increment |
| D41 | A one-member group contains one instance once, never a self-duplicated pair. Solo work and optional self-review do not claim independent peer agreement or auto-loop into themselves. | Clarification retained from the discussion |
| D42 | Users prepare environments and agent placement. AltCLI may explicitly create a confirmed new task branch/worktree, defaulting under ~/.altcli/<repo-name>/<branch-name>; no automatic provisioning, removal, session relocation, cloning or environment bootstrap. Confirmed integrated-worktree removal, confirmed squash integration into the integration branch's own checkout, confirmed forced discard, and unowned moved-pane discovery are separate accepted exceptions. Confirmed update from main, branch rename and directory move of a linked task worktree are accepted as further exceptions (D52), not yet implemented. | Latest user decision superseding the no-creation boundary; extended September 27, 2026 |
| D43 | Enforce the same canonical cwd and local worktree/index for collaborators. Only a worktree's root directory is a workspace; panes in a subdirectory are reported, not offered as a separate task group. Linked worktrees have independent locks. Branch names do not define identity. | Project navigation with the retained local execution contract; worktree-root rule by user decision 2026-09-26 |
| D44 | Discovery may refresh, but a running group is an explicit frozen membership snapshot. New/disappeared/moved panes do not silently change participants, roles, or successors. | Retained identity invariant applied to groups |
| D45 | Inspect the workspace's checked-out branch, not the existence of other branches. On the default, `main` or a configured integration branch offer only a new task branch or task worktree for committed work; `main` and the recorded default also offer Stage relay (D51). Existing task branches retain a confirmed or unambiguously inferred baseline; detached HEAD needs a named branch before commit implementation. | Integration-branch policy; ADR-0013; Stage relay added September 27, 2026 |
| D46 | Permit scoped confirmed new-branch checkout at a settled boundary, preserving captured unfinished input for initial work or requiring clean entry otherwise, and separately new task-branch/worktree creation at an exact committed baseline without touching dirty source files. Durable setup ownership, no overwrite, retry, rollback or cleanup. | Authority defined in ADR-0013 |
| D47 | Plan approval and branch consent are different authorizations. Waiving the Plan checkpoint does not authorize a branch change; branch choice can be collected up front and applied after planning settles. | Implementation consequence |
| D48 | Unselected agents on the same worktree remain potential writers. Surface them and reconcile their activity before branch changes or implementation; exclusion from a group is not filesystem isolation. | Implementation consequence |
| D49 | Opening/pinning a workspace and preselecting a group are read-only UI operations, not authorization to start work or change branches. The Start action confirms the selected group and settings. | UI clarification |
| D50 | Apply project/worktree navigation and group terminology without altering the staging protocol; new solo/phase capabilities target the new paths only. Stage relay's branch scoping and binding wrap the protocol without changing it. | Compatibility consequence; restated September 27, 2026 |
| D51 | Two peers can explicitly choose Stage relay on a task branch, where Commit relay is the default. Stage relay is the default on literal `main` and the locally recorded default (`origin/HEAD`, no fetch). Other integration branches allow neither relay contract. A new start needs the two-member group and the displayed branch and commit; the run is bound to them, rechecked before every delivery and at each completion, and pauses with ownership retained if either changes. Pre-upgrade unbound runs never dispatch another turn. Stage relay availability is a host-wide preference for new runs. Its initial value honors an explicit legacy environment choice. Control’s Relay mode selects the protocol for the next run. | September 27, 2026 human-approved plan (P-1 to P-5, P-16), amended December 5 for task branches. Host acceptance pending |
| D52 | Reusable linked task worktrees: confirmed update from main (fully integrated first, unintegrated suffix replay later), branch rename and directory move, each with preview/consent, transactional holds, create-only recovery refs where history moves, hooks disabled, uncertain-owner inspection and no automatic retry, rollback or relaunch. Reset to main may discard previewed tracked changes with `git reset --hard HEAD` before the branch move. The controller never moves a branch using `git reset` or runs `git rebase`. | September 27, 2026 human-approved plan (P-2, P-6 to P-15). Update from main (with replay) and branch rename **implemented** September 27, 2026, with the plan objections resolved in ADR-0013; Rebase onto main and Reset to main (safe equivalents of `git rebase main` and `git reset --hard main`) implemented September 28, 2026; Update, Rebase, Reset and Rename use warned confirmation instead of agent activity/process-evidence gates (September 28 user revision); directory move accepted design, **not implemented**; remaining choices in [OPEN-DECISIONS](docs/OPEN-DECISIONS.md) |
| D53 | Image attachments (M4A/M4B): PNG/JPEG uploads to private bounded storage outside every workspace (10 MiB each, four and 20 MiB per draft, 40 million pixels, two concurrent, 512 MiB and 1,000 files per host); structural checks, never pixel decoding. A native insertion is an explicit intent in the writer's ordered lane that rechecks pane, session, CLI, directory and bytes, pins the image, and writes one single-quoted path as a bracketed paste without Enter. Plain Send, new committed work and a Plan brief freeze and pin descriptors at admission; plain Send's prompt names an input manifest; the commit-handoff and plan-handoff skills inspect listed images and stop with a phase-correct blocker when one is missing, changed or unreadable. Other surfaces stay text-only. Possibly used images never expire; unused drafts expire after 24 hours; a full quota refuses uploads. | September 29, 2026 endorsed Plan (brief revision 1, plan revision 3). Implemented locally; a disposable probe verified Claude Code 2.1.285 and Codex 0.159.0. Physical-device, deployed-host and end-to-end workflow acceptance pending |
| D54 | Records determine membership; live inspection determines condition. Owners register repositories (base checkout on any branch, never app-owned; one selected local integration branch; default agents); AltCLI creates and records task workspaces and launches the only workspace agents; Plan, Implementation, Send, committed review, Stage relay for two peers (December 5 amendment) and launches run only in active task workspaces. In-place branch creation leaves the normal flow. Create & launch is one consent with separate effects. Boundary operations inspect app, default and previous tmux endpoints for outside writers. App sessions and Helper use a dedicated `<data directory>/tmux.sock` endpoint, never isolation. The store upgrades only from a settled state, with a private backup and no invented choices; hand-started agents and unrecorded worktrees are not adopted. | October 1, 2026 endorsed two-planner Plan (automatic transition); [ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md). I0 and I1 (schema 20 registry, gate, settings metadata, workspace lifecycle records, launch links) implemented locally; I2–I7 not implemented |
| D55 | Manual input is scoped to the target agent's worktree (its Git index identity). Workspace writers attach read-only and write each frame to the exact pane, so tmux bindings reach the CLI and a moved client closes. Periods, checkpoints, holds, gates, settlement evidence and reconciliation apply per scope; runs elsewhere keep relaying. Targets without a verified worktree and pre-change periods keep server-wide scope. Cross-worktree effects through paths, shared Git state or ports are an accepted risk. | October 1, 2026 owner decision after a `main` keyboard period held a `feature/ui` handoff; [ADR-0020 amendment](docs/adr/ADR-0020-native-terminals.md#october-1-amendment-worktree-scoped-manual-input). Implemented locally; installed-host acceptance open |
| D56 | The Background assistant starts with diagnosis and notification, as two layers that fail independently. **Attention:** always on and model-free; one durable item per issue key from recorded state (blocked runs, Plan checkpoints that need the human, uncertain launches or Helper starts); transaction-bound source versions; revise in place, resolve, and open a new item on recurrence; typed pause causes, never reason-text classification; delivered in-app. **Diagnosis:** explicit enablement; bounded read-only jobs in one recorded tmux instance on Helper's endpoint resolver; host-validated answers bound by compare-and-set to item revision and source version. A central Agents tab holds workspace agents, Helper and the Background assistant, each with its own profile purpose. Delegated effects stay A4. | October 2, 2026 endorsed two-planner Plan (run `aec693b1`, plan revision 3; automatic transition); [ADR-0022 amendment](docs/adr/ADR-0022-app-wide-ai-instances.md#october-2-amendment-attention-first-background-assistant). Attention, the Agents tab, profiles, read contracts and the assessment validator implemented locally (schema 22); Background runtime implemented locally (schema 23); Claude Code 2.1.288 synthetic-evidence probe passed; device acceptance remains open |
| D57 | Background may request app operations and host commands, including file edits. Each effect needs exact interactive confirmation or a saved owner permission. App, command and readiness/risk permissions are separate and default to asking; the model cannot enable them. Every request, authority decision and outcome is stored in SQLite and shown in Agents → Background assistant → Log. Preserve native evidence, app operation gates, durable uncertainty and human versus delegated provenance. Host commands are disclosed full same-user access, not sandboxed. | October 2, 2026 explicit owner clarification; [ADR-0023 action amendment](docs/adr/ADR-0023-app-tools-and-delegated-authority.md#october-2-amendment-confirmed-background-actions). Implemented locally in schema 24; synthetic real-Claude action probe passed; physical-device acceptance remains open |
| D58 | One Control pane per worktree. Selected agents receive the same brief on their first turn, alongside any incoming change. Terminal focus never selects the recipients. | December 13, 2026 · Implemented locally. [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md#shared-control-for-a-worktree), ADR-0014 and ADR-0020 |
| D59 | Discuss collects one independent answer per selected agent. Two agents start together. The user selects answers to include and reviews the next prompt before explicitly starting another request. | December 13, 2026 · Implemented locally. [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md#discuss-and-reuse-answers) and ADR-0017 |
| D60 | Plan & Implement requires an explicit eligible handoff before coding. Stage remains peer-only. Commit keeps task-branch and role requirements. Approval, branch consent and automatic collaboration remain separate. | December 13, 2026 · Implemented locally. [ADR-0016](docs/adr/ADR-0016-plan-phase-and-approval.md#implementation-policy-and-scope) and ADR-0014 |
| D61 | Startup, correlated completion and input settlement use one server decision. Schema 28 preserves keyboard evidence and counts recovery decisions. Stage retains its manual-input restriction. | December 13, 2026 · Implemented locally. ADR-0011, ADR-0017 and ADR-0020. Installed-host validation pending. |
| D62 | Control selects recipients per request. Plan & Implement uses two. Implement uses one or two with optional relay. Confirmed Squash last commit permits the first worker to replace an eligible unpublished task tip once. | December 14, 2026 · [ADR-0014](docs/adr/ADR-0014-commit-relay-and-deprecation.md#squash-last-commit), ADR-0015 and ADR-0016. |
