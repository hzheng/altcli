# Local setup

Use Node 24, tmux and Git 2.40 or newer on the same awake host as Codex and
Claude Code; project discovery reads `git worktree list --porcelain -z`, which
older Git rejects. Run one backend per store, as the user who owns the tmux
socket. Keep this clone available: installed hooks and skills point into its main
checkout. The installers resolve that checkout themselves and refuse to install
from a linked worktree, where `--check` still verifies the main installation, so a
disposable task worktree never owns the host's configuration.

## Install and start

The interactive-terminal dependencies are pinned in `web/package.json`.
Native browser input and session launching use the optional host flags described
[below](#optional-native-terminals-and-launch). Use Node 24
for both installation and execution; `better-sqlite3` is built for that Node ABI.
If a directory-specific shell configuration changes Node after `cd web`, run
`npm --prefix web …` from the repository root instead. After changing Node
versions, run `npm --prefix web rebuild better-sqlite3 node-pty`.

On supported Unix hosts the project postinstall step makes node-pty's packaged
`spawn-helper` executable. This fixes the macOS arm64 prebuild in node-pty 1.1.0;
it touches only that installed package's helper. Platforms without a compatible
prebuild require node-pty's native build toolchain. The recorded M0 checks cover
macOS arm64/Node 24; Linux native acceptance is still required.

From the repository root:

```bash
node scripts/setup.mjs
```

This installs the web dependencies, installs and checks the CLI hooks and skill
links, and creates `web/.env.local` with a private access token. An existing
`web/.env.local` is not overwritten. Hook changes preserve unrelated settings and
create private backups; skill links never replace real directories. Both installers
respect `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. Unsupported hook configuration or
conflicting skill directories stop setup with a diagnostic; resolve it and rerun.
In a linked task worktree the same command installs that worktree's web
dependencies, verifies the main checkout's hook and skill installation instead of
reinstalling, and copies the main checkout's `web/.env.local` rather than minting a
token: the installed hook posts the main checkout's token, so a backend started
from the worktree must accept it. Run one backend per store at a time.

Restart the coding CLIs to load the hooks and skills. For the first checks, set
`ALTCLI_ENABLE_INPUT=false` in `web/.env.local`, then start the console:

```bash
cd web && npm run dev
```

Codex needs both the native `UserPromptSubmit` entry in `~/.codex/hooks.json`
(or `$CODEX_HOME/hooks.json`) and the `notify` command in `config.toml`.
For Codex 0.157+, launch it with `codex --no-daemon` inside tmux. The shared
background server is enabled by default in that version; its hooks do not inherit
the terminal's `TMUX`/`TMUX_PANE`, so AltCLI cannot attribute turns to that pane.
This affects prompts submitted directly in xterm as well as Control commands.
The Codex launch preset includes `--no-daemon`; add it to existing profiles under
Settings → Launch profiles, then let current work finish before relaunching. A profile
whose executable is `codex` (including an absolute path) without the flag is marked **needs
--no-daemon** in the saved-profile row, warned about in its editor, where **Add
--no-daemon** inserts it, and in the launch preview before any session starts.
A Codex adapter hint on a shell or wrapper instead shows manual verification
guidance. Check the command that actually starts Codex; AltCLI does not parse
the wrapper or offer to prepend a Codex option to its arguments.
Changing a profile does not change an already running session. A manual Reset
status does not repair missing hooks: its Ready observation remains until new
native evidence arrives. See the [Codex changelog](https://learn.chatgpt.com/docs/changelog)
for the background-server default and `--no-daemon` option (available since 0.156).
Both CLIs also install SessionStart for startup/resume, so fresh sessions can
report Ready before their first prompt. Trust the additional Codex SessionStart
hook through `/hooks`. Ready is a session observation, not task completion.
Codex also installs Interrupt with its native three-second timeout limit. It
reports the exact cancelled turn as Interrupted and pauses its relay; it never
certifies completion or background-process quiescence. Trust this hook through
`/hooks` after upgrading, along with the other AltCLI hooks.
Claude also installs StopFailure, matched to `rate_limit`, so a verified usage-limit
auto-continue keeps its controller command
([ADR-0011](adr/ADR-0011-server-owned-relay-runs.md)). Restart Claude Code at an idle
boundary after upgrading.
Metadata-only hook delivery diagnostics live beside turn bindings as `*.status`
files under `~/.local/share/altcli/hook-turns/`; they contain no prompt,
response, token or raw error text.
Native hooks must be enabled (`features.hooks`, enabled by default in Codex
0.155.1). To update only hook installation, run `node scripts/install-hooks.mjs`
from the main checkout while the CLIs are idle, then restart Codex and use `/hooks` to review and trust
the AltCLI UserPromptSubmit, SessionStart and Interrupt hooks before the next command. Codex skips new or
changed native hooks until trusted; see [hook trust](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks).
A turn that
started without this native binding cannot be completed by searching notification
history; reconcile any old owned run through Pause and Take control in Control access.

Open http://127.0.0.1:8787 and enter the token from `web/.env.local`. Verify pane
captures before setting `ALTCLI_ENABLE_INPUT=true` and restarting the backend.
After configuration or server-code changes, settle active deliveries before
restarting; hot reload retains the running controller.

Display polling shares one state read across browsers and app read tools, reused
for two seconds after it finishes. State and workspace reads share an inventory
reused for five seconds; Helper's display and capture also share a five-second
read. Slow reads never overlap another read of the same kind;
recorded changes and lifecycle events invalidate reuse immediately. Failed
refreshes replace prior results and also wait before trying again. Display
timestamps describe the captured evidence, not the time of each HTTP request.
Git, tmux and process probes for these reads and periodic native-terminal checks
share a budget: four running children, at least 25 ms between starts (40/second),
and at most 256 queued probes. Saturation reports unavailable evidence; it never
closes a native terminal or revokes Helper app access, which a failed inspection
still does. Large inventories can take longer to refresh. Input, dispatch, setup
and lifecycle checks still inspect fresh evidence outside this display budget.

This bounds the repeated observation work implicated in the October 3 process
churn incident. It does not repair an already affected operating system or prove
the suspected macOS process-identity counter defect. After a settled rollout,
verify subprocess activity with the intended browser/terminal load before
returning an affected host to sustained use. `npm --prefix web run test:native`
includes an isolated Git/tmux/ps load probe; it does not test installed providers
or recovery of SSH and other system services.

### Upgrade to store schema 22

Schema 22 adds attention records and Background assistant profiles
([BACKGROUND-ASSISTANT](BACKGROUND-ASSISTANT.md#storage-upgrade-and-recovery)). It changes no run, owner, hold or launch, so a
schema 20 or 21 store upgrades without settling work first. Before migrating, the backend keeps a private
`altcli-schema-<n>-<time>.sqlite3` copy of the old store; older versions refuse the new schema, so rolling back means restoring that
copy with its matching version while nothing is in flight.

Stop the old backend while no delivery is active. On restart, the usual recovery pauses owned runs and marks interrupted deliveries
and starting launches uncertain. It keeps their owners and replays nothing, and each such run appears in Attention. Upgrading from
before schema 20 still requires the settled-store gate below.

### Upgrade to store schema 21

At a settled backend restart, schema 21 enables worktree-scoped manual input and pane-directed
browser writers. Existing manual-input periods keep global scope and their original evidence until
explicitly reconciled; restarting clears no hold. An older backend refuses this store. The read-only
`npm --prefix web run upgrade:check` reports the schema. Upgrading from before schema 20 still
requires the settled-store gate and backup described below. Do not restart during an active delivery.

### Upgrade to store schema 20

Versions that record repositories and task workspaces
([ADR-0024](adr/ADR-0024-registered-repositories-and-managed-workspaces.md)) upgrade the controller store
only when nothing is unresolved: no run owning a checkout, unresolved delivery or run input, manual
terminal input awaiting reconciliation, launch or cleanup reservation, launch still applying, starting,
exited or uncertain (or its cleanup applying or uncertain) until you reconcile, clean up or close it,
applying or uncertain worktree creation, squash, update, rename, removal, discard or Finish branch, and no
uncertain Helper start. Before stopping the previous version, run `npm --prefix web run upgrade:check`; it
opens the store read-only (taking `ALTCLI_DATA_DIR` and `ALTCLI_ADAPTER` from `web/.env.local`, or a data
directory after `--`) and lists what remains and what migration would record. Settle those with the
previous version, stop it, then start this one. Until then the new backend changes nothing and answers
every request with the same list.

The upgrade first keeps a private copy of the previous store, `altcli-schema-<n>-<time>.sqlite3`, in the
data directory. Rolling back means restoring that copy together with the matching previous version; an
older backend never opens schema 20. Delete the copy yourself once you no longer need it. Migration records
only what earlier records prove: repositories await your confirmation of their base checkout and
integration branch, and a task worktree whose identity no saved record proves stays pending. How projects,
worktrees and agents are listed does not change yet.

**Settings → Host configuration** saves **Automatic agent recovery** and **Stage relay availability**
in the host's SQLite store. Both default to on. On first use, an existing
`ALTCLI_ENABLE_AUTO_RECOVERY` or `ALTCLI_ENABLE_LEGACY_RELAY` value initializes the
corresponding preference. Later changes to those variables do not override saved choices.
Edits apply across browsers to the next recovery check or new Stage relay run.

**Deployment settings** shows the values read at startup and their variables, including `ALTCLI_TMUX_BIN` (default `tmux`, resolved through PATH; the tab shows
where), `ALTCLI_TMUX_SOCKET`, `ALTCLI_DATA_DIR` (default
`~/.local/share/altcli`, with the adapter mode appended), the task worktree root
`~/.altcli/<repo>/<branch>`, `ALTCLI_INTEGRATION_BRANCHES` (default
`main,master`; each project's detected default branch is always added),
`ALTCLI_ADAPTER`, `ALTCLI_ENABLE_INPUT`,
`ALTCLI_ALLOWED_ORIGINS`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. They are read
once at start; edit `web/.env.local` (or the shell) and restart the host to change
one. The tab never shows the access token.

## Select a project, worktree and group

Start a coding CLI in tmux inside your repository. AltCLI discovers its local
project through Git's shared metadata directory and lists all its worktrees,
including those without agents. Linked worktrees in other folders stay in the
same project; separate clones stay separate even with identical origin URLs.
Projects used by an explicit name/membership edit, Start or creation are remembered
after restart. Merely browsing is read-only and retains discoveries only for the
current backend process. Prepare dependencies and agent sessions yourself;
AltCLI does not clone repositories, move agents or configure environments.

In **Projects**, select a project. Worktrees fill one column with the main checkout
first. Click a worktree title to expand or collapse its card. Under its title and
directory, **Agents** and **Branch** tabs share a row with **Open console** at the far right.
Agents is selected initially; each worktree remembers its tab across Recheck, collapse and
project selection. Switching tabs keeps drafts and pending results but revokes previews.
**Create task worktree** sits beside the Worktrees heading; its form opens below
that row, above the worktree list.
The **Agents** tab contains names, members, launch status and **Launch agents…**, including empty
worktrees. The **Branch** tab shows the **Main** and **Branch** action groups, every button in view,
with each preview or form opening below its group's buttons.
Start agents in the worktree's root
directory: a pane in a subdirectory is listed under panes not in a discovered
workspace instead.
Selection is shown by its border/background, not a separate Selected button.

Console's **Project** and **Worktree** dropdowns switch the current view directly.
Switching projects opens the first worktree with a live coding agent (main checkout
first when it has one). Projects without agents remain listed as disabled
**no agents** options. Worktrees without agents can still be viewed using the
Worktree dropdown. Switching preserves each task group's drafts, clears readiness,
and leaves running work in progress.

Every eligible agent has a checkbox; all are included initially. One selected
agent is a solo group, two a pair, and three or more a larger group. Checkbox
changes save immediately. Larger groups can be selected, but Plan/Implementation
execution currently supports only one or two members and displays that limit.
There is no Register, Create group or Use group step. The **Name** column defaults
to the agent label; edit it inline and press Enter or leave the field to save,
or Escape to cancel. To give an AltCLI-launched tmux session the same name,
choose **Rename tmux to …** under **Agent status**. This also works for an
agent you renamed previously. Matching names can include letters, numbers,
spaces, hyphens and underscores.
Discovery and opening a card are read-only; exact instance bindings are checked
internally and persisted only on an explicit edit or Start.
All selected members must run in the worktree's root
directory and share its Git worktree/index. Separate linked
worktrees can run independent tasks concurrently; shared databases, ports and
other environment resources remain your responsibility.

### Create a task worktree

Choose **Create task worktree**, select a starting checkout, and enter a new
branch name. **Preview worktree** displays the exact committed baseline and
destination, defaulting to `~/.altcli/<repo-name>/<branch-name>`. Branch slashes
become nested directories; same-named separate clones get distinct namespaces.
Confirm the displayed details, then choose **Create confirmed worktree**. Existing
branches, paths and symlinked destination components are refused rather than
overwritten. Host read-only mode disables creation.

The source checkout is not switched. It may be dirty: staged, unstaged, untracked,
ignored and environment files stay there and are not copied into the clean new
worktree. Start coding CLIs in the new directory and Recheck; collaborators must
use the same directory. Creating a worktree neither starts Plan/Implementation
nor installs dependencies or copies secrets. Empty and finished worktrees remain
visible; completion never deletes or merges them automatically.

If creation is uncertain, inspect the destination and branch, then use **Inspect
creation result**. It verifies an exact clean result or verified absence; partial
results retain the project setup hold for human reconciliation. No Git command is
retried and nothing is rolled back or deleted automatically. A failed operation
may leave empty parent directories.

When a task is finished, each linked task worktree offers three confirmed
actions. Idle panes do not block squash; a disabled button shows its reason.
Choose a through-commit SHA to integrate a prefix, with one edited commit message
per batch; leave it empty to integrate the remainder after the last recorded batch.
**Squash into main** shows the exact squash commit that would land on
local main/default (in the checkout that has it checked out, which must be clean
and free of runs), with the commits involved and an editable message; confirm to
perform it under the repository's normal hook policy. **Check removal** verifies
integration and removes the clean, unused directory while keeping the branch.
**Discard…** deletes the directory and the branch without integration evidence:
it lists the commits and uncommitted changes that would be lost, archives the
handoff journal first, and requires typing the branch name. Check removal and
Discard stay clickable while agents, runs or deliveries occupy the worktree: a
hint names the occupant, and clicking shows the server's exact refusal (a pane
inside the checkout, modified files, missing integration evidence, or installed
CLI hooks or skill links that still point into the worktree; reinstall them from
the main checkout first). Only a
read-only host, a request in flight or unreadable state disables them. All three
record a durable result; an uncertain one is inspected, never retried.

The **Main** group holds **Squash into main** and the three ways to reuse a prepared
task worktree. The latter move the branch onto local main/default in place, keeping the
directory, ignored files such as dependencies, and the agents. Choose one of:

- **Update from main**, after **Squash into main**. A branch main already contains
  moves to main; only commits made after the last squash batch are replayed.
- **Rebase onto main**, like `git rebase main`. It replays every commit since the
  branch left main, and refuses commits main already has, such as squashed ones.
- **Reset to main…**, like `git reset --hard main`. It drops the branch's commits
  and its uncommitted tracked changes; untracked and ignored files stay. Its preview
  lists what is dropped and discarded; **Confirm reset** accepts that loss.

Every preview states the case, the equivalent Git command and the exact commands
the app runs instead. Those commands never overwrite untracked or ignored files, and
the preview refuses conflicts, which you resolve manually. Update and rebase need a clean checkout.
Their warning advises making sure nobody, including agents, is actively editing in the branch
directory. Reset warns that uncommitted tracked work will be lost. Each proceeds after one confirmation;
missing activity evidence or running agent processes do not block it, and agents are not stopped.
A rewritten
branch keeps its old tip under `refs/altcli/preserved/`, which you delete yourself
when no longer needed. Uncommitted changes discarded by a reset cannot be
recovered. Give agents fresh instructions afterwards. The **Branch** group holds **Rename branch**, **Finish branch**, **Check removal** and **Discard**.
Both groups stay in view above the forms they open.
Rename changes the task branch name in place, uncommitted work included. All of them refuse published branches
when history would change, since the app never pushes. Controller ownership still prevents overlapping
operations. Rename also proceeds on warned confirmation without agent-evidence checks; avoid concurrent
Git commands and tell agents the new branch name afterwards. The directory stays; tmux sessions AltCLI
launched there under the old branch name are renamed as the preview lists, and agent and group names
that still show the old name follow. A session renamed with **Rename tmux to …** keeps its name.

Plan and review of a committed range need a clean checkout. The console lists
staged, unstaged and untracked files. To review them before committing, choose
**Stage relay** with two peers on your task branch, `main` or the recorded default.
To review them as a commit on a task branch, commit the intended changes, then
**Recheck**, choose a **Review baseline** and use **Relay [peer]**. Keep unrelated
changes separate or create another clean task worktree.
AltCLI never automatically stages, commits, combines, stashes or discards them.

Before Start, check all agents
sharing the checkout, including unselected agents: prompts must be empty, with no
permission dialogs or background writers. Confirm readiness explicitly. Selecting
a workspace never starts or redirects a run. Renaming and saved
membership changes are blocked while a run owns the checkout.

## 1 · Plan

No ignore rule is needed. Drafts and the shared plan are written to
`<data directory>/plans/<run-ID>/` (by default
`~/.local/share/altcli/<mode>/plans/`), beside the assignment and result files,
so planning never writes into the checkout. Planners need write access there just
as they already do for their result files.

Choose **1 · Plan**, enter the shared brief, and choose the implementation roles.
The same workspace group participates in both phases. The **Collaboration
settings** section holds the optional tracked relay log, **Automatic collaboration**, the automatic turn budget,
**Pause on a reviewer objection** (off by default) and **Require my approval before
implementation**; these are independent controls, and approval is required by default.
Branch consent can be supplied now or at the checkpoint. Planning never changes
branches or project code.

One or two planners draft independently, one at a time. Peer drafts are withheld
until all drafts are finalized, then the group refines one shared plan. Solo work
produces a plan-ready result, not independent agreement.

At the checkpoint, inspect the captured plan and endorsements, then approve,
request changes or stop. Changes invalidate earlier endorsements; proceeding
despite disagreement requires an override reason. Waiving approval does not enable
automation or grant branch consent. The final plan and authorization are retained
for Implementation, and the automatic-turn budget carries across both phases.

Planning uses the `plan-handoff` skill and a correlated result file. Its output
restrictions are cooperative, not a native CLI sandbox. Unsupported permissions
or uncertain completion pause the run rather than grant broader write access.

## 2 · Implementation

Choose **2 · Implementation** to start coding directly, or enter it from Plan.
Choose solo work, peer collaboration, or fixed worker/reviewer roles. Confirm the
displayed branch and commit. On a task branch, continue there and confirm its
recorded baseline when it cannot be inferred; on the default branch or a configured
integration branch (`ALTCLI_INTEGRATION_BRANCHES`, default `main,master`, plus
the local `origin/HEAD`) only a new task branch or task worktree is offered, and
the server refuses anything else; detached HEAD requires a new named branch. Branch
creation occurs at a settled boundary, with clean entry or captured initial changes, separately from Plan approval.
Integrate accepted results yourself, preferably by squash merge or pull request.
AltCLI never switches to an existing branch, stages, commits, stashes or resets
your work.

The assigned agent uses `commit-handoff` to publish one result per completed turn
to AltCLI's handoff journal, plus one commit when it changed project content;
report-only turns commit nothing. Each agent card under its pane holds that
agent's actions. **Send** performs one standalone instruction without an automatic
commit, branch change, or relay; its **After send** choice can instead ask the agent
to publish its result as one handoff commit (**Send & commit**) and, in a pair, to have
the peer review exactly that commit (**Send & commit → relay**).
With a relay follow-up, **Relay note for [peer]** carries your note to the reviewer.
Leave the instruction empty on a dirty checkout and the button becomes **Commit
current changes [agent]**: it snapshots all staged, unstaged and nonignored
untracked changes as they stand, then stops, without finishing pending requests;
with the relay follow-up it becomes **Commit current changes & relay [peer]**.
**Relay [peer]** reviews every commit after the selected
**Review baseline**: the earliest candidate (default) is the newest commit on this
branch at which the journal records a completed turn of the recipient's, or the
task baseline when it records none; the latest is the last commit only; **Another commit…** previews a typed
baseline before sending. On a dirty checkout, the button becomes **Commit current
changes & relay [peer]**: the selected worker snapshots the current changes,
and the controller sends the selected baseline through the new snapshot for review
after validating its commit and settled completion. The baseline selector remains
available; current HEAD selects only the current changes. No instruction text is
required for this action; readiness and active-run gates still apply. Clean
checkout review requires project changes in the selected range.
Send and Commit name the worker whose card they sit in; Relay sits in the
receiving peer's or designated reviewer's own card.
The **Collaboration settings** section, always shown when **Settings** in the
settings bar above the panes is open, holds the agreement for
subsequent turns: automatic collaboration, the turn budget, and whether a reviewer
objection pauses for you (by default it is routed straight back to the author).
It also offers **Also track the journal in the repository**: an explicit project
preference that mirrors every journal entry into a tracked, nonignored JSON-lines
file (default `RELAY-LOG.jsonl`) inside each handoff commit, so report-only turns
commit too. Otherwise use **Next turn**.
A completed chain still needs final task-level verification.

The handoff journal (turns, reviewed ranges, findings, reported checks, archived
handoff patches) is AltCLI data under the controller data directory, not part
of the repository. On the Console, expand **Command history** immediately above the agent panes
and choose **Export history** to download the current worktree’s runs, turns
and journal as JSON. Keep these exports with your backups,
because cloning the repository cannot recover them. Removing a task worktree in
Projects archives any handoff commit the journal has not archived yet before the
checkout is deleted. Promote enduring knowledge into the repository's own
documents as part of finishing a task.

## Pause and recovery

Unknown completion, background work or changed agent identity pauses the run.
An Implementation run paused only at its completion/background gate offers
**Recheck and relay** after inspection. It requires current correlated clear
evidence and revalidates the publication and checkout; refreshing the page never
resumes it. See [the handoff recovery rules](WORKFLOWS.md#a-published-handoff-waiting-for-completion).
Inspect the agents, then use **Take control…** in **Control access** (one confirmation) before manual intervention; **Pause the controller** there only stops scheduling.
Pause prevents further scheduling but does not interrupt workers or retract input;
explicit takeover releases ownership after inspection. Never send a replacement
command just because an HTTP response failed.

A backend restart pauses owned runs without replay. Closing or locking a browser
does not pause them. Resolve outstanding work before starting another run.

## Stage relay

On a task branch, select two peers and choose **Implementation → Control → Stage relay**
to review uncommitted work. **Commit relay** is the task-branch default. On `main` or
the recorded default branch, Control opens on **Stage relay**. Enable or disable new Stage relay runs
in **Settings → Host configuration**. The run is bound to the branch and commit shown at start and
pauses if either changes. Its `relay` instruction rule and staging contract are
documented in [SKILLS.md](SKILLS.md#mapping-relay-to-the-skill). This option does
not change Plan or committed Implementation, which stay on task branches.

## Verify before regular use

Follow [TESTING.md](TESTING.md), then exercise Plan and Implementation with real
Codex/Claude sessions in a disposable repository. Check wrong-pane/shell/copy-mode
refusal, Unicode input, duplicate requests, stale hooks, background activity,
approval and branch consent, two browsers, pause and restart. Record actual CLI
versions, commit and results with the change they accept; mock tests do not
establish installed-agent compatibility.

Use [TAILSCALE.md](TAILSCALE.md) for private remote access. Never expose a development
server publicly. See [WORKFLOWS.md](WORKFLOWS.md) for behavior and
[ROADMAP.md](../ROADMAP.md) for remaining capabilities and acceptance work.

## Optional native terminals and launch

`node scripts/setup.mjs` writes `ALTCLI_ENABLE_TERMINAL=true` and
`ALTCLI_ENABLE_AGENT_LAUNCH=true` into a new `web/.env.local`. A missing line means
false, so an older file needs both lines added before those features appear.
Change either only at a settled boundary;
`ALTCLI_ENABLE_INPUT=false` still prevents keyboard grants, launch, project and
profile writes. Use `npm run dev` / `npm run start` in `web/` (the custom loopback
host), not bare Next commands. Install dependencies through the normal project
setup on the intended Node runtime; node-pty is loaded only for real attachments.

Prepare CLI credential stores, dependencies and hooks yourself. Launch omits API
keys, OAuth tokens and proxy environment variables to keep them out of tmux's
retained argv. Profiles requiring those environment variables are unsupported.
Agents you already run in tmux inside a checkout need none of this; they are
discovered as described in [Select a project, worktree and group](#select-a-project-worktree-and-group).
To launch agents from AltCLI:

1. In **Projects**, enter the absolute path of the repository's main checkout under
   **Main/default starting checkout** (or choose **Browse…**, open the folder and
   **Select this directory**), check the branch shown, and choose **Add project**.
2. In **Settings → Console preferences → Launch profiles**, choose **New ▾** and then
   **Claude preset**, **Codex preset** or **Other**. The preset fills the label, the executable
   name and the adapter hint. Add literal arguments with **Add argument**, keep
   **Enabled** checked, and choose **Save profile**. The executable is a name found
   on PATH or an absolute path; there is no shell parsing, and saving runs nothing.
3. In **Projects**, select **Agents** and choose **Launch agents…** on the checkout's card (empty/new
   worktrees included; **Create task worktree** can open it for the new one).
   **Add agent** adds one profile selector for one session. Add another agent for
   each additional CLI (up to six); **Remove agent** removes that entry.
4. **Preview launch** lists each session name (`<profile>-<branch>`, numbered `-2`, `-3`…
   when taken), the
   literal executable and arguments and the commit. Resolve any listed blocker,
   then confirm with **Launch N sessions** before the two-minute preview expires.
5. Each launch card shows the agent's saved display name and, when it differs,
   the tmux session name. **Refresh launch status**
   checks the recorded process and shows its result and check time beside the
   button, including unchanged results. This does not establish agent activity
   or readiness. An unresolved launch also offers
   **Reconcile after host inspection…**. Nothing is retried.
6. Choose **Open console** in the expanded worktree. Discovered agents appear there with their
   terminal views; the ticked agents form the group (use **Recheck** if one is
   missing). Use a terminal's **Terminal / Display** toggle to type there and answer prompts. Other
   terminals can keep their own writers; automation stays held until all writers stop and manual
   input is reconciled, which an action's acknowledgement does in one step. If startup has not exposed a supported agent yet, inspect its
   tmux session on the host. Startup is not readiness.

Use **Clean up…** on a launch card when its tmux pane is dead, its recorded
session has already been killed, or you want to stop its agent. Preview the exact session, acknowledge possible
background processes, then choose **Remove dead session** or **Remove launch card**.
For a running session, acknowledge the interruption and choose **Close agent**.
Cleanup retains history and never targets a replacement session with the same name.
If the result is uncertain, use **Refresh launch status**; it checks the
original session without repeating removal. Shared windows or extra panes need
Finish branch or host inspection. A keyboard on another pane may remain active;
its reconciliation barrier is kept.

Before enabling on a deployed host, follow [TERMINAL-PROTOCOL](TERMINAL-PROTOCOL.md)
and the private-fixture tests, then supervised installed-CLI acceptance. Never
restart the active controller during delivery to adopt server changes.

### Agent recovery

In **Projects**, expand a worktree and open its **Agents** tab. **External agents** appears below **Workspace group** and includes Codex and Claude panes at the checkout root and in its subdirectories. Panes without a listed worktree appear under **Other directories**. Each row shows its tmux location and current directory. Choose **Add agent…**, inspect the foreground CLI and any verified conversation, then confirm. A pane at a checkout root joins that checkout’s selectable roster and its repository is recorded. This works for primary and linked worktrees. Panes in subdirectories and outside Git appear under **Managed directory agents** after confirmation. Use **View pane** there for terminal access. **Stop managing** leaves the tmux pane open and returns a live CLI to **External agents**.

A single-pane session at a checkout root can become **Recovery ready** when one enabled agent profile matches the executable, its resume arguments are supported, and the provider confirms a saved conversation. A session whose conversation is held by a shared daemon can still be managed live. Projects → Agents shows launch history and recovery actions.

**Settings → Host configuration → Automatic agent recovery** defaults to on.
Changing it takes effect on the next recovery check. Effects also require `ALTCLI_ENABLE_AGENT_LAUNCH`
and `ALTCLI_ENABLE_INPUT`. Observation works in read-only mode. Restart the CLIs
after installing the updated hook configuration. Review the Codex hook trust screen
(`/hooks`) if startup evidence is missing.

AltCLI checks for the conversation ID at launch, during periodic observation and
when the backend restarts. It saves the ID of each managed agent in SQLite even
when automatic recovery is off. Claude
exposes the ID in its live process registry. For Codex, AltCLI checks the foreground
process's open thread locks and rollout metadata. A new Codex thread can have an
ID before its first saved turn.

After a restart, AltCLI reuses surviving agents. With automatic recovery on, a
confirmed missing agent is launched once in its original checkout, under its last
verified tmux name, using the last saved conversation ID. A switch immediately
before shutdown can be missed. An occupied name, a missing or conflicting ID, or
an unresolved restore requires inspection. Up to eight launches can await attention
across the host. Recovery waits for earlier replacements when it needs a slot or
another batch in the same checkout. Each replacement has a 90-second confirmation
window measured from its batch reservation. An unresolved checkout stays reserved
after that window expires. Projects also offers explicit selection from saved
history. Reopening a conversation leaves paused workflows paused.

Recovery retains approved tool paths, locale and provider storage. It refreshes
terminal settings and the SSH agent socket. The user identity and hook endpoint must
match. A legacy launch can capture its old environment only when its digest matches.
Projects shows the last verified tmux name. Close agent or retiring cleanup stops
recovery. A stopped agent with saved history still offers **Resume saved conversation**;
only that confirmed resume restarts it. Exiting at the CLI leaves the agent expected
to run at the next startup. To inspect, resume or clean up an agent, open its
worktree in **Projects**, select **Agents** and look under **Stopped agents and
recovery**. Missing agents and pending resumes appear there alongside agents
you stopped. A section containing only stopped history starts collapsed.

Exact-ID resume accepts only provider releases whose resume behavior was qualified,
listed by `qualifiesForResume` in `web/src/core/policy.ts`; another release blocks
the resume preview. A CLI update can therefore stop resume until its release is
qualified. A workspace agent profile can name a qualified Claude release in its
native `versions` directory to keep resuming meanwhile. A running agent still
verifies after an update deletes the file it was started from.

AltCLI confirms a Claude resume from its callback and matching foreground registry.
Codex sends no resume callback, so AltCLI confirms it from the selected thread that
the replacement process holds open. A confirmed agent keeps its group membership.
In Projects → Agents, an exited pane from a managed launch has **Delete** and
**Recreate** actions on its row. Delete removes the confirmed dead tmux session.
Recreate removes it and opens a separate preview for a fresh agent in the same
checkout, using the exact name shown on the row. You can return to the preview
after a restart. An occupied name or a checkout held by another launch blocks
creation. For a missing session with saved history, **Resume saved conversation**
checks the selected ID and opens the preview. Confirm **Resume in** to start it.

An agent lost before its first turn can have a conversation ID with no saved
transcript. When AltCLI confirms the transcript is missing, automatic and manual
resume stop and tell you to launch a new agent. If AltCLI cannot inspect the
transcript store, it lets the CLI try to resume. If the replacement exits before
confirmation, the next check reports the exit and its status when tmux provides it.
If startup is uncertain or the evidence differs, check the host for the original
agent, any replacement and background work. **Reconcile after host inspection**
releases the checkout and leaves the conversation unverified. If the replacement never
reached a tmux pane, the agent keeps its original launch: after checking that no copy
is running, use **Resume saved conversation**. Automatic recovery does not retry it.

If tmux reports that it could not start the program (a failed fork), nothing ran.
AltCLI removes the empty session, marks the launch failed and frees the checkout and
name, so you can launch again. A resumed agent keeps its saved conversation for the
next recovery check or **Resume saved conversation**.
