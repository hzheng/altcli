# AltCLI roadmap

**Collaboration (December 13, 2026).** [D58–D60](Architecture_Decision.md#shared-control-and-discussion)
define the [next four collaboration increments](#shared-control-and-discussion).
The design is accepted and implementation is pending. Start by sharing the
original request with reviewers, then consolidate Control, allow Stage after
planning and add Discuss.

**Agent conversation recovery (December 8, 2026).** Schema 25 records logical agents,
running intent and historical provider IDs. Projects offers confirmed exact-ID resume
and fresh recreation. At startup, automatic recovery uses the last reliably saved ID for a confirmed missing agent. A missing or conflicting selection needs inspection.
Schema 26 persists the host’s **Automatic agent recovery** and **Stage relay availability**
preferences. Recovery of a conversation never resumes a paused workflow.
See [ADR-0021](docs/adr/ADR-0021-project-entry-and-agent-launch.md#december-7-amendment--startup-recovery).

**Registered repositories and task workspaces (October 1, 2026).** [ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md)
replaces discovery-based enrollment: records decide membership and inspection decides condition. Its registry,
settled-store upgrade gate and schema-20 migration are implemented locally; the remaining increments are listed
[below](#registered-repositories-and-task-workspaces). The current console still discovers
projects and lists Git worktrees. External tmux agents require explicit addition before use.
Registry-only admission and the dedicated endpoint remain pending.

**Implementation update: September 24, 2026.** Native terminals and explicit agent
launching are implemented; setup enables their host flags (absent means off); see the
[milestone status](#native-terminals-and-agent-launch) below. Image attachments,
deferred on September 24, were reopened on September 29 and are implemented locally
(see below). Installed-host and physical device acceptance remain open.

**Stage relay and worktree reuse.** Verify both workflows with installed agents.
Implement moving a linked task worktree to a new directory and verify the move. [ADR-0013](docs/adr/ADR-0013-confirmed-branch-setup.md#reusable-task-worktrees-update-rename-and-move)

**Image attachments (September 29, 2026).** M4A and M4B are implemented locally from an endorsed
two-planner Plan (ADR-0020 amendment, D53). In a Terminal-mode card, a pasted or picked PNG or JPEG
uploads to private storage under the data directory. An explicit **Insert** types its single-quoted
absolute path through that connection's ordered input lane as one bracketed paste, never Enter, after
the server rechecks the writer's pane and session, the registered Claude Code or Codex CLI and its
directory, and the image, and records its use. Plain Send, new committed work and a Plan's shared brief
carry immutable image descriptors to the agent, its reviewers, every planner and the approved
implementation; plain Send's prompt names an input manifest rather than an image path. Stage relay,
snapshot Commit, review context, relay notes, active-run guidance and Request changes stay text-only.
Images that may have been used never expire; unused uploads are reclaimed after 24 hours, and a full
quota refuses new uploads because this increment has no in-app release. A disposable-checkout probe on
this host observed Claude Code 2.1.285 and Codex 0.159.0 turn the inserted reference into an image and
describe it, and read a manifest's image. Physical-device, deployed-host and end-to-end relay/Plan runs
with installed agents reading images remain open.

The completion follow-up removes `stop_hook_active` from background-task
classification and retains exact Claude turn bindings until acknowledged clear
completion. Ordered Stop observations preserve deduplication and reject stale
evidence. Implementation runs paused at this gate show the observed publication,
bounded task/cron counts and task types. **Recheck and relay** explicitly revalidates
current completion, participants, publication and checkout before applying the
frozen policy once. It does not recover explicit pauses, restart, uncertain delivery
or manual-input holds. Installed-hook acceptance remains open.

The input-preflight follow-up retains ownership when unrelated native work starts
after completion has paused an input hold, before a checkpoint can be captured.
Rejecting that pending input cannot release the checkout or dispatch a peer;
settled waiting checkpoints keep their explicit restore path.

The local commit path now implements
the entry-layer group migration, Steps 1–2, and settled-boundary role/policy changes
from Step 3. Recovery pauses without replay and uses explicit takeover; automated
workflow restart reconciliation remains deferred. Launch agents from a profile or confirm
**Add agent…** for an external CLI before choosing group membership and display names. Workspace cards open the
console directly. Project navigation now uses shared Git metadata and lists all
linked worktrees, including empty checkouts. Explicit task-worktree creation has
preview/consent, durable setup ownership and read-only uncertain-result inspection;
no environments or agents are moved. Unowned panes moved by the user are rediscovered
in their verified current worktree. Projects now previews and confirms non-force
removal of clean unused linked worktrees after ancestry or exact squash integration;
branches/history remain and uncertain results retain their owner. Each worktree root has one group, with all eligible managed agents selected
by default, including 3+; execution still requires one or two. The same group spans both phases.
The local Plan increment implements the sequential one/two-member path
of Steps 4–6: N-shaped assignments, captured results, exact-version endorsements,
human checkpoint/overrides, and one transition into Commit on a confirmed task
branch. Native adapter plan-mode integration, in-flight guidance queues,
membership/retry reconciliation, larger enabled rosters, concurrent drafting
and Step 8 remain future work.
Executed checks are in the commit messages;
installed-agent host acceptance is not claimed. The older milestones below
describe the `46f228b` staging baseline. Task phases Plan/Implementation are distinct
from those older milestone headings.

Source implementation and acceptance are recorded separately.
The [September 30 app-wide assistance and completion track](#proposed-app-wide-assistance-and-completion-work)
records the implemented Helper reads, Attention inbox, bounded Background investigations
and authorized actions, together with remaining rollout and acceptance work.
Current architecture: [ADR-0011](docs/adr/ADR-0011-server-owned-relay-runs.md).
Historical pre-hardening roadmap: [snapshot](docs/history/2026-09-16-pre-hardening/ROADMAP.md).

## Phase 1: Manual web console

Implemented source: TypeScript frontend/backend in one Next.js workspace; direct
tmux capture and guarded input; explicit pane registration and instance generation;
canonical worktree grouping; named pair selection; authenticated API; SQLite delivery
records; explicit readiness; uncertainty without replay. No root package.json.

Acceptance remaining: re-run real installed Codex and Claude sessions after hook
updates, including permission dialogs, CLI exits, partial input, Unicode, and
same-worktree discipline. Do not equate mock tests with that acceptance.

## Phase 2: Private iPhone access

Implemented source: responsive console and server-owned workflow state. A page can
reconnect and inspect current runs without reconstructing ownership in the browser.

Remaining: production HTTPS Tailscale Serve configuration, narrow tailnet policy,
physical Safari/iPhone disconnect/reconnect and simultaneous desktop access; token
lifecycle and host availability review. Native iOS remains reserved under ios/.

## Phase 3: Deterministic review coordination

Implemented source in the hardening PR: persisted runs and executions; explicit
immutable participants; unique command and source-turn correlation; idempotent event
receipts; one atomic next-turn plan and dispatcher claim; persistent turn budget;
execution ownership separate from transport; pause and human takeover; restart
pauses without replay. Browser views never implement the scheduler.

Current Stop payload replaces lagging transcript fallback. Missing/active background
state pauses; legacy follow-up events cannot advance anything. Codex notify carries no
quiescence evidence, so the server supplies differential process evidence for Codex
turns (processes newly associated with the pane that survive completion). With the
run's continuation policy enabled, an actionable strong objection becomes a bounded
instruction to the author and changed corrective work returns to review.

Remaining acceptance: installed-version hook fixtures and supervised mixed-agent
relay, complete fault-injection sequence, non-browser lifecycle intake, restart and
two-device verification. Remaining features: Git fingerprints for review outcomes
(the worktree digest currently gates only Send & relay handoffs), handoff scope
validation, final task-level review/test automation, and deliberate resume
semantics. Do not make these automatic by trusting outcome prose alone.

## Optional later branches

The xterm.js/node-pty terminal is implemented under ADR-0020; its host release
gates are listed below. Third AI supervisor only after deterministic ownership and reliable
lifecycle evidence; advisory first, bounded actions, no unrestricted terminal tool.
The [separate app-wide assistants](docs/adr/ADR-0022-app-wide-ai-instances.md)
have their own implemented roles and acceptance track. A third reviewer remains deferred.
Native Swift/iOS consumes the host API later; it does not execute local coding CLIs.

## Release gate

All regression/build/browser checks green; host acceptance documented against an
exact commit and CLI versions; backups and installer recovery verified; remaining
limitations visible in README and SECURITY. Keep a runtime-feature PR draft until that evidence
supports its intended use. No timetable or autonomous milestone is implied.

---

## Migration and implementation sequence

This section owns D27 and D28 in the [decision ledger](Architecture_Decision.md#decision-ledger). It retains the source protocol ordering: commit relay before Plan, and sequential planning before concurrent drafting. V4 adds a workspace/group entry-layer increment and narrow branch-consent setup; these do not require a new orchestrator or auto-worktree manager. Initial phase execution supports solo or two members; group selection and the assignment model remain N-shaped. Larger planning groups and concurrent drafting have separate release gates. No implementation or CI status is claimed. The reference baseline is pinned in [Product purpose, retained architecture, and comparison with the reference implementation](docs/SOURCES.md#product-purpose-retained-architecture-and-comparison-with-the-reference-implementation); re-pin before compatibility work against a later revision.

### Mapping from the reference run model

| Reference-baseline concept described by the source | Proposed evolution |
| --- | --- |
| Earlier `RelayRun`, participants, explicit two-member association, `autoContinue`, budget, pause, run status | Evolve to workspace-bound group snapshots with member arrays, solo semantics, task phase, planning epoch/step, roster revision, and phase-specific roles. Do not equate available workspace inventory with the group, or a planning group with the implementation selection. |
| One `currentCommandId` | Retain for sequential code/refinement turns. Introduce an N-shaped draft-assignment map with concurrency=1 first; later permit multiple active members rather than overwriting one ID. |
| Canonical local-index workspace lock | Retain as local competing-run exclusion. Within the run grant disjoint draft paths. Future remote task/publication ownership is not an absolute-path comparison. |
| Command marker, prompt echo, source-turn correlation, instance/session binding, deduplication, dispatcher claim | Retain invariants. Native fields and evidence extraction are runtime-specific, including Gemini; do not copy one vendor's schema into every adapter. |
| Claude Stop-payload background evidence and Codex differential process evidence, both present at `46f228b` ([Product purpose, retained architecture, and comparison with the reference implementation](docs/SOURCES.md#product-purpose-retained-architecture-and-comparison-with-the-reference-implementation)) | Retain as the lifecycle evidence for those adapters; unknown remains unknown. Host acceptance of the observational Codex evidence for unattended use is still open. |
| `RELAY-OUTCOME` final line | Preserve for the frozen legacy mode. New Plan uses correlated structured results or the proposed `PLAN-OUTCOME` convention; commit relay uses the committed entry. |
| Four legacy outcome values | Legacy only. New review decisions are accept/object plus observed changes; planning work completion is not an acceptance of implementation. |
| Read-only worktree digest | Reuse inspection concepts for Plan baseline checks and code leftovers. Parallel validation needs active-output exceptions and explicit attribution limits. |
| `relay`/`instruction` plus initial-handoff intent | Phase-qualified assignments; shared user intentions and mode-aware labels remain. |
| Actionable-objection correction path, present at `46f228b` | Preserve the legacy contract; automatic peer correction remains a recommendation for the new path ([Peer relay behavior](docs/adr/ADR-0015-collaboration-policies-and-solo.md#peer-relay-behavior)). |
| Restart pauses and never blindly replays | Extend recovery to N assignments, frozen snapshots, endorsements, and unique phase transitions. |
| No controller Git mutation | Confirmed new-branch checkout and separately confirmed task-worktree creation are narrow setup exceptions. Publication stays read-only; agent/helper commits, environment setup, agent placement and cleanup stay separate. |

### Entry-layer increment: workspace discovery, groups, and consent

Replace per-pane/named-association onboarding with read-only tmux workspace discovery and a group picker. The primitives exist at `46f228b`: the adapter lists every pane on the configured socket with `list-panes -a` (detached sessions included) and reports each pane's command and cwd; `resolveWorktree` returns the canonical root, git directory, and index for a cwd; and the process policy identifies known Codex and Claude commands, refuses a denylist of shells and generic interpreters, and otherwise reports `other`. The increment adds adapter-backed eligibility checks for `other` processes, grouping by canonical cwd, checked-out branch inspection, and the picker itself. Use canonical cwd for cards, canonical worktree/index for locks, and stable instance IDs for membership. Show all candidate agents without permitting unknown processes or unsupported cardinalities to run. All eligible agents are initially selected; every session has a checkbox and inline Name field. Larger selections are saved, while Start explicitly enforces the current one/two-member execution limit. Cards open Console directly without persisting defaults.

Preserve historical data and live-run identities through a versioned migration from any earlier pair-based storage/API. The current target UI, new schema, and documentation use `Group`/`groupId` (working names). Exact table/endpoint names and temporary backward-compatible aliases are implementation choices. Do not rewrite the meaning of historical events, collapse real members, or modify vendor prompt/turn correlation merely because its English term is also "pairing." Removing the setup wizard does not remove exact registration or lifecycle binding. Legacy behavior can be reached through a compatibility mapping rather than being silently generalized to solo.

Add branch status display and explicit primary-branch/detached handling. Implement the new-branch operation under [ADR-0013](docs/adr/ADR-0013-confirmed-branch-setup.md)'s narrow authority: one consent and one settled transition, no force/reset or auto-provisioning. Missing directories or mismatched agents yield Recheck diagnostics.

**Exit:** workspace cards reflect eligible panes and actual cwd/branch; selection defaults work for 0/1/2/3+; selected groups freeze at Start; different directories sharing an index cannot start conflicting runs; no Git write occurs on discovery or opening. Environment setup and agent placement remain the user's responsibility. This increment can precede or accompany Step 1 without adding new behavior to the legacy staging protocol.

### Project-centered entry and explicit task-worktree creation

Group local repositories by canonical Git common directory, not origin. Enumerate
each project's worktrees independently of branch and live panes, then expose the
same-cwd task groups underneath. Keep historical worktree-root fields, group IDs,
run snapshots and index locks unchanged. Persist projects only at explicit edits,
Start or creation; read-only discovery caches unused projects for the process.

Offer preview/confirmation of a new task branch and worktree under
`~/.altcli/<repo-name>/<branch-name>`, using a verified committed baseline.
Do not switch the source or copy dirty/ignored files. Serialize creation through
durable project setup ownership without replacing per-index task ownership.
Restart and uncertain results retain setup ownership; explicit inspection verifies
success or absence, never retries or deletes partial results.

**Exit:** linked worktrees form one project while separate same-origin clones do
not; empty worktrees survive restart after creation/use; branch changes do not
change worktree identity; dirty source changes survive creation untouched; stale
consent, conflicts, symlinks, duplicate/concurrent requests and partial results are
tested. Browser tests cover navigation and confirmed setup. No agent launch,
environment bootstrap, cleanup, larger-group execution or real-agent acceptance
is implied.

### Step 1: local commit relay

Specify the result schema and journal (app data; a tracked log path is an explicit preference since September 20, 2026), captured unfinished input for initial work and clean entry for reviews/later turns, exact parent and review ranges, at most one direct handoff commit, permitted diff, leftovers, and publication. Use the user-prepared workspace and recorded implementation branch with existing tmux agents. Implement plain solo work and two-member peer relay, normal manual waiting, bounded continuation, and unique result consumption. Solo never schedules a duplicate instance as its peer. Write a separate commit-relay skill; do not modify the legacy staging contract.

**Exit:** proposals and report-only reviews behave correctly; wrong parents, hidden intermediate commits, leftovers, contradictory structured results, and duplicates are handled explicitly. No user work is adopted automatically; routine manual progression needs no takeover.

### Step 2: fixed worker/reviewer implementation

Use `work`, `review`, and `review_and_improve` with persistent roles in a two-member implementation group and mode-aware UI. A one-member group remains solo; reject identical worker/reviewer IDs. Planning membership is not required yet.

**Exit:** the reviewer cannot publish project edits; actionable findings return to the worker; revised work returns to the reviewer; optional advice and no-op work do not create unbounded loops. Evaluate deprecation-removal criteria only after installed-host acceptance, not just source changes.

### Step 3: policy changes and implementation recovery

Apply role, policy, and gate changes at safe boundaries, preserve budgets/findings, and test multiple browsers, ambiguous delivery, published artifacts, and restart.

**Exit:** no display-driven routing, no replay of uncertain commands, and persistent policy after reconnect/restart.

### Step 4: N-capable phase, assignment, and adapter model

Represent Plan/Implementation, group snapshots, an N-shaped required planning roster/assignment map, epoch and brief versions, safe paths, capabilities, and a separate one- or two-member implementation selection. Start with executable N=1 or N=2 and draft concurrency=1, not hard-coded vendor/participant fields. Define provider-specific result/lifecycle normalization and output capture, with Gemini retained as an ordinary eligible-adapter target rather than a supervisor.

**Exit:** the registry/model can represent three or more available instances without a new mode, while initial run validation still rejects selected groups above the release cap. Duplicate aliases are rejected; ignore/capability checks and solo semantics work; Plan grants no code/staging/branch permission. Provider data is not fabricated.

### Step 5: sequential planning for the enabled group sizes

Dispatch the roster sequentially while withholding peers' results; validate every assigned draft and the complete-roster barrier. Synthesize once, then refine with one writer across a deterministic roster order. Track current-version endorsements from all required members.

**Exit:** test solo and N=2 end to end, plus model-level N=3/N>3 barrier/endorsement fixtures without claiming larger UI groups are enabled. Duplicate/failed/partial results do not fill other slots; stale acceptance does not count; text changes invalidate applicable approvals. Solo becomes plan-ready, not independently agreed. Guidance stays correlated and boundary-queued.

### Step 6: human checkpoint, branch gate, and implementation group

Implement independent approval/automation settings, exact-version approval, overrides, final-plan retention, and one durable transition into a validated solo or two-member implementation group. Keep branch consent separate; a missing branch choice waits explicitly. Apply confirmed creation only after planners settle and validate it before code dispatch.

**Exit:** supported solo/two-member groups honor all four approval/automation combinations and branch consent, without stale/double dispatch. A future larger planning group can be mapped in tests to one/two implementation members; extras remain unscheduled and settled. Direct implementation invents no plan record and no branch is changed under active agents.

### Step 7: controlled enablement of 3+ planning and concurrent drafts

Enable execution for 3+ selected planning members only after the N-shaped state model, required-roster barrier, same-version endorsements, group UI, and recovery pass acceptance. Test N=3 and N>3, including a verified Gemini-capable runtime. This is separate from enabling more concurrent executions. Raise draft concurrency only after per-assignment ownership, lifecycle handling, and aggregate validation pass. Deliveries may remain serialized while distinct draft executions overlap; project/Git writers remain sequential. N-agent implementation is not enabled by either switch.

**Correct Step 5's sequential validation for concurrent execution:** active owners can change their own files; frozen/unassigned paths and project content remain protected. Do not keep the "every nonassigned draft unchanged" assertion across overlapping executions.

Exercise the chosen Gemini runtime's real plan-output permissions, event correlation, native approval behavior, cancellation, and activity evidence alongside the other supported CLIs. Where automatic-ready evidence is absent, keep the adapter's limitation explicit rather than changing missing evidence to clear.

**Exit:** all required finalized results open the barrier once; legitimate peer draft writes do not cause false positives; canceled or late attempts cannot count for replacements; synthesis starts only after all required outputs and activity are settled. Validate one real mixed-provider task with three planners before claiming multi-agent host acceptance.

### Step 8: remote publication, optional PR, and remote workers

Publish/fetch exact code handoffs through a designated remote; optionally link one PR per task; handle divergence and ambiguous publication. Then add host-aware dispatch, local execution grants, adapter eligibility, environment setup, and transfer of frozen plans.

**Exit:** no worker consumes an unpublished commit, no comparison of unrelated absolute index paths, and no PR requirement for transport. Multi-host planning additionally needs explicit N-draft transfer/barrier semantics; ignored files never become a remote protocol by assumption.

Native iOS, optional terminal graphics output, **AI supervision**, generalized workflow construction, advisor/quorum planning policies, N-agent implementation, and parallel alternative implementations remain later choices. A third or fourth ordinary planner is explicitly in scope and is not part of that supervisor deferral. The proposed app-wide assistance track below neither replaces the controller nor changes those execution limits.

## Shared Control and discussion

The [shared Control pane](docs/WORKFLOWS.md#shared-control-for-the-next-console)
will offer **Discuss**, **Plan → Implement** and **Implement**. The
[recommended sequence](Architecture_Decision.md#recommended-implementation-order)
uses the existing workspace admission rules and one- or two-agent groups.
Step 7 still governs larger planning groups and concurrent drafts.

### 1. Give reviewers the original request

Commit already carries the task for new work. Extend automatic Stage reviews
to include the same brief as review context. Each agent receives it on its
first assigned turn, alongside the incoming change when reviewing. Keep the
reviewer's instructions and any relay note separate from the brief. [ADR-0014](docs/adr/ADR-0014-commit-relay-and-deprecation.md#shared-intent-on-implementation-turns)

**Verify** that both relays deliver the full request on the review turn, even
when the patch omits a requirement. Unchanged work triggers no review. Check existing-change
reviews, snapshots and objection corrections. Preserve the Stage baseline and
staging rules, exact Commit range and turn budget. Reject unsupported inputs
before dispatch without truncating text or dropping attachments. Stage stays text-only.

### 2. Consolidate Control by worktree

Replace per-agent composers and the separate Plan form with one request for
all checked agents by default. Show who acts first and who reviews. Let the
user pick the first implementer for **Peer relay**, show the assigned worker
for **Worker + reviewer** and hide peer controls for solo. Keep native input
bound to its terminal. [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md#shared-control-for-a-worktree) · [ADR-0020](docs/adr/ADR-0020-native-terminals.md)

**Verify** on desktop and phone that switching terminal focus preserves the
draft and recipients. Changing the request, recipients or action must clear
readiness. Check keyboard holds, prompt replacement, standalone Send, snapshots
and reviews of existing changes.

### 3. Allow Stage after planning

Extend Step 6 so the user confirms the handoff up front or at the checkpoint.
Automatic entry requires advance confirmation. Bind the first actor and handoff
to the frozen plan and brief. Stage requires two eligible peers and the confirmed
branch and HEAD. Commit requires a task branch. Keep plan approval, branch
consent and automatic continuation independent. [ADR-0016](docs/adr/ADR-0016-plan-phase-and-approval.md#implementation-policy-and-scope)

**Verify** that both handoffs carry the approved brief and frozen plan under
all four approval and automation combinations.
Test missing consent, changed HEAD, disabled Stage, incompatible inputs and
competing approvals from two clients. Start at most once and never substitute
another handoff.

### 4. Collect independent answers with Discuss

Assign each selected agent the same brief under one worktree reservation.
Withhold peer answers and grant no project or Git writes. Stop after the
answers settle. Let the user select attributed answers, edit the next prompt
and explicitly start a discussion, plan or implementation. [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md#discuss-and-reuse-answers) · [ADR-0017](docs/adr/ADR-0017-phase-orchestration-and-evidence.md#independent-discussion-answers)

Record the worktree digest and branch or detached state at Start. Recheck both
before each dispatch and at each settlement. Pause and retain ownership on a
mismatch or unreadable state.

**Verify** that selecting one of two answers sends nothing until Start and
only that answer appears in the new request. Test a branch switch at the same commit.
Before enabling concurrent answers, test overlapping, duplicate and missing
completions, restart and unknown activity without replay. Keep code edits sequential.

### Open questions and validation

The [open decisions](docs/OPEN-DECISIONS.md#open-choices-and-intentionally-deferred-work)
include delivery of long briefs and frozen plans to Stage, answer format and
retention, and provider support for concurrency. For UI changes run
`./scripts/check.sh` and `./scripts/check.sh --e2e`. Record mock, installed-agent
and physical-device results separately.

## Registered repositories and task workspaces

Scope follows [ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md) and its endorsed plan.
The increments are dependency order, not a commit count; each records what actually ran in its commit message.

| Increment | Source status | Exit evidence still required |
| --- | --- | --- |
| I0: accepted boundary | ADR-0024, D54 and amendment notes in ADR-0004/0012/0013/0014/0020/0021/0022 | Operating guides change as each behavior lands; no guide claims an unlanded behavior |
| I1: registry and gate | Implemented locally October 1: schema 20; refusal before any write while work is unresolved, with a private backup of the old schema and read-only `npm --prefix web run upgrade:check`; repositories pending until `POST /api/v1/projects/settings` confirms base, integration branch and default agents; task workspaces recorded by verified creation and maintained by verified rename, update, removal and discard; launches record their role and workspace; backfill only from proven records | Upgrade of a settled copy of a real schema-19 store; UI for settings arrives with I6 |
| I2: inventory and admission | Not implemented | Unrelated panes cause no Git inspection; direct API requests cannot enroll or start outside recorded workspaces; stopped and missing workspaces persist; history and recovery stay readable |
| I3: boundary observation | Not implemented | Default-server and previous-server occupants remain visible to removal, squash, checkpoint and Finish checks; pane IDs never collide across servers |
| I4: dedicated endpoint | Not implemented; lands only with or after I3 | Private-socket fixtures for first launch, hooks, environment, renames, restart, foreign sessions, old endpoints and quoted attach commands |
| I5: Create & launch | Not implemented | Fault injection at each durable stage: no gap, duplicate launch, retry, rollback or loss of successful siblings |
| I6: UI and integration selection | Not implemented | Desktop and phone flows; a non-main integration branch across creation, squash, reuse and removal |
| I7: full gate and settled deployment | Not implemented | `./scripts/check.sh --e2e`, disposable installed-provider acceptance, documented migration and rollback |

## Native terminals and agent launch

Scope follows [ADR-0020](docs/adr/ADR-0020-native-terminals.md) and
[ADR-0021](docs/adr/ADR-0021-project-entry-and-agent-launch.md). Milestone labels
below correspond to the enhanced terminal/launch plan. The owner deferred image
attachments on September 24 and reopened them on September 29 (M4A/M4B below); they
do not gate the remaining terminal and launch acceptance.

| Milestone | Source status | Remaining acceptance |
| --- | --- | --- |
| M0: transport and host | One Next/ControlPlane owner, authenticated WebSocket, PTY/tmux attachment and isolated probes implemented. | Run the native CI matrix on the supported Linux/macOS hosts. |
| M1: observation and layout | In-place terminals and labelled snapshot fallback implemented. Terminal / Display is each connection's only typing control; exceptional badges show disconnect, replaced CLI or held/unresolved input. The status line reports the actual destination and window size. Each Implementation pane’s toolbar switches that agent between Terminal and Control. Plan retains its optional side placement and phone drawer. Parallel shows separate per-agent composers/drafts and holds selection; Focus shows one and follows a working agent. Parallel / Focus sits beside the phase switch. Pane headings select the recipient in Parallel and offer an agent picker in Focus. Agents (N), beside Run settings, opens group membership and per-agent evidence. Worktree details, Agents, Run settings, Run details and Control access share one panel. Recovery and takeover remain reachable from the checkout row. | Physical-device rendering and accessibility acceptance. |
| M2: native input | Direct input with concurrent writers, literal keys/Unicode, touch modifiers, guarded text paste, in-page expansion, bounded resize and optional screen-reader mode implemented. Late input responses cannot affect a replacement keyboard generation; leaving the surface drops unsent queued text. Input goes only to the original pane, so tmux bindings and navigation stay with desktop clients (writers and observers never follow; a moved client or target loss closes), and control-pane drafts including the Plan brief stay editable under a keyboard hold. | Installed CLI menus/questions and physical Safari/IME. |
| M3: holds and recovery | Durable scoped manual barriers (global fallback), original checkpoints, batch stop, disconnect and explicit human reconciliation implemented. | Supervised installed-provider completion/restoration and host restart demonstration. |
| M4: profiles and launch | Repository-directory entry, versioned literal argv profiles, batch launch, partial-result inspection and a separate launch action after verified worktree creation implemented. | Real installed CLI startup, readiness and workflow demonstration in a disposable checkout. |
| M4A/M4B: image attachments | M4A: terminal paste/picker, private bounded uploads and an explicit Insert of the verified reference without Enter. M4B: images on plain Send, new committed work and a Plan brief, frozen, pinned and carried to every recipient. | A probe observed native insertion and manifest reads with Claude Code 2.1.285 and Codex 0.159.0. Physical Safari/iPhone clipboard and picker, the deployed origin, and end-to-end relay/Plan runs with installed agents remain. |
| M5: remote/mobile/security | Automated browser, ownership and private-tmux checks exist; exact observed results are in their commit messages. | Actual private HTTPS/WSS proxy, physical iPhone, network switching, two-device input and installed-host fault acceptance. |
| M6: docs and guarded release | Maintained protocol, setup, acceptance checklist and host flags are present; setup writes both as true by the owner's September 24 decision. | Settled host rollout, upgrade/rollback and deployed acceptance. |

The September 24 follow-up adds the missing visible focus escape, optional
screen-reader output, text-paste action and warning, expansion, resize admission limits and
generation-safe browser input handling. Snapshot timestamps appear only with
snapshot output. Three launched instances still do not enable three-agent
workflow execution.

The September 25 usability follow-up replaces per-card keyboard buttons with one shared
Keyboard selector, turns terminal tools and connection states into icons with hover/focus/tap
help, removes the visible focus-escape button (keeping Ctrl+Shift+Esc and its on-focus hint),
names launched sessions `<profile>-<branch>`, adds read-only directory browsing for project
entry, splits Settings into Console preferences and Host configuration, and adds **Finish
branch** ([ADR-0013](docs/adr/ADR-0013-confirmed-branch-setup.md#confirmed-closing-of-launched-sessions)):
confirmed closing of app-launched sessions before the existing removal or discard. Physical
device, installed-CLI and deployed-host acceptance of these remain separate.

The earlier September 29 direct-input proposal removed Claim/Take keyboard and the selector. One
backend admitted independent writers on first human input, retaining the original server-wide
barrier. Schema 18, boot/version gates, bounded first-intent queues and exact batch stop/checked
handoff preserved recovery. Resource and native/browser evidence accompanied the change; deployed
restart and physical-device acceptance remain separate.
The later September 29 follow-up supersedes its first-input entry field and queue
with the Terminal / Display toggle and no pre-grant queue. Recovery periods may
admit new writers while keeping their automation barrier. Current acknowledged
browser actions can stop listed remote writers and record human inspection;
checkpoint continuation remains a separate checked action. The
[protocol](docs/TERMINAL-PROTOCOL.md) describes the current contract.

**Worktree-scoped manual input (implemented locally October 1, 2026).** The
[ADR-0020 amendment](docs/adr/ADR-0020-native-terminals.md#october-1-amendment-worktree-scoped-manual-input)
(D55) scopes periods, holds and gates to the target agent's worktree and sends workspace input
only to its pane. Schema 21 preserves every pre-change period as global. Local regression coverage
includes the behaviors below; installed-provider, deployed-host and physical-device acceptance remain open:

- Input to one worktree's agent while another worktree's run completes: that run continues
  automatically; runs in the typed worktree hold as today.
- Writers in two worktrees form two periods; reconciling one leaves the other held.
- A target without a verified worktree holds all worktrees; reconciling either a server-wide or
  worktree-scoped period preserves the other's holds.
- A prefix key, command-prompt binding or client switch from a browser writer never reaches another
  session; a display client moved by tmux closes its writer without replay.
- Keys, IME, emoji, mouse reports, text paste and image Insert behave as before with no stray escape
  bytes, bracketed-paste markers only where the program enabled them, and leaving copy mode still works.
- Squash, update, rebase, reset, rename, removal, discard, launch and Finish branch wait only on the
  scopes they act on; a squash waits on both checkouts.
- An unreconciled pre-change period stays server-wide across the upgrade until reconciled, and a
  writer in any worktree joins it instead of starting an overlapping period.
- Overlapping runs, multiple clients, disconnect and restart per scope.

Local validation used the workflow, Vitest, type-check and build components of
`./scripts/check.sh --e2e`, Playwright's mock desktop/phone viewports, and
`npm --prefix web run test:native` against disposable tmux sockets and Git repositories.
The handoff commit records exact results and component reruns. The build retains its existing
dynamic-filesystem tracing warnings. Activation requires a settled backend restart;
installed-provider and physical-device demonstrations remain pending.

Use [TESTING](docs/TESTING.md#terminal-and-launch-release-checklist) for the
remaining demonstrations; commit messages record the commands that
actually ran. Setup writes `ALTCLI_ENABLE_TERMINAL` and `ALTCLI_ENABLE_AGENT_LAUNCH`
as true; set them false on a deployment you have not accepted. Adopt backend changes only when no delivery is active;
disabling either flag preserves unresolved ownership. Larger-group and
remote-worker scope remains as described in Steps 7–8.

## Proposed app-wide assistance and completion work

Helper provides the A1 app-wide reads. The October 2 decisions added the Attention
inbox, opt-in Claude investigations, owner-confirmed or delegated actions, and their
Log. The table tracks what has shipped locally and what still needs exit evidence.
[Background assistant](docs/BACKGROUND-ASSISTANT.md) · [Design source](docs/SOURCES.md#september-30-next-step-design-source)
Existing Steps 1–8 and terminal M0–M6 keep their identities and acceptance gates.

| Track | Increment and source status | Remaining exit evidence |
| --- | --- | --- |
| B0: baseline reliability | Fixture Git identity/isolation landed in `435c231`; per-instance native PID files in `d104e5a`. WebSocket KB generation/diagnostics and tmux paste compatibility are also present. Background stabilization adds deferred startup holds, known pre-launch failures, idle poll gating and evidence-based app outcomes | Retain production checks and record exact local/native/probe outcomes in the handoff. Archived CI failure attribution and an exact published green run remain separate evidence; no historical run is declared repaired from local checks alone |
| B1: startup access | Scoped browser input to an exact launch before supported-agent discovery | Original launch identity and reservation retained; unrelated automation blocked; login/trust/startup remain truthful, with no fake readiness or duplicate launch |
| B2: independent completion | Image drop, validation decision and used-reference management; optional environment profiles and Create & launch; later app-wide image scope | Each delivered item has explicit consent/scope and failure behavior; active/uncertain images are not evicted, secrets stay out of argv, partial operation successes remain; undelivered items stay visibly deferred |
| A1: Global AI reads | Implemented: separate user-operated Codex or Claude Code instance with build-packed documentation, capabilities and host-wide read tools ([guide](docs/GLOBAL-AI.md)) | Installed-provider evidence for grounded answers, host-wide state, startup/login/quota and recovery; physical-device acceptance remains separate |
| A2: background reads | Separate opt-in instance with bounded, identified event jobs. Implemented locally: read principals with a job scope, output schemas on every read tool, and the strict assessment validator. Implemented locally: the recorded Background instance, runner, enablement, admission limits and lifecycle controls. The Claude Code 2.1.288 probe passed with synthetic evidence (Plan P4) | Useful triggers deduplicate; no jobs per unchanged poll; status, pause and exact restart recovery work without interrupting Global AI |
| A3: notifications | Deterministic in-app delivery, optionally enriched by model judgment. Implemented locally: durable attention items for blocked runs, Plan checkpoints and uncertain launches, the heading count, the Attention list and per-revision Mark seen. Current AI explanations are implemented; toasts, OS push and external destinations are not | Important baseline alerts work without AI; duplicates and uncertain delivery use receipts; external destinations require separate configuration |
| A4: delegated effects | Implemented locally under the owner’s October 2 clarification: ask-first app/host actions, explicit standing permissions including separate risk delegation, exact consent, receipts and SQLite Log (schema 24). Synthetic installed-Claude action probe passed | Current authority admits one eligible effect; stale/revoked/uncertain cases stay unresolved; readiness and risk decisions need their own explicit permission; no fabricated human inspection, self-enabling policy or manual-barrier bypass |
| R: rollout | Installed-host/provider and physical-device acceptance, joining existing M5/M6 | Record actual versions, auth/model/tool modes, private HTTPS/WSS, iPhone/IME and recovery demonstrations; enable deliberately, and disabling assistance preserves deterministic recovery and workspace agents |

A1 acceptance can proceed alongside B0; cosmetic work and image drop need not
gate it. A1's installed-provider, startup, login and quota exit evidence is not yet
recorded. Its app-instance startup path does not complete B1's separate project-launch
work. A4 release requires
trustworthy authority/recovery tests and verified provider integration. Neither
native iOS, terminal graphics, a new model account nor generalized N-agent
implementation is a prerequisite. No AI replaces the deterministic controller.

Architecture is proposed in [ADR-0022](docs/adr/ADR-0022-app-wide-ai-instances.md)
and [ADR-0023](docs/adr/ADR-0023-app-tools-and-delegated-authority.md).
[Open choices](docs/OPEN-DECISIONS.md#proposed-app-wide-assistance-and-completion-choices)
retain unresolved mechanisms; [planned checks](docs/TESTING.md#proposed-app-wide-assistance-and-completion-checks)
are requirements, not executed results.
