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
If AltCLI detects another server with the same SQLite file open, it warns at
startup and on every console tab. Each server tracks live CLI activity
separately. Let active deliveries finish, then leave one server running on
the port your agents use. The warning clears after AltCLI observes the change.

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
Agents → Workspace agents → Profiles, then let current work finish before relaunching. A profile
whose executable is `codex` (including an absolute path) without the flag is marked **needs
--no-daemon** in the saved-profile row, warned about in its editor, where **Add
--no-daemon** inserts it, and in the launch preview before any session starts.
A Codex adapter hint on a shell or wrapper instead shows manual verification
guidance. Check the command that actually starts Codex; AltCLI does not parse
the wrapper or offer to prepend a Codex option to its arguments.
Changing a profile does not change an already running session. After inspecting an idle terminal, **Mark ready** can record your observation.
The next native event updates it. Fix missing hooks before relying on automated handoffs. See the [Codex changelog](https://learn.chatgpt.com/docs/changelog)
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

<a id="upgrade-to-store-schema-21"></a>
<a id="upgrade-to-store-schema-22"></a>

### Upgrade an existing store

The current SQLite schema is **28**. From the repository root, run
`npm --prefix web run upgrade:check` to read the installed store version, migration
target and any pre-registry settlement blockers. Stop the old backend after active
deliveries settle. An upgrade of an existing versioned store creates a private
`altcli-schema-<n>-<time>.sqlite3` backup before migration. To roll back, restore
the backup with its matching application version while nothing is in flight.

| Schema | What it introduced |
| --- | --- |
| 20 | Repository and task-workspace records, with the settlement gate below |
| 21 | Worktree-scoped manual input. Older input periods keep their host-wide scope until reconciled. |
| 22–24 | Attention items and profiles, bounded Background investigations, then action permissions and their audit log |
| 25 | Logical agent identities, running intent and saved provider conversations for recovery |
| 26 | Persisted host preferences for automatic agent recovery and Stage relay availability |
| 27 | Runtime CLI defaults and confirmed installation upgrade records |
| 28 | Per-generation keyboard receipts and durable handoff recovery decisions |

On restart, the controller checks each owned run. Interrupted deliveries or
launches can require inspection. Check **Attention** and the affected checkout before starting new work.
[Background storage](BACKGROUND-ASSISTANT.md#storage-upgrade-and-recovery) · [Agent recovery](#agent-recovery)

### Upgrade to store schema 20

Stores older than schema 20 must pass the registry settlement gate. Run
`npm --prefix web run upgrade:check` before stopping the previous version. It
reads `ALTCLI_DATA_DIR` and `ALTCLI_ADAPTER` from `web/.env.local`, or accepts
a data directory after `--`. The report lists outstanding owners, deliveries,
manual input, launches, cleanup and worktree operations that need reconciliation,
and what the migration would record. Resolve the listed items using the old
backend, stop it and start the new one. An unresolved item blocks migration.
[Registry upgrade gate](adr/ADR-0024-registered-repositories-and-managed-workspaces.md#upgrade)

Migration records only what earlier records prove. Repositories await confirmation
of their base checkout and integration branch. A task worktree whose identity
has no supporting record stays pending. Git and tmux still supply the live inventory.

## Phone notices

Open **Settings → Host configuration → Phone notices**. Choose a private topic on an
ntfy-compatible HTTPS server. Enter just its origin, select a Console origin your phone can
reach and optionally replace the publishing token. Loopback on a phone points to the phone.
The server receives the topic, decision title, link and any enabled project or branch name.
Check who can subscribe before including details. Keep the publishing credential separate
from the Console access token. Clear or replace it when changing servers.

Save the settings, subscribe on your phone, then choose **Send test notice**. A test uses
the saved destination even with automatic notices off. Saving alone sends nothing. Enable
**Send phone notices** and save to receive new decisions with the browser closed.
A sent receipt confirms acceptance by the server. Check the phone separately.
After an uncertain result inspect the destination before choosing a new test. The host
never automatically repeats an attempted send. The link opens Attention after sign-in.
See [delivery and recovery](BACKGROUND-ASSISTANT.md#phone-delivery).

Run one backend per store. Before changing binaries, settle deliveries and qualification
attempts, including any interrupted groups. These tables are additive at schema 28.
Older versions can ignore qualification holds and can select setup items for Background.
Mixed-version scheduling is unsupported. Preserve unresolved ownership through upgrades.

## CLI installations

Open **Agents → CLI installations** to edit the default launcher for Codex, Claude Code or Antigravity CLI. Each tool has its own tab. A dot on a tab marks a launcher problem, an upgrade in progress or one that needs inspection. Use an absolute path, preferably the stable launcher supplied by the installer. **Use PATH** restores lookup by tool name. The page shows the launcher and its current target. A missing default can be repaired here while the server is running.

Workspace, Helper and Background profiles that name the tool inherit its default. Choose **Override path** in a profile to use a particular installation. **Launched with** shows the executable used to start a session. **Current profile uses** appears when that profile now resolves to a different path. Restarting AltCLI leaves the CLI in tmux on its original executable. Select a project heading to collapse or expand its sessions. Re-preview after editing a default. Antigravity has a manual workspace profile and no workflow adapter.

For Codex or an unlisted Claude Code release, open that CLI's tab and choose
**Qualify this release for Background**. Choose its default launcher or an enabled Background profile. Check the path, version
and hash, review both probes and confirm within two minutes. The configured login pays for
two synthetic jobs. One reads scoped evidence. The other tests exactly one approved temporary
write and duplicate approval. The host checks the executable again before each step and before
recording support. A changed path, version or hash requires fresh qualification.
If a check fails, **Latest check** shows the failed step and the available diagnostics.
These can include the provider exit code or signal, a recognized error category, a rejected
event type, the tool call count and the failed assessment check. AltCLI stores these details
with the attempt and discards raw provider output. A retry requires a fresh confirmation.
You can keep typing in workspace terminals during qualification. Earlier input tied to a
known worktree can stay unresolved. A server-wide input hold still blocks the checks.
Use **Revoke for future jobs** to withdraw local approval. Enabling Background is separate.

A running or interrupted check holds the installation against upgrades and further checks.
Existing CLI sessions and launches remain available. **Inspect probe processes** observes
the wrapper and detached groups. After verified exit the attempt becomes failed. Missing
process evidence retains the hold. Inspection never grants approval or starts another check.

**Upgrade…** opens a confirmation dialog that previews one recognized Homebrew cask (Codex or Antigravity CLI) or native Claude installation. Review the exact command and affected sessions before confirming. Escape or **Cancel upgrade** closes it without running anything. Active or uncertain work can defer the upgrade. An installer can remove files needed by a running agent. Use **Recheck** after an external update or a manual installation change.

**Update status** shows progress and the result beside the upgrade button. Select it to see the installation paths, updater output and any inspection controls. **No upgrade needed** means the updater succeeded and the executable path and version stayed the same.

For an idle Codex or Claude worktree agent, choose **Relaunch…** here or on the worktree’s **Agents** tab. This includes agents added from **External agents**. AltCLI preselects the current conversation only when it can verify the live ID and saved transcript. Otherwise, choose a verified saved conversation by time and ID. Busy agents and missing transcripts block relaunch. Unknown activity blocks it until you recheck or continue without idle evidence.

If the dialog lists manual terminal input, inspect the affected terminals first. **Acknowledge and recheck** stops the listed typing connections, records your acceptance of earlier input and checks the session again. The CLI stays open until you choose **Confirm relaunch**. After a server restart, AltCLI may still need a fresh idle report. Once the CLI reports a completed turn, choose **Recheck**. Manually marking an agent ready cannot supply that report. If you check the terminal and the CLI is idle, select the acknowledgement and choose **Continue without idle evidence** instead. The preview and confirmation then say that no idle report exists. If the CLI is still working, relaunching interrupts its turn. A reported working turn or background work, background processes in the pane and manual input still block relaunch.

If Relaunch shows two ports, either continue without idle evidence or use the port that receives the session’s activity. Existing CLI sessions keep their original hook port when you restart AltCLI. For example, if the session reports to 8787 and your development server uses 8788, wait for active work to finish, stop both web servers and run `scripts/run-server.sh -p 8787` from the desired checkout. Keep the tmux session running. For an external agent, check the hook settings it started with. The saved recovery profile cannot establish its original port.

Review the command and tmux pane before confirming. AltCLI keeps the linked profile and passes its saved arguments in order before the resume command. For example, a Codex profile with `--sandbox danger-full-access --ask-for-approval never --no-daemon` keeps all five arguments. Only choose a profile whose permissions you intend to grant.

When adding an external Codex agent, AltCLI looks for enabled workspace profiles that resolve to the running executable and support exact-ID resume. For an unlinked agent, **Relaunch** looks for matches to the current **CLI installations** default. This also works after an earlier relaunch with standard flags. AltCLI preselects a sole match or the one matching profile in the repository’s confirmed launch defaults. If several match without a single default, choose one. Confirming the preview saves the link for the replacement agent.

If no compatible profile matches, the preview shows the installation default with `--no-daemon resume <id>` for Codex or `--resume <id>` for unlinked Claude. Cancel and update the workspace profile if the arguments are wrong. AltCLI asks the CLI to exit and resumes that exact ID directly in the same pane. If the CLI runs under an interactive shell, the preview also asks to exit that shell. Unsent input and shell settings may be lost.

After a Homebrew upgrade, the old Codex process can keep running even after its executable disappears. AltCLI checks the original process and live conversation before offering to replace it. If the pane, exit or resumed conversation cannot be verified, inspect **Agents** before continuing.

After an interrupted upgrade, open **Attention → Open CLI installations**, which shows that tool's tab. Inspect the operation and launcher, and verify settlement before releasing its hold. The host retains the recorded request across restart. The read-only `upgrade:check` command also reports unresolved installation upgrades.

## Host and browser settings

In **Settings → Console preferences**, choose a light or dark **Color theme** for
this browser. **Stay unlocked on this device** keeps the token in this browser
profile until you lock it. The profile shortcuts open the corresponding editor under **Agents**.

**Settings → Host configuration** saves **Automatic agent recovery** and **Stage relay availability**
in the host's SQLite store. Both default to on. On first use, an existing
`ALTCLI_ENABLE_AUTO_RECOVERY` or `ALTCLI_ENABLE_LEGACY_RELAY` value initializes the
corresponding preference. Later changes to those variables do not override saved choices.
Edits apply across browsers to the next recovery check or new Stage relay run.

Expand **Deployment settings · read only** to see the values read at startup and their variables, including `ALTCLI_TMUX_BIN` (default `tmux`, resolved through PATH; the tab shows
where), `ALTCLI_TMUX_SOCKET`, `ALTCLI_DATA_DIR` (default
`~/.local/share/altcli`, with the adapter mode appended), the task worktree root
`~/.altcli/<repo>/<branch>`, `ALTCLI_INTEGRATION_BRANCHES` (default
`main,master`; each project's detected default branch is always added),
`ALTCLI_ADAPTER`, `ALTCLI_ENABLE_INPUT`,
`ALTCLI_ALLOWED_ORIGINS`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. They are read
once at start; edit `web/.env.local` (or the shell) and restart the host to change
one. The tab never shows the access token.

## Select a project, worktree and group

In **Projects**, the first project form is open. Use **Add project…** to reveal
it on return visits. Enter the main checkout path or select **Browse…**. You can also start a
coding CLI there in tmux and choose **Recheck**. AltCLI discovers its local
project through Git's shared metadata directory and lists all its worktrees,
including those without agents. Linked worktrees in other folders stay in the
same project; separate clones stay separate even with identical origin URLs.
Projects used by an explicit name/membership edit, Start or creation are remembered
after restart. Merely browsing is read-only and retains discoveries only for the
current backend process. Prepare dependencies in each checkout. Start the agents
yourself or preview a launch from a saved profile.

In **Projects**, select a project. Worktrees fill one column with the main checkout
first. **Open console** goes straight to that checkout. Expand its title to
manage **Agents** or **Branch**. Both tabs keep **Open console** available.
If **Launch agents…** has no enabled profile, choose **Open workspace profiles**
to go to **Agents → Workspace agents → Profiles**. After saving, choose **Return to
launch** for the displayed path. AltCLI reloads profiles for that worktree.
Review a fresh preview before confirming any launch.
Agents is selected initially; each worktree remembers its tab across Recheck, collapse and
project selection. Switching tabs keeps drafts and pending results but revokes previews.
**Create task worktree** sits beside the Worktrees heading; its form opens below
that row, above the worktree list.
The **Agents** tab contains names, members, launch status and **Launch agents…**, including empty
worktrees. The **Branch** tab shows the **Main** and **Branch** action groups, every button in view,
with each preview or form opening below its group's buttons.
To use an existing CLI, choose **Add agent…** under **External agents** and
confirm the foreground CLI and directory. This requires host input and agent launch
to be enabled. An added or launched agent at the checkout root can join the
workspace group. Subdirectory and non-Git panes can be added for terminal access.
[Agent recovery and external panes](#agent-recovery)

In Console, the worktree selector groups checkouts by project. You can switch
directly to another checkout, including one without agents. Switching preserves
drafts in the page, clears readiness and leaves running work in progress.

Under **Workspace group**, eligible managed agents are included initially.
**In group** changes save immediately. In Console, **For this request** selects
recipients for the current phase. **Edit saved group** returns to the worktree’s Agents tab.
Choose one or two agents for Discuss or Implement, and exactly two for Plan & Implement.
You can select them from a larger group without changing the group.
The **Name** column defaults
to the agent label; edit it inline and press Enter or leave the field to save,
or Escape to cancel. To give an AltCLI-launched tmux session the same name,
choose **Rename tmux to …** under **Agent status**. This also works for an
agent you renamed previously. Matching names can include letters, numbers,
spaces, hyphens and underscores.
Discovery and opening a card are read-only; exact instance bindings are checked
again at Start.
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
worktree. Launch agents in the new directory or start them there yourself, then
use **Recheck** and **Add agent…**. Collaborators must use the same directory. Creating a worktree neither starts Plan/Implementation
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
perform it under the repository's normal hook policy. **Check removal** previews whether the clean, unused
worktree can be removed. **Confirm removal** removes it and keeps the branch.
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
launched there are renamed as the preview lists, and agent and group names
that still show the old name follow. A session renamed with **Rename tmux to …** keeps its name.

Plan and review of a committed range need a clean checkout. The console lists
staged, unstaged and untracked files. To review them before committing, choose
**Stage relay** with two peers on your task branch, `main` or the recorded default.
To review the current changes as a commit on a task branch, leave the worker’s
instruction empty, choose **After send → Commit**, check **Relay** and inspect the range.
Choose current HEAD as the baseline to review only the snapshot.

Before starting work, inspect all agents sharing the checkout, including unselected
ones, for permission dialogs, ongoing work or background writers. Readiness for a
relay authorizes replacing unsent text in the receiving prompt at each handoff.
Review the listed consequences of any input hold before confirming. A run fixes
its members at start; group and name changes are refused while a run owns the
checkout.

## Shared Control and Discuss

Console opens with **Activity** collapsed and **Agents** and **Control** open.
Agent terminals stack by default. Your browser remembers your preferred layout
and saves the pane order separately for each worktree.

For peers, the first pane is the default first implementer. Check
**First agent** or **First implementer** before sending. Fixed roles keep
the assigned worker first. [Control placement and terminal layouts](TERMINAL-PROTOCOL.md#observation-keyboard-and-recovery)

Check the agent badges in **Control**. Use **Choose agents**
to change the group in Projects. The same request follows you across Discuss,
Plan & Implement and Implement. Terminal focus never chooses who gets it.
Changing the text, action or recipients clears any confirmation of extra consequences. Lock forgets the draft.

For **Discuss**, enter a text question and check one or both names beside
**Ask**. Check that every selected prompt is empty and choose **Ask**.
One selected agent answers alone. Two start together.
Each gets the same question
and may write only its own answer outside the checkout. AltCLI withholds peer
answers and verifies the worktree digest, branch or detached state and HEAD
before each delivery and at completion. These permissions rely on agent
cooperation. If one answer fails verification or activity is uncertain, the
controller waits for the other dispatched agent and pauses for inspection.
A missing completion keeps the worktree reserved. Nothing is resent.

Once the answers settle, select any you want, choose **Add selected answers
to request**, review the attributed text and start a new request explicitly.
Shorten a long draft before sending. An agent may remember its own conversation.

## 1 · Plan

No ignore rule is needed. Drafts and the shared plan are written to
`<data directory>/plans/<run-ID>/` (by default
`~/.local/share/altcli/<mode>/plans/`), beside the assignment and result files,
so planning never writes into the checkout. Planners need write access there just
as they already do for their result files.

Choose **Plan & Implement**, check two agents, fill in **Task brief** and set the roles in
**Run settings**. Check the first implementer and choose **After planning**.

- **Decide at checkpoint** waits for a handoff choice even with approval waived.
- **Stage relay** uses two peers on the current eligible branch and HEAD.
  It requires an enabled host, a text-only brief and no tracked relay log.
- **Commit relay** requires a task branch. Confirm the branch at Start or at the checkpoint.

**Require my approval before implementation** starts checked. Automatic
entry requires waived approval, automatic collaboration, agreement and an
eligible handoff and branch confirmed in advance. Review the settings,
confirm any branch creation or listed holds and choose **Start Plan**. The same two agents
participate in both phases. Planning never changes branches or project code.

Empty every planner’s prompt before starting. With two planners, **Start Plan**
starts both drafts together, even with automatic collaboration off. After both
drafts are verified, the first selected planner combines them. Agents then take
turns reviewing and revising the plan. In manual mode, choose **Next turn**
for synthesis and each later turn.

At the checkpoint, inspect the captured plan and endorsements, then approve,
request changes or stop. Changes invalidate earlier endorsements; proceeding
despite disagreement requires an override reason. Waiving approval does not enable
automation or grant branch consent. The final plan and authorization are retained
for Implementation, and the automatic-turn budget carries across both phases.

Planning uses the `plan-handoff` skill and a correlated result file. Its output
restrictions are cooperative, not a native CLI sandbox. Unsupported permissions
or uncertain completion pause the run rather than grant broader write access.

## 2 · Implementation

Choose **Implement** for direct work or enter it from Plan. In **Control**,
choose the first agent for Peer relay or check the assigned worker and reviewer.
One selected agent works solo. For Commit, confirm the displayed branch and
commit. On a task branch, continue there and confirm its
recorded baseline when it cannot be inferred; on the default branch or a configured
integration branch (`ALTCLI_INTEGRATION_BRANCHES`, default `main,master`, plus
the local `origin/HEAD`) only a new task branch or task worktree is offered, and
the server refuses anything else; detached HEAD requires a new named branch. Branch
creation occurs at a settled boundary, with clean entry or captured initial changes, separately from Plan approval.
For integration, use a separately previewed **Squash into main** in Projects
or integrate the task branch yourself.

In **After send**, choose **Nothing**, **Squash to last commit** or **Commit**.
With **Nothing**, leave **Relay** unchecked for a standalone instruction or
check it for Stage relay. With one agent, Control hides **Relay**.

The other two choices require a task branch.

- **Commit** asks the agent to publish its result and make one handoff commit if
  project content changes. Leave the instruction empty on a dirty checkout to
  snapshot all staged, unstaged and nonignored untracked changes as they stand.
- **Squash to last commit** folds new work or a snapshot into the displayed task
  tip. Confirm it is unpublished and safe to replace. AltCLI inspects local
  refs without fetching. This choice needs a known task baseline, an unsigned single-parent
  tip unique to this branch and the journal outside Git.
  It rewrites that commit once. With **Relay** checked, a peer reviews the combined replacement.
  The worker and any selected reviewer must report to the server handling
  the squash. An older server sharing the same database could otherwise
  reject the amended commit after Git has changed. Control blocks known
  port mismatches before sending. Once work is idle, run the updated build
  on the agents’ hook port or start the agents through the updated server.
- Check **Relay** with Commit or Squash to have the second agent review the
  resulting commit after the host validates publication and completion. Use **Relay note for [peer]** for guidance.
  With **Commit** and an empty instruction, inspect the **Review baseline** before committing
  the snapshot. Current HEAD includes only the snapshot. An earlier baseline
  also includes the intervening commits.
- For **existing commits** on a clean checkout, choose the reviewer in
  **Control** and expand **Committed review**. The default baseline is the recipient’s
  latest journaled handoff on this branch, or the task baseline. Select a later
  candidate for a shorter review, or use **Another commit…** to preview a typed
  baseline. The range excludes the baseline and includes the displayed HEAD.

**Run settings → Collaboration settings** saves the automatic continuation,
turn limit, objection policy and optional tracked journal for the project.
Each run keeps the values it starts with. The assigned agent uses
`commit-handoff` to publish one result per completed turn. By default a
report-only turn adds a journal entry without making a commit. **Also track the
journal in the repository** mirrors entries in a tracked, nonignored JSON-lines
file (default `RELAY-LOG.jsonl`), so report-only turns also commit. At a manual
waiting point, inspect the result and choose **Next turn** to continue. A
completed chain still needs final task-level verification.

The handoff journal (turns, reviewed ranges, findings, reported checks, archived
handoff patches) is AltCLI data under the controller data directory, not part
of the repository. In Console, open **Activity → Command history**
and choose **Export history** to download the current worktree’s runs, turns
and journal as JSON. Keep these exports with your backups,
because cloning the repository cannot recover them. Removing a task worktree in
Projects archives any handoff commit the journal has not archived yet before the
checkout is deleted. Promote enduring knowledge into the repository's own
documents as part of finishing a task.

## Pause and recovery

After a restart, AltCLI observes surviving workers in place and can send a verified
unsent assignment. It preserves explicit pauses and outstanding decisions.
Check **Attention** for a pending observation or missing evidence. Inspect the terminal
and hook connection. **Recheck handoff** can use fresh evidence from a surviving worker.
If the agent finished before shutdown, the installed adapters cannot verify its activity
during the outage. The run retains the checkout. Starting another prompt cannot clear
that hold. When manual input needs your decision,
**Review handoff…** shows which keyboards will stop and what comes next. See
[Recovering a handoff](WORKFLOWS.md#recovering-a-handoff).

Inspect the agents, then use **Take control…** in **Control access** (one confirmation) before manual intervention; **Pause controller** on the run stops scheduling.
Pause prevents further scheduling but does not interrupt workers or retract input;
explicit takeover releases ownership after inspection. Never send a replacement
command just because an HTTP response failed.

Closing or locking a browser
does not pause them. Resolve outstanding work before starting another run.

## Stage relay

In **Control → Implement**, select two peers, choose **After send → Nothing**
and check **Relay** to review uncommitted work. This is the default on `main`
or the recorded default branch. On a task branch, the default is **Commit**
with **Relay** checked. Enable or disable new Stage relay runs
in **Settings → Host configuration**. The run is bound to the branch and commit shown at start and
pauses if either changes. Its `relay` instruction rule and staging contract are
documented in [SKILLS.md](SKILLS.md#mapping-relay-to-the-skill). Direct Stage reviews of new work
include the original brief. The complete review prompt with its command marker
must fit 2,000 UTF-8 bytes. Stage after planning provides the full approved
brief and frozen plan through a per-turn text file outside the checkout.
The reviewer stages accepted changes. You make the final commit.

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
To bring an existing tmux CLI into the roster, use **Add agent…** as described in
[Agent recovery](#agent-recovery).
To launch agents from AltCLI:

1. In **Projects**, enter the absolute path of the repository's main checkout under
   **Main/default starting checkout** (or choose **Browse…**, open the folder and
   **Select this directory**), check the branch shown, and choose **Add project**.
2. In **Agents → Workspace agents → Profiles**, choose **New ▾** and then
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
   terminals can keep their own writers. Acknowledging an action can stop the listed writers
   and reconcile manual input for the affected checkout. Unscoped holds apply host-wide. If startup has not exposed a supported agent yet, inspect its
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

Claude recovery accepts native releases in the `claude/versions` directory.
The version in Claude’s live session registry must match the resolved executable.
Use `claude` in a profile to follow the configured launcher. Automatic recovery
still requires the original profile and executable. After either changes, preview
the new selection with **Relaunch** or **Resume saved conversation**.
Codex adoption, recovery and relaunch recognize stable numeric releases in the
Homebrew Cask and Codex application server release directories. Exact-ID resume
requires a native executable, `--no-daemon` and supported profile arguments.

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
