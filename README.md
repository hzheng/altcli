# AltCLI

**Agents alternating on the CLI.** A self-hosted control center for coding agents already running in tmux.

Read multiple Codex and Claude Code sessions, select a group,
and explicitly start in Plan or Implementation. Planning produces captured documents;
implementation offers committed handoffs and uncommitted peer review. The same responsive
web console is intended for desktop and private iPhone access through Tailscale.
Native iOS and a third AI supervisor remain deferred.
Separate app-wide **Global AI** (Helper) and **Background assistant** roles follow
[ADR-0022](docs/adr/ADR-0022-app-wide-ai-instances.md). Implemented so far: Helper's read
increment, A1 ([guide](docs/GLOBAL-AI.md)), and model-free **attention**, which lists the runs,
plans and launches that need you, inside a central **Agents** tab ([guide](docs/BACKGROUND-ASSISTANT.md)).
The opt-in Background runtime adds a separate private tmux session and bounded Claude investigations, confirmed or explicitly allowed app/host actions, and a database-backed Log. Neither role replaces the deterministic
controller or becomes a mandatory reviewer. See the
[roadmap](ROADMAP.md#proposed-app-wide-assistance-and-completion-work).

An accepted redesign, [ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md),
replaces discovery-based enrollment: you register repositories, AltCLI creates task workspaces and
launches the agents it coordinates, and a dedicated tmux server hosts them. So far only its records and
upgrade gate exist; listing, agent selection and the tmux server work as described below. Upgrading a
store older than schema 20 requires all work to be settled first
([setup](docs/SETUP.md#upgrade-to-store-schema-20)); later schemas, including schema 22's attention
records, upgrade without that gate ([setup](docs/SETUP.md#upgrade-to-store-schema-22)).

## Native terminals and explicit launch

`node scripts/setup.mjs` writes `ALTCLI_ENABLE_TERMINAL=true` and
`ALTCLI_ENABLE_AGENT_LAUNCH=true` into a new `web/.env.local`; a missing line means
off, so add them to an older file. With the host flags enabled,
Console observes terminals automatically. Each terminal's **Terminal / Display** toggle switches
between typing in that pane and only watching it; there is no Claim keyboard dialog, and toggling
again resets a failed connection. Several terminals and browsers can write independently,
including to the same pane (where native input can interleave). Input goes only to that pane and
holds AltCLI dispatch/setup/launch in its agent's worktree; an unverified worktree, or a period begun
before schema 21, holds every worktree. Use a desktop tmux client for tmux bindings and navigation.
Focus, observation and clicks in Display grant nothing. Automatically sized tmux windows use captured observation to avoid resizing workers;
Terminal still opens a normal native writer. Each terminal's own Display toggle stops its writer; the
toggle is also the pane's typing/viewing indicator. Held workflow checkpoint review remains explicit.

One **Agent** selector above the terminals chooses both the terminal shown and the
active Control recipient. **Parallel** shows every agent's controls side by side on wide
screens and stacked on phones, with separate drafts. **Focus** shows one agent and follows
newly working agents; Parallel holds your selection. Selecting a card shows its readiness
check beside its actions and clears the previous confirmation. Outside Plan, a **Terminal / Control**
switch shows the terminals or that Control pane in one frame (Terminal first); switching sends
nothing and clears confirmations. Plan setup addresses the whole group and keeps its own section
below the terminals. The worktree group row has **Agents** immediately left of its local
**Settings** toggle; both stay available in Stage relay. Local Settings configure Plan and
committed work; global Settings hold console preferences and host configuration. Each action's
one readiness check sits beside it; while a controller run, an uncertain delivery or request, or
manual terminal input holds the checkout, that check lists every consequence and the action clears
those holds (ending the run, stopping all typing, recording the input as accepted) before it
starts. Projects' squash, update, rebase, reset, rename, finish, removal, discard and launch use one
such **Proceed anyway** acknowledgement, and a squash refused only for possible agent activity can
be previewed anyway. **Control access**, beside the worktree selector in Console, explains
that worktree's holds and offers pause, takeover, and other recovery; nothing there is
required first. The ⌨️ status in the page heading reports the
active input connection count and whether automation is held, beside connection status. Taking control is one confirmation after a list of what to notice; for
earlier manual input its fixed acknowledgement is recorded as the decision note. Projects adds a project by its main/default starting checkout,
typed or found with **Browse…**, even with no tmux panes. **Agents → Workspace agents →
Profiles** edits executable/argument profiles; **Launch agents…**
previews exact checkout, commit and program before creating sessions named
`<profile>-<branch>`. After a reboot, each worktree's Agents tab, including main,
offers **Recreate missing sessions…** when its recorded app sessions are verified
gone. Preview and confirm fresh launches with the current saved profiles; this
keeps launch history and does not resume conversations or tasks. Unreadable tmux
state and unresolved ownership block recreation. **Check for missing sessions**
refreshes that observation without launching anything.
Launch cards show status and recovery actions; open the
checkout in Console to view its agent terminals. **Finish branch…** on a task worktree closes the sessions AltCLI
launched there after a preview and confirmation, then can remove or discard the worktree
through the usual confirmations. Each launch card also offers **Clean up…** for a dead or
missing app session, with a preview and background-work acknowledgement; its launch card and
console entry disappear after verification, without resetting the workspace. History and the
remaining agents' names and selection are retained. For a running session, **Close agent**
requires acknowledgement that closing it interrupts its work.
Launch cards and cleanup previews use the agent's saved display name; after a
rename, the original tmux session name is shown separately. Excluding an agent
from the group does not stop its CLI; closing requires separate confirmation.
Sessions you opened yourself are never closed. This is host-shell
power for the authenticated owner. See [the protocol](docs/TERMINAL-PROTOCOL.md);
feature activation is not acceptance.

Before sending an assignment to a managed Codex agent, AltCLI checks its recorded
executable and, for installations with a sibling code-mode host, that helper.
If either is unavailable, the run pauses before terminal input. Use **Projects →
Agents → Check Codex file read** on the launch card to test a suspected stall.
The 15-second check runs the recorded installation separately with a temporary
file and a local model fixture. It reports the verified SHA-256, a timeout, or the tool error.
Launch and select a replacement explicitly when needed.

## Accepted next direction

The local Implementation path supports groups, solo work, peer relay, fixed
worker/reviewer roles, committed handoffs, confirmed new-branch setup, and manual
Next turn. Plan now supports sequential independent drafts, shared-plan refinement,
exact-version endorsements, and a separate human approval checkpoint. The [ADR index](Architecture_Decision.md#accepted-collaboration-direction-not-yet-implemented)
and [workflow guide](docs/WORKFLOWS.md) describe the broader design; source support
does not imply installed-host acceptance.

Owned modern assignments expose **Add detail to this task** and literal terminal controls. Input holds the whole run until its original result validates and you review the checkpoint. A disabled input check explains its blocker beside the checkbox, next to the input. After a human-directed objection, inspect the terminals and use **Take control here** beside the input (or **Take control…** in Control access) to end the paused run before sending a new instruction; opening the panel or changing views does not release ownership. A separately saved waiting checkpoint can be restored after exactly observed external work settles; restoration sends nothing. Projects can request read-only squash-batch advice, with a fresh human preview and confirmation for every integration. See [ADR-0019](docs/adr/ADR-0019-terminal-input-and-checkpoints.md). Installed-provider acceptance remains open.

**Commit relay** is the default relay mode on a task branch. With two peers selected,
choose **Stage relay** in Implementation to review an uncommitted patch. The reviewer
stages accepted changes and leaves their improvements unstaged for the next pass.
You decide when to commit. On `main` or the recorded default branch, Stage relay
is the default for two agents. A host whose `web/.env.local`
still says `ALTCLI_ENABLE_LEGACY_RELAY=false` (older templates wrote this) keeps it
off until that line is removed or set to `true` and the backend is restarted. Its
staging contract is unchanged. A task worktree can be reused after integration:
**Main** groups Squash into main, Update from main, Rebase onto main and Reset to main.
The alignment actions update its branch after a squash, rebase it onto
main, or reset it to main, each with a preview and one confirmation. Update and Rebase warn about
active editing and manual conflict resolution; Reset warns about losing uncommitted tracked work.
Agent activity evidence does not block alignment or a confirmed branch rename. **Branch** groups Rename branch, Finish branch,
Check removal and Discard. Each worktree has **Agents** and **Branch** tabs, with **Open console**
at the right of the tab row. Agents contains names, membership, **Launch agents…** and launch status,
including empty worktrees. Branch shows the Main and Branch groups with every action button in view; a
preview or form opens below its group's buttons. Each worktree remembers
its selected tab; switching tabs keeps drafts and pending results but revokes previews.
Moving the directory is accepted design, not yet implemented.

To reuse an agent after a squash, open its checkout in Console and choose
**Clear context…** beside that agent's terminal. Confirm the named agent's empty
prompt and settled work: AltCLI sends `/clear` to Claude Code or Codex to start
a fresh conversation in the same tmux session. Files and commits stay in place.
This works on main and task branches, also with captured terminals. Its confirmation
also releases the listed terminal-input holds for that checkout, stopping its typing
connections first. Active runs and unresolved deliveries must be reconciled in
**Control access** first. A sent command is a delivery receipt; inspect the terminal for the fresh
conversation. Nothing is cleared automatically after integration.

Use [ROADMAP](ROADMAP.md#migration-and-implementation-sequence) for rollout, [OPEN-DECISIONS](docs/OPEN-DECISIONS.md) for unresolved choices, and [DESIGN-MIGRATION](docs/DESIGN-MIGRATION.md) to locate the content formerly held in the standalone collaboration draft. The draft is no longer a required document.

## Status and boundaries

This is an experimental implementation, not a production release or a security
certification. Each change's commit message records exactly what was exercised.
The server, not the browser, owns active runs. Closing or locking a page does
not stop a run. A backend restart pauses owned runs without replaying commands.

| Capability | Current behavior |
| --- | --- |
| Reading and selection | Discover eligible agents without registration; checkboxes select members, inline names preserve identity; Start pins exact instances |
| Projects and worktrees | Local repositories grouped by shared Git metadata; linked and empty worktrees remain visible; explicit confirmed creation under `~/.altcli/<repo-name>/<branch-name>` |
| Command delivery | Bounded text (multi-line delivered as one bracketed paste), exact pane checks, durable delivery receipt and uncertainty |
| Implementation groups | One or two exact registered instances, frozen into each run; solo, peers, or fixed worker/reviewer |
| Optional Plan | One or two required planners, concurrency one; drafts in AltCLI's data directory, captured shared-plan versions, exact-version approval/override and retained final text |
| Committed handoffs | One published result per completed turn in AltCLI's handoff journal, at most one direct commit (none for report-only turns), archived patches, exact review range and role checks, captured initial work, clean review entry and leftovers; a tracked log mirror is an explicit project preference |
| Automatic continuation | Server-only; correlated completion, clear background-work evidence, valid publication, frozen participants and bounded automatic turns (default 20); work hands off only when project content changed |
| Unknown evidence | Pause and retain execution ownership; never guess from terminal text or recent history |
| Human control | Explicit branch/readiness confirmation; normal Next turn at manual waits; pause does not interrupt; takeover requires inspection of all participants |
| Native terminal and explicit launch | Implemented; setup enables both host flags (a missing flag means off); installed-host/mobile acceptance remains open |
| Image attachments | Paste or pick PNG/JPEG in a Terminal-mode card, then Insert its host path (never Enter); plain Send, committed work and a Plan brief carry images to Claude Code and Codex. Private host storage; installed-host and device acceptance open |
| Native iOS / supervisor | Deferred |
| Global AI / Background assistant | Global AI A1 implemented: a user-operated Codex or Claude Code terminal with read-only app tools ([guide](docs/GLOBAL-AI.md)); installed-provider and device acceptance open. Deterministic attention, the Agents tab and Background profiles implemented locally ([guide](docs/BACKGROUND-ASSISTANT.md)). The Background runtime is implemented locally with explicit enablement, scoped Claude jobs and restart inspection, confirmed/delegated actions and a database Log ([ADR-0022](docs/adr/ADR-0022-app-wide-ai-instances.md), [ADR-0023](docs/adr/ADR-0023-app-tools-and-delegated-authority.md)) |

**Background-work evidence:** Claude uses `UserPromptSubmit` and the current
Stop payload, including background-task and cron information when available.
Both CLIs report native session startup as Ready before the first observed
prompt. Ready does not certify task completion or absence of background work.
Codex pairs native `UserPromptSubmit` with `notify` using the exact session and
turn IDs; install both hooks, restart Codex and trust the native hook through
`/hooks` after upgrading. With Codex 0.157+, use `codex --no-daemon` in tmux
(included in the Codex launch preset) so hooks retain the pane identity; add this
argument to existing profiles before relaunching. The shared daemon cannot supply
pane-correlated activity to AltCLI. Notification
prompt history is never used to infer the current command.
The Codex `notify` payload carries no such fields, so for a Codex participant the
server keeps its own evidence: it records the processes under or attached to the
pane just before delivery and, at completion, treats any process newly associated
with that pane that is still alive as active background work. Long-lived Codex
helpers that predate the turn are not counted. When neither source can answer (an older hook,
an unreadable process table, a pane whose identity changed), the completion stays
`unknown` and pauses the run. An Implementation handoff paused on completion or
background evidence shows its observed publication and task counts. A later exact
clear completion keeps it paused until **Recheck and relay** revalidates the current
workers, result and checkout. Inspect every writer before confirming. Explicit
pause, restart, manual input and changed workers still require reconciliation or
takeover; a result file alone cannot unblock a run.

## Start

Use Node 24 (`.nvmrc`). The application package is only under `web/`.

```bash
node scripts/setup.mjs
# For first-use capture checks, set ALTCLI_ENABLE_INPUT=false in web/.env.local.
cd web && npm run dev
```

Open `http://127.0.0.1:8787` and enter the token from `web/.env.local`. The token
stays in page memory unless you turn on **Stay unlocked on this device** in
Settings, which keeps it in that browser; Lock always forgets it. For first use set `ALTCLI_ENABLE_INPUT=false`, restart the
backend, and verify captures before enabling input. `mock` is a test adapter;
`tmux` remains the normal product path.

Setup installs dependencies, links skills, installs and verifies hooks, and creates
local configuration without overwriting it. Restart the coding CLIs to load their
hooks and skills. Read [docs/SETUP.md](docs/SETUP.md) before issuing commands.

## Choose a phase

The console makes **1 · Plan** and **2 · Implementation** explicit. You can skip
Plan and start coding directly; selecting a phase only configures a new run.
An active run always displays its server-owned phase separately.

### Plan first

Start from a clean checkout. Drafts and the shared plan are written to
`<data directory>/plans/<run-ID>/`, outside the checkout, so no ignore rule is
needed and planning leaves the project untouched.

Each selected planner drafts independently, sequentially, without receiving peer
content. Once every required draft is finalized, one planner synthesizes a shared
plan and the others review its exact captured version. Any edit invalidates old
endorsements. Solo becomes **Plan ready (solo)** without claiming peer consensus.
Planning does not edit project code, stage, commit, or switch branches.

**Automatic collaboration** and **Require my approval before implementation**
are independent controls. With approval required (the default), agreement waits
for **Approve & implement**. With approval waived, automatic collaboration may
transition after agreement; with automation off it still waits for **Continue to
Implementation**. Missing branch consent always waits. The workspace group is shared
by both phases; implementation roles and branch choice are separate settings. Branch creation happens only
after planning settles.

At the checkpoint inspect captured drafts, the shared plan, endorsements and
objections. **Request changes** sends a new shared brief revision to the selected
planner at that settled boundary; stale approvals no longer apply. Proceeding
despite disagreement requires an explicit override reason. A frozen copy of the
final text and authorization is retained in SQLite and included in Implementation
assignments. The automatic-turn budget is shared across both phases, never reset
by approval. Stop/pause does not interrupt a worker.

The separate `plan-handoff` skill publishes a bounded structured result outside
the checkout before finishing. Only the exact correlated lifecycle completion,
clear activity evidence and validated document capture can advance the run.
Permissions and draft withholding are cooperative; no native CLI plan-mode
sandbox or real installed-agent acceptance is claimed. Larger rosters, concurrent
drafting, mid-turn guidance and automatic restart recovery remain deferred.

### Implementation

Choose a project and worktree in **Projects**, then open its task group in Console. It has one group per agent directory, with all
eligible agents included by default and a checkbox for each. One selected member
is solo, two a pair, and three or more a larger group. Names default to the tmux session name (for example, `altcli-cc:1.1`
uses `altcli-cc`); saved names remain explicit overrides. Inline Name fields replace
registration and rename buttons. Selection supports larger groups; execution
currently supports one or two and explicitly blocks larger runs.
Choose peer collaboration or fixed worker/reviewer roles for
two members. Solo work publishes a proposal without claiming independent review.
Direct Implementation creates no artificial planning record.

Commit snapshots all staged, unstaged and nonignored untracked changes
as they stand, including unfinished work, and stops without a relay.
It does not implement pending requests or claim the task is complete. Both Relay actions require
a clean index and nonignored worktree. Confirm the displayed branch and commit: continue on a task branch, confirming its recorded baseline when it
cannot be inferred, or explicitly create a new task branch there. The default
branch and configured integration branches (`ALTCLI_INTEGRATION_BRANCHES`,
default `main,master`) are starting points only: create a task branch or task
worktree from them; integrate accepted results with a separate squash merge or
pull request. Detached HEAD needs a new named branch. The controller never
switches to an existing branch, stashes, stages, commits, or discards changes.
Confirm that selected and unselected agents sharing the checkout are settled.
Use an existing worktree or **Create task worktree** in Projects. Preview and
confirm the source checkout, exact commit, new branch and destination; creation
does not switch any existing checkout. Dirty source changes remain untouched and
are not copied. Separate clones stay separate even with matching remotes; branch
names are not project or worktree identities. Git's worktree inventory includes
empty checkouts, and explicitly used/created projects are remembered after restart.
New worktrees have no agents: prepare dependencies/environment, then launch coding
CLIs yourself or use the explicitly enabled **Launch agents…** preview and confirmation. No automatic cleanup or merge
follows completion; each linked task worktree instead offers three confirmed
end-of-task actions in Projects. Squash can run in successive batches: choose
**Squash through commit**, preview the range, edit its message, and confirm. Leave
the SHA empty for all remaining commits. Later batches resume after the last
recorded endpoint; agents in both checkouts need settled native turns and clear process evidence,
including unselected agents and subdirectory panes. Unknown evidence or surviving background work
blocks squash even when an agent displays Idle. Shell panes are allowed when the root shell is in the
foreground and no task processes remain. Ordinary Git status and worktree operations retain configured
filter behavior (including LFS); squash still refuses selected filters and external merge drivers.
Disabled squash actions
explain their blocker. **Squash into main** previews one squash commit of the task
branch through a chosen SHA into local main/default (the exact staging and
`git commit` in the checkout that has that branch checked out, the commits
involved, a conflict-free merged tree and an editable message) and performs it
on confirmation; the target checkout must be clean and unowned, and the task
branch and worktree are left as they are. **Check removal** previews and confirms
non-force removal after ancestry, an exact squash patch, or verified batches
through the current task HEAD prove integration;
modified and nonignored untracked files, panes and unresolved runs block it
(the button stays clickable and the server's exact refusal is shown; a known
occupant or owner is named beside it beforehand), ignored files are allowed with
a warning, and the branch and history remain.
**Discard…** force-removes the worktree and deletes its branch without
integration evidence after you type the branch name; it reports the commits and
uncommitted changes that will be lost and archives the handoff journal first.
Uncertain results of any of them offer inspection, never automatic retry.

Each assigned agent reads the repository's separate `commit-handoff` skill and
an immutable assignment file outside the managed checkout. The agent publishes
one JSON result to the external result path named there and, when it changed
project content, exactly one direct commit with its permitted edits; a report-only
turn publishes no commit. The controller validates the result, exact parent/range,
clean leftovers, and correlated lifecycle evidence before recording the turn in
its handoff journal (with the commit's archived patch) and scheduling another
turn. Existing lifecycle hooks remain required. The journal is app data: **Export
history** in Status downloads a worktree's runs, turns and journal as JSON, since
cloning the repository cannot recover it, and worktree removal archives any
unarchived handoff commits first. Promote enduring knowledge (rationale, tests,
usage documentation, limitations) into the repository's documents when finishing
a task. Tracking the full journal in a nonignored file (default `RELAY-LOG.jsonl`)
remains an explicit opt-in under **Collaboration settings** for projects that
need that audit trail; every turn then commits the mirrored line.

The console shows one card per agent pane, with that agent's action group directly
under its terminal output: every control's first delivery goes to the agent above
it, and every label names its recipients. **Send [agent]** delivers one standalone
instruction without an automatic commit, branch change, or relay. Its **After send**
choice follows the checked-out branch. On `main` or the recorded default, it offers
only **Nothing** and **Stage relay**: the latter sends the instruction, then requests
peer review of the uncommitted changes, with accepted work staged and the final
commit left to you. It requires two agents and Peer relay, and uses the automatic
continuation and turn limit in Collaboration settings. On task branches, **Commit** turns it
into **Send & commit [agent]** (the agent implements the instruction and publishes one
handoff commit, including the current uncommitted changes, then stops) and **Commit &
relay** into **Send & commit [agent] → relay [peer]** (the peer then reviews exactly
that commit). A turn that changes nothing publishes a report and relays nothing.
With a committed relay follow-up, a second box, **Relay note for [peer]**, carries the human's
note to the reviewer with its assignment. Leave the instruction empty on a dirty
checkout and the same button hands off the current changes as they stand instead of
doing new work: **Commit current changes [agent]** publishes one snapshot and stops,
including in solo mode; **Commit current changes & relay [peer]** snapshots first,
then the controller sends the selected baseline through the new commit to the peer
after validating publication and completion. The baseline selector appears for that
case; selecting current HEAD reviews only the current changes. Readiness and
active-run gates still apply. On a clean checkout, **Committed review** in the reviewing agent's
own card offers **Relay [agent]**, which reviews every commit
after the **Review baseline** chosen beside it. The selector lists each candidate
as a short SHA and subject: the earliest (default) is the newest commit on this
branch at which the journal records a completed turn of the recipient's, or the
task baseline when it records none; the latest is HEAD's parent (the last commit only); **Another commit…**
takes a typed SHA with a commit-list preview. The baseline is excluded and the
displayed HEAD is included; changing it needs fresh readiness. No range is guessed
from Git author or date. A range with no project content cannot be relayed as a proposal.
Send and Commit start with the card's agent (only the fixed worker's card sends);
Relay asks the card's own agent to review (only the fixed reviewer's card, under
Worker + reviewer). Local handoff commits use a command-scoped hook
override; repository hook configuration is unchanged and required checks still run.
Automatic collaboration governs later turns. Otherwise use Next turn at the
normal waiting boundary without takeover. Roles and continuation policy can
change there without resetting the budget. Fixed reviewers publish no project changes.
The settings bar above the panes summarizes the next run and switches between Plan and
Implementation; its **Collaboration settings** section (always shown in the Settings editor) holds the optional tracked relay log,
automatic collaboration, the turn budget and **Pause on a reviewer objection**; by default an objection goes
straight back to the author as the next automatic turn. A result marked `needsHuman`
pauses for scope or permission decisions. Restart and uncertain publication pause
without replay. A completed chain still needs final task-level verification.

The page has four tabs. **Console** holds the agent cards for the selected
checkout, and its **Command history** lists only that checkout's commands.
**Projects** chooses the project, worktree and group. **Agents** holds three kinds,
each with its own profiles:
- **Workspace agents**: an **Inventory** of the selected checkout's agents, and the agent launch **Profiles**.
- **Helper**: **Chat**, a Codex or Claude Code conversation with read-only app tools for this host's projects
  ([guide](docs/GLOBAL-AI.md)), with its **Session**, **Profiles** (named profiles, each a CLI, model and effort), **Evidence**
  and **Guide**, which explains the console.
- **Background assistant**: **Attention**, **Activity**, **Log**, **Profiles** and **Settings** ([guide](docs/BACKGROUND-ASSISTANT.md)).

**Settings** shows the host's effective global configuration (tmux binary and where it resolves, data store, task
worktree root, integration branches, adapter, input, allowed origins) with the
environment variable behind each value; values are read when the host starts, so a
change means editing `web/.env.local` or the shell and restarting. Settings also
holds this page's console preferences, such as staying unlocked, and links to each kind's profiles.
Every page heading shows **Attention · N**, the open attention items not yet marked seen; it opens the
Attention list, whose **Open** buttons only navigate. Paths under the host user's home directory
are shown with a leading `~`; hover a path for its full form.

Switching between tabs, agents, Parallel and Focus, Plan and
Implementation, or workspaces keeps drafts, choices, open sections and scroll
positions in page memory only: never browser storage, and Lock clears it.
Readiness is one confirmation for the whole page and never survives such a switch,
a changed checkout or setting, Recheck, a start, or a run starting or ending
anywhere; confirm it again for what is on screen.

## Using Stage relay

Select two peers in the same worktree. On a task branch such as `feature/core`,
open **Implementation → Control**, choose **Stage relay**, then use **Stage-relay review by**
on the agent who should review the patch. The next run defaults to **Commit relay**.
On `main` or the recorded default, Control opens on **Stage relay** and **Send options**
also offers **After send → Stage relay**.
Inspect both participants before confirming readiness. The transport retains its recorded instance
bindings. A directory containing two repositories is not one worktree; the backend
checks the actual root and index. The run is bound to the branch and commit shown
when it starts: if either changes, the next delivery or completion pauses it with
ownership retained, and nothing is sent. Staged and unstaged work is reviewed as
the skill defines. Nothing is committed for you; commit the finished fix yourself.

**Send** addresses one agent and never relays. **Send & stage-relay** requests one review
when the instruction finishes, even with the continuation preference off, provided
the worker actually changed the worktree: the server takes a read-only Git digest
(HEAD, index, unstaged content, untracked files) just before delivery and again at
the correlated completion. An unchanged digest, for example when the worker asked
for more information or declined, ends the run without a review so you can answer
it with a plain Send; an unreadable digest pauses. Partial edits followed by a
question still relay, since the reviewer has something to look at. **Stage-relay
review** starts a review, with optional context. The preference only determines whether a
new explicitly started run continues after `accept_and_improve` and whether an
actionable `strong_objection` is sent back to the author as a correction instruction
before returning changed work to review; it is not an armed run by itself. An
objection without a reason or continuation permission, missing evidence, exhausted
budget, uncertain delivery, or changed instance pauses the run.

Commands carry a unique `[altcli-command:<UUID>]` suffix. Hooks must echo the
exact prompt and bind its source turn/session; identical `relay` strings cannot
borrow each other's completion. Relay commands use the `relay:` prefix. The global
instruction rule must recognize that prefix as documented in [SKILLS](docs/SKILLS.md).
The marker is bookkeeping, not a new task. The skill defines its Git staging contract.

The **Control access · …** entry beside the worktree selector names who holds that worktree, **system**
(the controller's run, whether driving, paused or waiting for you) or **you**, followed by a short
detail when one applies: `paused`, `waiting for you`, a keyboard hold or unresolved manual input. Open it to
see what to notice first: an agent that may still be working, a request or delivery that may have
reached a terminal, or earlier manual input that may have run commands. Then **Take control…**
asks once, listing its steps: end this checkout's controller run, clear an uncertain-request
warning, release an older delivery hold and record your decision on earlier manual input. Each
step is its own server request, run in order; the first refusal or unknown result stops the rest
and says what was already done. Taking control never interrupts an agent or its background work,
replays input or claims success, and it is refused, changing nothing, if the controller moved to
another command meanwhile. **Pause the controller** stays available while it drives (it keeps the
run and does not send Ctrl-C or stop background jobs), and a paused run's valid checkpoint or
handoff can continue instead with one click. A paused committed handoff shows the
validated peer result and the next agent queued to review or revise it. Manual terminal
input holds handoffs in the typed agent's worktree (every worktree when that cannot be verified);
runs in other worktrees continue. **Review input
and continue** lists any remaining manual-input consequences, stops and records that
input, then reviews the saved checkpoint while keeping the run. A failed step or changed
checkpoint or view cancels continuation; **Take control** instead ends the run and its
queued handoff. No command is
silently retried. Final task-level tests and review remain your responsibility.

For a new Send, Commit or review, the Ready confirmation also authorizes replacing
any unsent text in the selected recipient's terminal prompt. A recognized draft is
cleared with editing keys and the exact new command is verified before Enter. This
avoids another takeover just because text was left in the prompt. The permission
applies only to that first delivery; automatic relay turns preserve other drafts.
An unreadable prompt or failed replacement still stops without submitting.

Once ownership is released, a restarted CLI in the same pane is
rediscovered automatically, including a verified move to another worktree. Names and group selections are preserved; your next
confirmed Send or phase start binds the new instance. A workspace reset is not
needed for an ordinary CLI restart. Unknown processes and changed pane identities
still require inspection, and no old command is replayed.

Agent activity is separate from run ownership. Native start/finish events identify
the exact CLI process, session and turn: Working can remain visible while the
controller is paused or after takeover, and Idle requires the matching settled
completion. Codex reports its completion after Stop hooks finish; long-lived
servers, watchers and other processes do not keep its finished turn Working.
Claude retains its Stop/background evidence guards because Stop hooks may continue
the agent. Controller safety checks still block relay continuation when background
work remains active or unknown. Idle describes the native
turn, not checkout readiness or permission to send. Missing turn evidence is Unknown.
An inactive peer displays Waiting while another participant has the current
relay turn. The current worker's native Idle is preserved even if the controller
has not accepted completion yet; Working evidence always stays visible.
Activity observations are live, not recovered from transcript history after a
backend restart; they never authorize relay continuation.
Codex's native Interrupt hook marks the matching turn **Interrupted** and pauses
its owned relay without accepting a handoff. Delayed events cannot interrupt a
newer native turn, and late completion cannot resume an interrupted assignment.
Pause in the web app remains a scheduling control; it does not send an interrupt
to the CLI. After upgrading hooks, review and trust Interrupt in Codex `/hooks`.
For a quiet CLI that remains Unknown, **Mark <agent> Ready** in Control access (one click) restores
Ready after you inspect its empty prompt and confirm no background writers.
It checks the exact current CLI and refuses owned runs, pending deliveries or
changed activity. It preserves workspace configuration and never certifies a
completed turn. This confirmation is in memory too; another backend restart
requires fresh native evidence or another explicit status reset.

## Technology and layout

One host-resident Next.js App Router application: React, TypeScript frontend and
Node backend, Tailwind, SQLite through `better-sqlite3`, Vitest, and Playwright.
No ttyd, PTY emulator, message broker, separate worker service, or new npm workspace.

```text
web/src/components/       Browser views and explicit human actions
web/src/server/           ControlPlane, WorkflowStore, transport Controller, tmux adapter
web/src/contracts/        JSON-only API and workflow types
web/src/core/             Validation and policy
hooks/                   CLI lifecycle normalization and correlation
scripts/                 Repository checks and conservative local installers
shared/openapi.yaml      HTTP contract, including runs and lifecycle receipts
docs/adr/                Architectural decisions
ios/                     Reserved future host-API client
```

`WorkflowStore` owns execution independently of `Store`'s short-lived delivery
reservation. All active runs and commands remain visible even when the history
panel shows only the latest 30 deliveries. Terminal input is bounded the same
way, except that unresolved input always stays visible because it still holds
its run; **Export history** remains complete. A checkpoint belongs to a run that
still holds execution ownership, so released runs keep none. One backend process
per database is supported. Restart the development backend after server-code
changes; hot reload must not replace a live scheduler or close its database
during delivery.

## Checks and documentation

```bash
./scripts/check.sh
./scripts/check.sh --e2e
node --test scripts/review-regressions.test.mjs
cd web && npm run test:workflow
```

See [ROADMAP.md](ROADMAP.md), [Architecture_Decision.md](Architecture_Decision.md),
[docs/SECURITY.md](docs/SECURITY.md), and [docs/TAILSCALE.md](docs/TAILSCALE.md).
The review-to-change map is in [docs/REVIEW-RESOLUTION.md](docs/REVIEW-RESOLUTION.md).
Historical documents under `docs/history/` are records, not current capability claims.

## License

AltCLI is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
