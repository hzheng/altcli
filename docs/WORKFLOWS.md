# Project, worktree and collaboration workflows

For the steps to configure a host and start a run, see [Local setup](SETUP.md).
The workflows below cover the current local console and the accepted design for
later increments. Discuss and Implement use one or two agents in the
same checkout. Plan & Implement requires two. See [Shared Control](#shared-control) for the three choices.
Larger planning rosters, native CLI plan-mode permissions and remote publication
remain on the [roadmap](../ROADMAP.md#migration-and-implementation-sequence).

## Executive decision

AltCLI's main entry point is **a project**, then a worktree and task/agent group. Projects are identified by canonical shared Git metadata, not origin URLs. tmux discovers projects and live agents; Git lists all linked worktrees, including empty checkouts. Explicitly used/created projects are remembered across restart. Only agents at the checkout root can join its group. To use a hand-started CLI, confirm **Add agent…** in Projects. Agents in other directories can be managed for terminal access. The app validates placement and offers separately confirmed task-worktree creation; it never moves sessions or configures their environments.

**Group includes every cardinality.** Each workspace has one group, with eligible managed agents included by default and a checkbox for each member candidate. One selected instance is solo, two a pair, three or more a larger group. Choose membership on the worktree’s Agents tab. The Name column supports inline display-name edits without changing instance IDs. Larger selections are saved, but execution currently requires one or two and displays that limit. Group selection is fixed into a run membership snapshot, not continuously inferred from discovery.

**Two task phases remain:** optional **Plan**, then **Implementation**, or start directly in Implementation. Plan runs in the same clean existing workspace and writes per-agent drafts, then one shared plan, to AltCLI's data directory rather than the checkout. No planning worktrees, code branches, staging, force-add, or commits are introduced. Use captured versions and explicit results. The solo Plan API retains **Plan ready (solo)**. Multi-agent agreement requires the complete current-version required endorsement set. Later N-agent planning preserves N initial drafts plus one unified plan and sequential shared-plan refinement.

**Implementation** uses one recorded branch and commit-based handoffs as the main direction. Each completed commit-mode turn publishes one structured result to AltCLI's handoff journal and, when it changed project content, one handoff commit. A report-only turn normally publishes no commit. Mirroring the journal into a tracked relay log is an explicit project preference, not the default. Two-member groups use **Peer relay** or **Worker + reviewer**; a one-member group does useful solo work without a fake peer review or implicit self-relay. Two peers can choose **Stage relay** to review uncommitted work on a task branch, `main` or the recorded default. Each run binds to its worktree, branch and starting HEAD. [ADR-0014](adr/ADR-0014-commit-relay-and-deprecation.md#task-branch-stage-relay-december-5-2026)

**Branch choice is explicit:** reuse the checked-out task branch by default, confirming its recorded baseline when it cannot be inferred; on the default branch or a configured integration branch offer only a customizable new task branch, here or as a task worktree, never continuation there; detached HEAD needs a named branch before commit implementation. Creating a new branch in the existing checkout requires scoped consent at a settled boundary; initial work may preserve its captured uncommitted task changes at the same HEAD, while reviews and Plan require clean entry. Separately, **Create task worktree** creates a new branch and independent checkout at an exact committed baseline, without switching the source or copying dirty changes. Neither operation permits staging, committing or resetting user files. On `main` or the recorded default, Implementation's Control also offers **Stage relay** for an uncommitted quick fix; the human commits the finished fix.

**Human control and automation stay separate:** automatic collaboration governs eligible successor turns; the optional Plan approval checkpoint governs plan-to-code authorization; branch consent separately governs the branch operation. A frozen final plan and authorization survive draft cleanup. One server owns groups, roles, artifact versions, lifecycle evidence, budgets, recovery, and uniquely consumed transitions. Viewing or discovery changes do not route work.

Start locally with all selected agents in the same canonical cwd/worktree/index. Keep unselected same-worktree agents visible as possible writers. Remote human access already fits the web-console model; future remote workers need explicit host/publication support. A shared Git remote exchanges commits; a PR is optional review/merge integration.

### End-to-end flow

```text
App discovers projects from tmux and remembered local repository identities
    -> Git supplies each project's worktree inventory, including empty checkouts
    -> User chooses an existing worktree or explicitly creates a task worktree
    -> User prepares its environment, then launches agents or adds existing tmux CLIs
    -> User opens the worktree (agents in its root directory) and confirms its members
       all eligible preselected; checkboxes choose solo / pair / larger group
       current execution requires 1 or 2; larger selections remain visible
    -> Discuss and stop, or choose Plan & Implement or Implement

Plan (optional)
    -> Two independent drafts started together
    -> All required outputs finalized; one shared plan
    -> Sequential refinement and exact-version endorsements
       Solo: explicit recommendation, not independent consensus
    -> Human approval when required, otherwise preauthorized normal gate
    -> Confirm handoff and branch, freeze final text and authority

Implementation setup
    -> Confirm branch choice if required
    -> Recheck group cwd, worktree/index, baseline, cleanliness, and all affected activity
    -> Create/check out a new branch only when explicitly authorized and needed
    -> Bind branch and implementation group, then dispatch once

Implementation
    -> Solo work OR two-member Peer relay / Worker + reviewer
    -> Validated committed handoffs and applicable review/correction
    -> Final task-level verification
```

### What V4 preserves and changes

The original V4 design introduced the project, worktree and group selection flow.
The current implementation stores Plan drafts and the handoff journal in AltCLI’s
data directory. A tracked relay log is optional. Stage relay retains the original
staging rules. The decision history and the implemented handoff contracts are
documented separately. [Design history](DESIGN-MIGRATION.md) · [Handoff skills](SKILLS.md)

<a id="shared-control-for-the-next-console"></a>

## Shared Control

One Control pane sits alongside the worktree’s terminals. Enter the request
once. All checked agents share it by default, even when only one acts first.

| | Discuss | Plan & Implement | Implement |
| --- | --- | --- | --- |
| Input | **Question** | **Task brief** | **Request** |
| With two agents | Both answer independently at the same time | Both start separate drafts together outside the checkout | One agent starts work |
| What follows? | Read the answers and decide what to keep | Refine one plan, reach agreement and apply the approval setting | Review incoming changes against the request |
| When can project edits begin? | Never | After the authorized transition | On the first work turn |
| First implementer and eligible relay | Hidden | Under **After planning** | Shown for this run |
| Example primary action | **Ask** with one or both names checked | **Start Plan** | **Send & commit Codex → relay Claude** |

In Control, choose a phase, check **For this request** and enter the question,
brief or instruction. Review the consequence and any required confirmations
above the action. **Edit saved group** opens membership in Projects.
Plan & Implement currently
requires exactly two, including when the saved group has more members.
With one checked agent, Discuss returns one answer and Implement hides relay.
With two planners, both start even when automatic collaboration is off. Once
both drafts are verified, the first planner combines them. Review, revision
and implementation proceed one turn at a time.

At a plan decision, **Review plan** opens Activity. From Attention, choose
**Open Control access → Show in Activity**. Leaving the plan waiting preserves
the decision. **Pause controller** keeps the checkout reserved and blocks approval,
revision and Next turn. It leaves any active worker uninterrupted. Inspect the
worktree before using **Take control** to end the run and cancel queued work.

For **Plan & Implement** and **Implement**, open **Run settings** on the
Control bar to choose collaboration policy, automatic continuation and the
turn limit. Two peers can choose who implements first and select **Stage**
or **Commit** where eligible. **Worker + reviewer** fixes the first actor
and uses Commit. **After planning** lets you confirm the handoff now or at
the checkpoint. **Require my approval before implementation** controls plan
approval separately.

For example, on a task branch, choose **Implement**, set **First agent** to
Codex, choose **Commit** and check **Relay**. If Codex commits changes, Claude reviews
the commit against your original request. You can also [send one instruction,
snapshot existing work or request a review](SETUP.md#2--implementation).

The summary names who acts now, who acts later and what they receive.
Inspecting a terminal never changes that choice. The labeled action confirms
the current request. Confirm any listed holds, new branch or inclusion of
existing changes in a commit separately. Editing the request, recipients or
action revokes that extra confirmation, and so does any change in the displayed
checkout. The host refuses a commit start before reserving anything when the
checkout no longer matches what was shown: changes that appeared after a clean
display, or confirmed changes edited since. Recheck and confirm again.

Collapse **Independent answers** to hide the question and answers without
losing the selection. The count stays visible as answers arrive.
**Discuss** ends after the dispatched turns settle and any live updates have
been reviewed. If an answer fails
verification or activity remains uncertain, the controller pauses for
inspection. To continue, choose **Add selected answers to request**, review
the attributed text and start the next request explicitly. Selecting an
answer sends nothing. [Collaboration decisions](../Architecture_Decision.md#shared-control-and-discussion)

## Separate workspaces, groups, phases, policies, and handoffs

### Working vocabulary

| Term | Meaning in this design |
| --- | --- |
| **Project** | A local repository identified by its canonical Git common directory on the host. Matching origins do not combine separate clones. |
| **Worktree** | An independent checkout/index within a project. Identity does not depend on branch; show its path and current branch or detached HEAD. Empty worktrees remain visible. |
| **Workspace** | A worktree's root directory with the live agents started there. Collaborators share this cwd; agents in a subdirectory are reported, not offered for a group. Historical API `repository` fields still contain worktree roots, not project IDs. |
| **Available agents** | Eligible launched or explicitly added agents at the checkout root. This changing inventory is not a running group's membership. |
| **Group** | One or more distinct registered agent instances selected to collaborate in a workspace. Replaces the earlier product term pair. A run binds an exact group membership revision. A separate naming/setup wizard is not required. |
| **Planning group / roster** | The ordered required members assigned to Plan. N-shaped selections; current execution supports one or two, with 3+ including Gemini execution enabled later. |
| **Implementation group** | One eligible instance for solo work, or two distinct instances for Peer relay / Worker + reviewer. It may be a subset of a later larger planning group. |
| **Task** | The objective, requirements, scope and acceptance target. Committed Implementation records one task branch and its baseline. Stage relay binds to the eligible branch and HEAD at start. |
| **Run** | A bounded, server-managed execution for a task. It binds the workspace, group snapshots, policies, and selected phase. |
| **Task phase** | Plan or Implementation. Defines the artifact being produced and what edits are permitted, not how many agents are present. |
| **Planning step** | Independent draft(s), unified-plan preparation/refinement, and the implementation approval checkpoint. |
| **Policy revision** | The version of roles, selected groups, allowed actions, continuation policy, and checkpoint settings attached to assigned work. |
| **Turn / assignment** | One action bound to a distinct instance, phase, inputs, and permitted output. Initial draft executions may overlap only on disjoint files under the cap. |
| **Plan candidate** | A captured plan revision/hash associated with its brief, baseline, epoch, and required group revision. |
| **Implementation candidate** | Recorded project content awaiting the applicable review or human verification. A solo output is not independently accepted merely because it was committed. |
| **Handoff / publication** | Plan captures a versioned document and result. Commit relay records a result in the handoff journal and verifies the commit when the turn publishes one. |
| **Commit relay** | The preferred implementation handoff contract, with one published result and at most one direct handoff commit per completed turn. Solo work uses its publication discipline without a fictitious peer. |
| **Stage relay** (uncommitted relay) | Index/worktree contract for two peers on a task branch, `main` or the recorded default: stage accepted incoming work and leave reviewer improvements unstaged. Its protocol remains separately frozen; the run is bound to the branch and commit it started on. |
| **Lifecycle evidence** | Adapter-specific evidence of correlated execution completion and remaining activity. It is distinct from result publication. |
| **Result channel** | Captured plan result, published handoff result recorded in the journal, or legacy outcome line, according to phase and handoff contract. |
| **Handoff journal** | AltCLI's durable record of completed implementation turns: identity, decision, findings, reported checks, the resulting commit and its archived patch. App data, exported for backup; never recovered by cloning the repository. |
| **Automatic collaboration** | Whether eligible successors proceed without a click under the server policy. A solo run has no implicit self-relay successor. |
| **Planning epoch** | One planning attempt with identified brief, baseline, and required membership revision; stale attempts cannot fill current slots. |
| **Agent instance / adapter / model** | Registered execution identity / runtime integration / actual configured or observed model. A model or display name never substitutes for an instance identity. |
| **Branch consent** | The user's explicit choice to create a named branch at the validated current commit or continue on the checked-out task branch with its confirmed baseline. Integration branches are excluded. Separate from plan approval. |

One group is not necessarily two agents. It is also not every process found in a workspace. Selected members must be distinct actual executions; one-member groups store one identity once. All examples of three-or-more planners below describe the retained target capability, not the initial UI dispatch limit.

### A published handoff waiting for completion

An Implementation result may exist while the exact CLI turn still reports active
or unknown background work. The controller retains ownership and shows the
observed publication SHA, failed completion gate, and bounded task/cron counts and
task types when supplied. Task descriptions, commands and cron prompts are excluded.
For Claude, `stop_hook_active` describes Stop-hook continuation, not task activity;
only the task and cron registries answer the background question. Missing registries
remain unknown. Later ordered Stops keep the original command, session and source
turn. Once a Stop reports clear, the server checks the reporting processes,
other checkout writers, publication and checkout again. Codex notify with
unknown background state requires a fresh process comparison. A verified
handoff follows the saved policy once. If the evidence stays incomplete,
use **Recheck handoff** after inspection. The server limits automatic retries.

### Recovering a handoff

At startup the server checks each owned checkout independently, including
assignments outside recent history. A never-claimed assignment can proceed
once the controller verifies the checkout, the saved results and every writer.
A delivered turn waits for its own result. A claimed command with no conclusive
receipt stays held for inspection. A saved manual decision, Pause, objection,
turn limit or missing Plan approval, branch consent or relay choice stays in force.
A relaunched agent cannot inherit an earlier instance's assignment.

An agent still working at restart can report its own completion. If **Inspect the
handoff** names a quiet agent, check its terminal and hook connection. The run keeps
the checkout and its queued work. **Recheck handoff** checks for fresh evidence
from the original agent.

If the agent finished before shutdown, the [tested CLI versions](TESTING.md#quiet-writers-after-restart)
cannot verify its activity during the outage. This check includes unselected agents
in subdirectories that share the checkout's Git index. A startup report, earlier
idle badge, duplicate completion, new prompt or **Mark ready** cannot establish
what happened while the server was offline. A report received only by another
AltCLI server can update the display. It cannot release this handoff. If proof is
missing, the handoff stays under inspection. Use **Take control** only to end the run.

When typing may have changed the task, Console and Attention show the checkout,
last result, keyboards and proposed recipient. Inspect the panes, including
unfinished text and queued prompts. **Continue with…** stops the listed live
keyboards and rechecks the displayed revisions. New input invalidates the
decision. **Keep paused** dismisses the dialog. Open **Review handoff…** to
return. **Take control** ends the run. Missing or conflicting evidence requires
inspection even if a file looks complete. Opening a page never dispatches.

### Workspace, inventory, and bound group are separate

```text
Project -> Worktree (root directory)
    -> current available-agent inventory
    -> preselected or user-edited group
    -> Start confirms a frozen run membership snapshot
```

For a fresh workspace, all eligible managed agents are included. Each has a checkbox, so the user can select one, two or more members, or temporarily clear the selection. Unknown or unverified processes cannot be selected. Each worktree card has an Agents tab; Open console opens that worktree. Empty worktrees show setup guidance. Border/background alone indicates selection. Opening never starts work or persists default grouping.

The worktree’s Agents tab saves membership immediately. Control uses the checked subset for both phases without saving it. Inline Name edits save on Enter/blur and cancel on Escape. When an AltCLI-launched tmux session has a different name, **Rename tmux to …** on its status card applies the saved agent name to that session. Discovery proposes exact instances without saving them; Start revalidates and binds them internally. A separate implementation subset belongs to later larger-roster planning, not a second current workspace group.

### Configuration dimensions

| Dimension | Choices | Meaning |
| --- | --- | --- |
| **Project / worktree / directory** | Local project, existing or explicitly created worktree, and group cwd | Navigation follows Git repository/worktree identities; task members still share the same directory. |
| **Selected group** | One or more distinct members; execution currently supports 1–2 | Which available eligible agents participate; not a live subscription to every discovered pane. |
| **Start phase** | Plan; Implementation | Develop a plan first or begin work directly. |
| **Planning procedure** | Per-member drafts, then sequential shared-plan refinement | Cooperative independent opening for 2+ members; solo produces/refines one recommendation without claiming peer agreement. |
| **Future planning membership** | 3+ eligible instances after capability enablement | Retained V3 direction, including Gemini; separate from the current two-member execution limit. |
| **Draft concurrency** | Up to two initial drafts together | Both must finish before synthesis. Later turns have one writer. |
| **Implementation collaboration** | Solo when one member; Peer relay or Worker + reviewer when two | Solo is derived from group cardinality, not a self-pair or a third peer policy. |
| **Implementation handoff** | Commit relay by default on task branches. Stage relay by choice there and by default on `main` or the recorded default | Planning uses neither index tricks nor commits. Do not add solo/N-agent features to the frozen legacy path. |
| **Implementation branch** | Current task branch; confirmed new branch. Never the default or a configured integration branch. | A workspace-level choice, not a property of a pair of terminals. |
| **Implementation publication** | Local only; later shared Git remote | Where a completed implementation handoff is available. |
| **PR integration** | None; optional create/link | Review-and-merge UI, never required for local or remote Git transport. |
| **Automatic collaboration** | Off; on within limits | Whether eligible subsequent assignments proceed automatically. |
| **Plan exit checkpoint** | Require my approval; preauthorized normal transition | Independent of automatic turn-taking and branch-change consent. |

Show the workspace, checked-out branch, group, phase, and actual next actor prominently. Roles and branch setup can be confirmed inline. Remote and PR settings remain secondary. Direct Implementation creates no placeholder drafts or fabricated plan approval.

Keep implementation handoff mode fixed for the execution segment. Plan-to-Implementation is an explicit phase boundary, not an implicit switch between staging and commit algorithms. Group edits and role changes take effect only at settled boundaries; refreshing discovery cannot perform them.

### Three handoff contracts at a glance

| | Plan documents | Commit relay | Stage relay (uncommitted) |
| --- | --- | --- | --- |
| Artifact | Draft files and one unified plan in AltCLI's data directory | Handoff commits on one task branch, journal entries in AltCLI | The shared index and worktree |
| Result channel | Structured planning result plus controller-captured revision | External result file recorded in the handoff journal (optionally mirrored into a tracked log) | Final `RELAY-OUTCOME` line |
| "Did this turn change anything?" | Captured content hash of the assigned document | Handoff commit diff, excluding the tracked log path when one is kept; no commit means no change | Worktree digest before and after a Send & relay instruction; the outcome line otherwise |
| Git mutations by the agent | None | Stage and commit its own handoff | Stage accepted incoming work only |
| Git mutations by the controller during a turn | None | None; publication validation stays read-only | None |
| Concurrency | N disjoint assignments under enabled membership/concurrency limits; then one unified-plan writer | One writer/publisher per implementation branch, including solo | One writer per shared index |
| Travels between hosts | Only through explicit controller transfer | Push/fetch of the task branch | Never |
| Status | New, second in sequence | New, built first; task branches only | Default on `main`/recorded default. Two peers can select it on a task branch. |

The engine uses a common normalized lifecycle contract across the columns. Each CLI adapter obtains that evidence from its own supported mechanism. The artifact/result channel differs by phase, and the frozen legacy mode can retain its existing adapter implementation. Never require Gemini to invent Claude `prompt_id` or `background_tasks` fields merely to fit a shared interface.

The setup exceptions to controller read-only Git inspection are **confirmed new-branch checkout** and separately **confirmed task-worktree creation**, as specified in [ADR-0013](adr/ADR-0013-confirmed-branch-setup.md). Neither is a planning turn or a change to the frozen staging protocol. Separately confirmed removal of a clean, unused, integrated task worktree, one confirmed squash commit into the integration branch's own clean checkout, and confirmed forced discard of a task worktree and branch are permitted under ADR-0013. Agents own staging and publication during handoff turns. Each worktree operation requires its own confirmation. Confirmed update from main, rebase onto main, reset to main and branch rename of a linked task worktree are permitted under [Reusable task worktrees](adr/ADR-0013-confirmed-branch-setup.md#reusable-task-worktrees-update-rename-and-move); Update, Rebase, Reset and Rename use one explicit confirmation of the previewed consequences, without agent activity or process-evidence gates; Update and Rebase warn about active editing and manual conflict resolution, while Reset warns about lost uncommitted tracked work. Directory move is accepted design, not yet implemented.

## Project-centered UI, groups, phases, and actions

### Choose the project and task worktree before the group

The normal path becomes:

```text
Discover local projects
    -> Choose an existing worktree or explicitly create one
    -> Open the worktree
    -> Launch agents or confirm Add agent for existing tmux CLIs at the checkout root
    -> Select group members and optionally edit their names
    -> Choose phase, roles, and automation/checkpoint settings
    -> Resolve branch consent when necessary
    -> Start after fresh validation
```

In **Projects → worktree → Agents**, use **External agents → Add agent…** to
inspect and add a running CLI. AltCLI-launched agents already appear in the
worktree. Edit the checkboxes to choose a group. Opening its Console leaves the
checkout and its run alone. The run binds exact participants when you start it.

Illustrative initial screen:

```text
PROJECT: AltCLI
  [Create task worktree]
  Main checkout       main                    Claude
  Login fix           altcli-fix-login      Codex + Claude
  Settings redesign   altcli-feat-settings  No agents yet
```

Dirty or blocked workspaces remain visible and readable. Plan and existing-candidate review require clean entry; Commit snapshots current uncommitted work without completing pending requests. On a dirty checkout Control, with an empty instruction, Commit selected and Relay checked, offers Commit current changes & relay: snapshot first, then review from the selected baseline through the validated snapshot. Selecting current HEAD limits the review to the new snapshot. Dirty input alone does not disable it or add a warning during Send. Readiness messages explain other start blockers; failures do not make the workspace disappear. Distinguish no tmux server, no Git workspace, unknown CLI, dirty files, directory mismatch, active/unknown writers, and detached HEAD. **Recheck** reruns discovery/validation; it does not repair the user's environment.

### Default group selection

| Eligible coding-agent instances in the card | Initial behavior |
| --- | --- |
| 0 | Read/diagnostic card may remain; no runnable group or Start. |
| 1 | Select it once as a solo group; checkbox can exclude it. |
| Exactly 2 | Select both as a two-member group automatically; user may explicitly choose solo instead. |
| 3 or more | Select all initially; users can exclude any via checkboxes. Save the complete selection, never truncate to two. Explain the current execution limit before Start. |

The current execution-size limit applies on the server and at Start, not to group selection. Later N-agent planning removes the planning execution cap only after acceptance. Selection and discovery can show all supported instances before every execution combination is enabled; unsupported runtimes remain ineligible.

Suggestions initialize a new selection. Once the user has edited it, polling must not overwrite their choices. Once a run starts, its frozen group determines routing until an explicit boundary-controlled change. Do not auto-add an arriving third agent, replace a missing member, or downgrade an active two-member group to solo.

### Branch selection is an inline workspace decision

Show the actual checked-out branch, not a guess based on what branches exist. On the default branch or a configured integration branch offer only a customizable new task branch (or the task-worktree path), and say why. On a task branch show and reuse it by default, with its inferred task baseline shown for confirmation or entered when the integration branches disagree; a new branch remains an explicit optional action. On detached HEAD require a named branch before commit-based implementation. Details and authority boundaries are in [ADR-0013](adr/ADR-0013-confirmed-branch-setup.md).

```text
Current branch: main (integration branch: starting point only)
(o) Create task branch: [crew/improve-planning]
    or create a task worktree in Projects
[Confirm branch choice]

Current branch: crew/improve-planning
(o) Continue on crew/improve-planning
    Task baseline commit: [3f9c…e2a1]  (inferred from main; confirm or correct)
( ) Create task branch: [                    ]
[Confirm branch choice]
```

A branch choice may be included in the clearly labeled Start confirmation rather than a separate dialog. It must still authorize that exact operation/current state, not rely on an invisible default. Collecting it during Plan setup does not switch branches while planners execute. Plan-checkpoint waiver is not branch consent.

### Phase and role setup after selecting the workspace

```text
Workspace:         AltCLI /Users/hui/Dev/altcli
Group:             Codex main, Claude architecture
Start phase:       [Plan]
Shared task:       [Describe the requested change...]

After planning:    [Worker + reviewer]
Worker:            Codex main
Reviewer:          Claude architecture

[x] Automatic collaboration
[x] Require my approval before implementation

[Start]
```

For a one-member group, show **Solo** and the selected agent instead of artificial worker/reviewer slots. For a two-member peer group, show both and the first implementer. Roles are not inferred permanently from provider names. The same person may read another panel without changing the actual action target.

The user may reuse an existing worktree or explicitly create one under `~/.altcli/<repo-name>/<branch-name>`. Preview and confirmation show the exact source identity/commit, new branch and destination; existing paths/branches are not overwritten. A dirty source remains untouched, and its changes are not copied. Creation is separate from Start and does not bootstrap environments or move/start agents. An uncertain result retains setup ownership and requires read-only inspection, never automatic retry or cleanup. Missing agent/environment setup leads to diagnostics and Recheck.

### Later N-agent planning without new onboarding concepts

The group picker already accepts 3+ instances; executing their Plan remains a separate increment, with a separately confirmed one- or two-member implementation subset still to be enabled. Preserve V3's N+1 documents, full-roster draft barrier, same-version endorsement set, and capability checks. Example N=3 progress panels below describe that later execution capability.

The picker displays label, runtime/adapter, known model, and eligibility separately, not fixed vendor columns. Unknown runtimes require identification/verification; several genuine instances of one runtime are allowed. Draft concurrency remains secondary and independent of member-count support: initial dispatch can be sequential before bounded concurrent execution is enabled.

### Plan-phase UI

Use a scrollable participant list or compact cards showing assigned filename, draft state, source/model when known, blockers, and pending guidance. Desktop can show several consoles; mobile selects one without changing run routing. Do not require all N terminal panels to fit at once.

```text
PLAN / Independent drafts       2 of 3 finalized
  Codex main                    Finalized
  Claude architecture           Finalized
  Gemini alternative            Running

PLAN / Shared-plan refinement   Claude reviewing plan v4
  Current v4 endorsements       1 of 3
  Codex main                    Endorsed v4
  Claude architecture           Reviewing v4
  Gemini alternative            Needs review of v4

PLAN / Awaiting approval        3 of 3 endorse plan v4
```

When a new revision is created, show older endorsements as historical/stale rather than erasing their existence or counting them toward the new version. Surface disagreement and blocked adapters as actionable states, not generic "busy" indicators.

Keep a shared task panel and per-agent guidance. Shared requirements update all selected planners at a safe boundary and may reopen stale drafts. Private guidance stays visibly queued until the target's next correlated assignment. Unexpected direct desktop input can require reconciliation; the UI must not pretend it dispatched or correlated that instruction.

The human may inspect initial drafts while the app withholds them from the other agents. Once any peer content was revealed, label further work accurately as informed refinement; an interface toggle cannot restore original independence.

At the checkpoint show the exact final revision/text, all required endorsements (or solo-ready status), objections, brief revision, implementation group, and checked-out/confirmed next branch:

```text
[Approve & implement]   [Request changes]   [Stop]
```

Approving despite objections requires an explicit override acknowledgment preserving the unresolved risks. Native CLI plan approval is not the app's phase gate. With gate off and automation authorized, display that the transition is preauthorized; do not imply that an extra human approval occurred.

### Group cardinality and policy first, implementation actions second

```text
PHASE: IMPLEMENTATION
Collaboration: Worker + reviewer
Worker:        Codex main
Reviewer:      Claude architecture
Other planners: Gemini alternative (not scheduled in this phase)
```

| User intention | Solo implementation | Peer implementation (2) | Worker + reviewer (2) |
| --- | --- | --- | --- |
| Standalone instruction, no automatic successor | Send [agent] | Send [agent] | Send [worker] |
| Instruction, then commit (After send: Commit) | Send & commit [agent] | Send & commit [agent] | Send & commit [worker] |
| Instruction, then commit and review (Commit with Relay checked) | Not offered | Send & commit [agent] → relay [peer] | Send & commit [worker] → relay [reviewer] |
| Snapshot current changes, then stop (empty instruction, After send: Commit) | Commit current changes [agent] | Commit current changes [agent] | Commit current changes [worker] |
| Snapshot current changes, then review (empty instruction, Commit with Relay checked and an optional note) | Not offered | Commit current changes & relay [peer] | Commit current changes & relay [reviewer] |
| Review every commit after a chosen baseline (default: the recipient's last handoff commit or the task baseline; latest: the last commit only; or a typed commit) | Not offered | Review baseline + Relay [peer] | Review baseline + Relay [reviewer] |

Control names the recipients. For new work, choose the peer who acts first
or check the fixed worker. For an existing range, choose the reviewing peer
or select **Review existing changes with [reviewer]** for fixed roles.
Plan-refinement controls operate on the assigned document revision and Plan permissions, never Git status. A generic Send cannot grant implementation writes to a planner or a reviewer-only participant.

### Distinct user intentions

**After send** controls what the worker publishes. **Relay** adds a peer review
and is hidden for one agent.

| After send | Relay off | Relay on |
| --- | --- | --- |
| Nothing | Send one instruction | Stage relay reviews uncommitted changes |
| Squash to last commit | Replace the confirmed local tip once | Commit relay reviews the entire replacement |
| Commit | Publish a handoff commit | Commit relay reviews the new work |

Two peers default to **Nothing** with **Relay** checked on `main` and the
recorded default branch. On task branches the default is **Commit** with
**Relay** checked. Squash needs [an eligible unpublished tip and explicit confirmation](adr/ADR-0014-commit-relay-and-deprecation.md#squash-last-commit).

Stage relay requires two peers. It stages accepted changes and leaves the final
commit to you. Collaboration settings supply continuation and the turn limit. When
manual input is present, a confirmation lists the writers it will stop and the input it will
reconcile for this checkout before starting Stage relay. If the first reviewer
objects and automatic continuation is enabled, the other peer receives the
objection and your original review context together. If the full correction
exceeds 2,000 UTF-8 bytes including its command marker, the run pauses before
anything is sent to that peer.

- **Start Plan** confirms the selected agents and settings and starts two independent drafts together. Planning grants no permission to edit project files or switch branches.
- **Send:** one standalone instruction with no automatic commit, branch setup, or relay. It uses the same exact-instance confirmation and execution ownership, but does not invoke the commit-handoff skill or require a clean checkout. An explicit user instruction is needed to authorize a commit. Branch and handoff settings apply only to committed relay actions. A saved continuation preference never silently arms a chain or creates a competing writer. A Send refused before anything reaches the terminal, for example because the agent's CLI executable is missing, ends its run and releases the checkout; the refusal is shown, the draft is kept, and Relaunch or another start needs no Take control.
- **Send with After send on a task branch:** with a relay follow-up, the **Relay note for [peer]** box is sent as `reviewNote` and reaches the peer's review assignment as `note`. *Commit* submits the existing `kind: work` contract with `handoff: false`: the agent implements the instruction and publishes one handoff commit (captured uncommitted input included), then stops. *Commit* with *Relay* checked uses `handoff: true`: after validated publication with changed project content, the named peer reviews exactly that commit, from the pre-send HEAD, even when later automatic collaboration is off. No review baseline is sent with new work. A turn that changes nothing publishes a report (a journal-only commit when the tracked log is mirrored) and relays nothing. Branch, identity, readiness and ownership gates are those of Commit.
- **Relay:** evaluate the displayed committed range on a clean checkout. The Review baseline selector lists every candidate with a short SHA and subject; the earliest (default) is the newest first-parent commit at which the journal records a completed turn of the recipient's, or the task baseline when it records none on this chain, and the latest is HEAD's parent. A typed baseline requires a read-only commit-list preview before confirmation; the baseline is excluded. Changing or previewing a baseline sends nothing. A changed HEAD or range invalidates readiness. No author/date heuristic chooses commits, and log-only ranges are rejected.
- **Commit current changes & relay:** the dirty-checkout form of Relay snapshots all current project changes without implementing pending requests, then dispatches the named peer only after validated publication and settled completion. The baseline selector remains available: review spans the chosen baseline through the new snapshot. Selecting current HEAD reviews only the current changes; earlier baselines include the intervening committed work. The initial review remains authorized when later automatic collaboration is off. Readiness, branch, identity and ownership gates remain; clean/dirty changes revoke prior readiness.
- **Commit:** snapshot all staged, unstaged and nonignored untracked changes as they stand, publish one handoff commit, then stop without automatic relay in both solo and two-member groups. No new instruction is required; an empty instruction with the Commit follow-up is what selects it, so a typed instruction is never sent as snapshot context. The first assignment has `commitOnly: true`: it must not implement pending requests or edit project content. Unfinished work is described honestly in the published result, not represented as task completion. The start carries the fingerprint of the displayed changes the human confirmed, and the host refuses a mismatch with `WORKTREE_CHANGED` before reservation; the controller then captures and rechecks the initial worktree fingerprint at setup and delivery; the worker verifies it before publication. A changed input, modified existing log, unresolved conflicts or secrets can block publication without discarding work. A clean checkout has nothing to snapshot; use either explicit Relay action. Every later turn requires clean entry and follows the selected review policy.
- **Automatic collaboration:** enables subsequent eligible assignments within the persisted policy and budget. It does not bypass approval or convert a Send into a collaboration run. The Collaboration settings panel groups it with the optional tracked relay log, the turn budget, **Pause on a reviewer objection** (off by default: an objection is routed back to the author automatically) and, in Plan, the approval gate.
- **Require my approval before implementation:** independently controls the phase gate, with all four setting combinations defined in [Plan approval, phase transition, and final-plan retention](adr/ADR-0016-plan-phase-and-approval.md#plan-approval-phase-transition-and-final-plan-retention).
- **Next relay / Continue:** advances a normal manual waiting state without invoking recovery takeover.

Within one page, drafts, choices, open sections and scroll positions survive tab, view and workspace switches in page memory only (never browser storage; Lock clears them). Readiness and destructive confirmations do not survive a view switch. Browser preferences initialize choices only. Explicit roster, role, scope, gate, and budget changes are controller operations applied at safe boundaries. Tab switches, locks, reconnects, and extra devices do not change them.

**Clear context…** in each supported agent's pane tools reuses that CLI after a
task, including after squash integration on main or a task worktree. It previews
the exact recipient, directory and native command (`/clear` for both Claude Code
and Codex). Confirming acknowledges loss of conversation context and an empty prompt
with settled agent/background work. The same confirmation lists and accepts the
checkout's manual-input consequences, stops its typing connections and reconciles
the listed records before sending; other worktrees retain their own input and holds.
Legacy server-wide holds retain their existing scope. A view, instance, activity or
input-hold change revokes the confirmation. Working agents, workflow ownership,
setup and unresolved delivery block it; Control access retains the existing
reconciliation path. It sends the native command alone through guarded transport, records delivery
and uncertainty without replay, and creates no workflow turn or completion claim.
Files, commits, tmux sessions, names and group membership remain. Unknown activity
is not reset by this action; the human inspection does not establish lifecycle
completion. Installed-provider acceptance remains separate from mock/browser checks.

## Final design principle

**Choose the project and worktree, confirm the group, and coordinate the work. Users own environments and agent placement; AltCLI owns confirmed setup, explicit assignments, review, agreement, and progression.**

Phase determines the artifact and edit permission. Group membership determines the participating instances, not every discovered pane. A solo member works once without an invented peer; two members can cooperate as peers or worker/reviewer; later N-member planning requires complete current-version agreement. Workspace grouping follows canonical cwd, while local execution exclusion follows the underlying worktree/index.

Use data-directory documents and captured versions for Plan, the handoff journal and Git for Implementation, adapter-specific evidence for actual execution state, and separate human policies for Plan approval and setup consent. Publication validation remains read-only. Confirmed branch checkout and task-worktree creation are narrow setup exceptions, not automatic worktree lifecycle, environment bootstrap, session relocation or cleanup. Local reliability comes first; remote publication, optional PRs, and multi-host workers remain distinct extensions.

## Input during an owned assignment

Use **Add detail to this task** to update a working agent. In Discuss and
parallel Plan drafts, each eligible agent starts checked. Uncheck a name to
leave that agent out. You can draft while waiting for an acknowledgment.
Send further updates while agents work. Discuss keeps submitted answers
final and removes those agents from the recipients. Control converts pasted
tabs in a draft to spaces and Unicode line and paragraph separators to line
breaks. Terminal control sequences are rejected.
**Send update** targets only the checked, acknowledged turns. If a delivery
fails, inspect which agents received the update. AltCLI sends nothing further
and never queues the draft for a later turn. The CLI itself can steer or queue
input. A live update preserves the original assignment and requires review
before release or continuation. With Stage relay, **Send update** stops
further handoffs. Inspect the work before taking control. Taking control
ends automation. A CLI that reported starting a turn can still show as
working until it reports a matching finish.

When Control shows agent tabs, choose a name to view its input and keep
each agent's draft separate. Switching tabs never sends a draft or transfers
the assignment. Use the arrow keys, Home or End to move between tabs.

For a single selected planner, implementation worker or standalone agent,
**Terminal controls** provides a literal answer, Enter and separately confirmed
Escape. Inspect the capture and intended dialog before each send.

**■** in each agent toolbar sends one Ctrl+C to that terminal, even from
**View** mode. It holds automation and leaves the run owned for inspection.
Check for unfinished edits and background writers before taking control.
The delivery receipt alone cannot establish cancellation.

If you typed a follow-up in Terminal, switch back to **View** and select the
same agent in Control. While that follow-up is running in the same conversation,
inspect the terminal, check the input confirmation and choose **Send update**.
The update goes to the live prompt. A paused controller stays paused and keeps
its original assignment. **Take control** ends that assignment. If the prompt
changes before delivery, inspect the new prompt and confirm again.

An answer delivered before its acknowledged turn reports completion follows the
saved policy once that turn has a valid result and clear activity. If the report
arrives before typing starts, AltCLI refuses the answer. If it arrives during the
write, inspect the handoff before continuing, even when result validation finishes
later. A detail, key or free-form input can also require confirmation.
If the last draft lacked an input checkpoint, the server can still verify all
draft receipts, captured hashes and the original baseline before synthesis.
An uncertain write is never replayed. Stage keeps its manual-input restriction.
An unused keyboard with all writers stopped and every frame refused before
writing or no frames admitted can clear automatically.

**Restore checkpoint** is separate. It is available only for a previously validated waiting boundary subsequently paused by exactly observed external native work. Original results, checkout/Plan content, identities and policy must be unchanged and that external work settled. Restoring sends nothing; Next turn or the Plan decision remains explicit. It cannot salvage an unfinished assignment, missing publication or old pause with no checkpoint. See [ADR-0019](adr/ADR-0019-terminal-input-and-checkpoints.md).

In Projects, **Ask an agent to suggest batches** sends a standalone read-only advisory instruction about the exact integration preview. Read its output in Console and copy each proposed endpoint and message into a fresh preview. Confirm every squash separately; the suggestion does not execute a Git operation.

## Manual keyboard and launched sessions

**Activity** keeps the run summary and next action visible when collapsed.
Expand it for run decisions, agent activity and command history.
**Review plan** and **Inspect checkpoint** take you directly to the run.
Check **Status (N)** for group membership, activity evidence and ownership.
**Connected** means the current CLI has yet to report activity. After a restart,
**last seen idle** and similar labels describe an earlier report from that exact
process. Select the label to see when it was recorded. A fresh report can update
the badge even if another AltCLI server received it through the same database.
Shared reports and historical badges cannot authorize a handoff or Git operation.

**Run settings** shows the next run’s policy and branch choices. Opening
**Status (N)**, **Run settings** or **Control access** closes the other two
and clears pending run confirmations. Leaving a recovery confirmation
requires confirming it afresh.

Terminals stack by default. Changing the view preserves the request and first
actor. Native input stays with its terminal. **Swap agents** exchanges two
panes. This browser remembers their order per worktree. Reordering
sets the first panel as the default first peer for new requests. Both planners
start together. The first panel’s agent combines the two verified drafts.
**First agent** and **First implementer** can override the peer choice.
Fixed work roles, group membership and active runs stay unchanged.

The three mode buttons appear when the worktree is free. Choosing a mode
sends nothing. During a run, Control offers input for the active turns.
Pausing keeps the reservation.

Collapsing **Agents** or **Control** keeps your draft and clears readiness.
[Terminal layouts and input](TERMINAL-PROTOCOL.md#observation-keyboard-and-recovery)

Checkout issues share one row with a direct recovery action when available.
**Review N issues** opens the full list in **Control access**. The **Access** button
on the Control bar names terminals receiving input, including those in another tab.
Hover over or focus the button to read the full label. Decisions appear under **Needs you**.
Request IDs and input records have separate disclosures. **Other notes** shows routine
guidance immediately. **Take control…** asks once for confirmation and ends this
checkout's controller run, clears an uncertain-request warning, releases an older delivery hold
and records your decision on earlier manual input, stopping at the first refusal.
The Control bar and global Attention entry lead to recovery. **Mark ready** is
optional for ordinary Send. Use it in the agent’s details or on an **activity
unknown** badge only after inspecting the terminal. You can use
recovery actions without taking the run’s next step first. If an action would
clear a hold, a separate confirmation lists the consequences. The holds clear
when the action runs. Terminal observation opens automatically. A terminal's **Terminal /
Display** toggle enables or ends input on that connection, and toggling again resets a failed one;
several terminals and browsers can write independently. Each verified worktree has its own manual-input barrier; an unknown target or an older period holds every worktree. Input stays on the original pane; use a desktop client for tmux bindings and navigation.
Focus grants nothing.
The heading reports this worktree’s input connections and lists all held scopes. Each terminal's Display toggle stops its own writer
and leaves the server to account for admitted input. An acknowledged action
stops the listed writers, local and remote, in the periods covering that action’s worktree (both checkouts for squash), and records the manual input as accepted by human inspection
before it starts. Disconnect, Lock and restart invalidate the affected grants.
New writers may still join an unresolved period. After typing stops on an
unowned checkout, Access leaves past input for review with your next action.
This includes records from before per-write receipts. The action still requires
your acknowledgement. A pending or uncertain write, an affected run or a
server-wide hold stays visible in Access. An unused period can clear once
all writers have stopped and drained. See [Recovering a handoff](#recovering-a-handoff)
for the confirmation that preserves the run. Input does not interrupt an already
computing worker.

Control Send does not require opening a native writer. After an instruction is entered,
a disabled Send shows its current blocker beside the button. Each hold that
Send would override (active typing in any browser, earlier manual input, a controller
run, an uncertain delivery or request) requires separate consent.
**Why? Control access** opens the reference panel.
Gates no acknowledgement clears, such as branch settings, copy mode or an unconfirmed CLI, show
their own reason instead.

Add an absolute Git directory in Projects, select a main or task worktree, and
preview literal profile launches. Launching after worktree creation is a separate
confirmation on its ready checkout card. Generic startup or immediate exit remains
visible and reserved for inspection; successful startup still needs normal agent
discovery/readiness. Lost responses return the recorded batch on the same request.
Uncertain launches are inspected, never automatically retried or removed. See
[TERMINAL-PROTOCOL](TERMINAL-PROTOCOL.md) for scope and recovery.

**Finish branch…** on a linked task worktree closes the sessions AltCLI launched there without
terminal commands. Its preview lists every pane with activity and processes, other panes you
must close yourself, recorded agents whose sessions are verifiably gone (confirming stops their
startup recovery, even when nothing needs closing), and the branch's Git facts (integration proven by ancestry or an exact
squash patch, not by tip difference). Choose to close only, to remove the worktree afterwards
(proven integration and clean; branch kept) or to discard it (branch deleted, name typed later).
Busy sessions need **Stop these sessions anyway**. Survivors or an unverified close keep the
worktree held until **Inspect again** clears them or you record an inspection decision; a paused
run must be taken over before the removal or discard step, which shows a fresh preview. See
[ADR-0013](adr/ADR-0013-confirmed-branch-setup.md#confirmed-closing-of-launched-sessions).

## App-wide assistance

**Attention** opens the cross-project inbox in **Agents → Background assistant**.
Blocked runs, Plan checkpoints that need a decision, uncertain launches and
recovery problems can raise an item. **Open** takes you to the affected checkout,
checkpoint, launch or Helper session. **Mark seen** acknowledges the current
revision across browsers. Attention works with Background disabled.

**Helper** is an interactive Codex or Claude Code session. Choose a Helper
profile and confirm its launch to ask about this host’s runs, workspaces,
Attention items and built-in documentation. Its AltCLI tools are read-only.
[Helper guide](GLOBAL-AI.md)

**Background assistant** is off by default. Enable a qualified Codex or Claude Code profile
to investigate eligible Attention items. **Settings → Wait before investigating** defaults to 20 seconds and leaves phone notices independent. Each job receives scoped evidence.
The assistant can propose an app action or host command. In **Log**, inspect the
request and approve or deny it. The owner can also save separate permissions
for future app actions, host commands, and readiness or risk decisions. Host
commands run as the host user. Authorized work can continue with the browser
closed. [Background setup, permissions and Log](BACKGROUND-ASSISTANT.md)

## Agent recovery

Startup recovery inspects agent conversations independently of workflow ownership.
Paused runs, uncertain deliveries, possible background work, keyboard holds and Finish
operations retain their gates. A recovered session receives no task prompt. Projects
shows a pending replacement until its provider confirms the exact conversation or
the operator reconciles it. A restored activity display cannot authorize Git or
advance a run.
