# AltCLI

AltCLI lets you work with Codex and Claude Code in tmux from a desktop or phone browser.
Choose a Git worktree, watch or type into its terminals, and ask one or two agents
to compare ideas, plan a change or implement it. A controller on the host coordinates
the work and keeps the run going when you close the browser.

## Collaboration and review

The [Control pane](docs/WORKFLOWS.md#shared-control)
lets you write one request for the checked agents in a worktree and choose
how they work together. Each agent gets your request on its first
turn. A reviewer sees it alongside the change, so it can spot missing
requirements as well as bugs.

| | Discuss | Plan & Implement | Implement |
| --- | --- | --- | --- |
| Best for | Comparing ideas | Agreeing on an approach before coding | A well-defined task |
| With two agents | Both answer independently at the same time | Both start separate drafts together | One agent starts work |
| What follows? | You choose which answers to reuse and edit the next request | After both drafts pass verification, the agents take turns combining, reviewing and revising one plan | With relay enabled, the reviewer checks the changes against your request |
| When can project files change? | Never | Once the plan, handoff and branch are authorized | On the first work turn |

Choose a phase in **Control**, then check agents under **For this request**.
**Edit saved group** opens the same worktree’s Agents tab in Projects. **Plan & Implement** currently needs exactly two agents, even in a
larger group. **Discuss** and **Implement** take one or two. With one agent,
Discuss returns one answer and Implement hides peer review.

### Who edits and who reviews?

With **Peer relay**, you choose who starts. Both agents take turns reviewing
and improving the work. With **Worker + reviewer**, one agent edits the project
and the other reports findings for the worker to address.

In **Plan & Implement**, choose an eligible handoff before coding. You can
confirm **Stage** or **Commit** at Start or wait for the plan checkpoint.

| Relay | What the reviewer checks | How work moves forward |
| --- | --- | --- |
| **Stage** · Two peers | Uncommitted changes in the shared checkout | The reviewer stages accepted work and leaves their own improvements unstaged for the next review. You make the final commit. |
| **Commit** · Peers or worker + reviewer | A specific commit or range on a task branch | Each turn that changes project files produces a new commit for review. |

## Start

Use Node 24, Git 2.40 or newer, and tmux on the host where you run the coding CLIs.
From the main AltCLI checkout, run:

```bash
node scripts/setup.mjs
scripts/run-server.sh -P
```

Setup installs web dependencies, links the handoff skills, configures the CLI hooks
and creates `web/.env.local` on first use. Restart existing coding CLIs to pick up
the hooks. The server script builds and starts production on port 8787.
For Codex 0.157+, launch with `codex --no-daemon` in tmux and review
and trust the AltCLI hooks in `/hooks`. Open `http://127.0.0.1:8787` and enter
the token from `web/.env.local`. New configurations enable native terminals and
agent launches. For a read-only first look, set
`ALTCLI_ENABLE_INPUT=false` before starting the backend. [Host setup](docs/SETUP.md) · [Private iPhone access](docs/TAILSCALE.md)

## Connect a worktree

1. Open **Projects**. Choose a discovered project or use **Add project** to point AltCLI
   at a local Git checkout. Expand the worktree where you want the agents to work.
2. Open the worktree’s **Agents** tab. For a CLI already running in tmux, choose
   **Add agent…** under **External agents**, inspect the pane and directory, then confirm.
   To start a new CLI, save a profile in **Agents → Workspace agents → Profiles**, then
   choose **Launch agents…** on the worktree and confirm the launch preview.
3. Check **In group** to save membership. **Open console** works on a collapsed
   worktree too.
   Group members must run at the root of the same checkout. You can also add a pane
   in a subdirectory or outside Git for terminal access under **Managed directory agents**.
   [Projects, worktrees and groups](docs/SETUP.md#select-a-project-worktree-and-group)

## Use the Console

By default, **Activity** is collapsed, **Agents** is open with terminals
stacked vertically, and **Control** is open below them. Your browser remembers
the layout and saves agent order separately for each worktree. Choose **Focus**
to switch terminals with the agent tabs or follow the next agent that starts working.

The Activity bar shows the current run and next action. Expand it for agent
activity and command history. Open **Access** on the Control bar to inspect
holds and recovery actions.

With peer roles, the agent in the first pane starts implementation by default.
Use **First agent** or **First implementer** to change that choice. Fixed roles
keep the worker first. Changing terminal focus preserves the request and recipients.

## Send work or request a review

In **Control**, select **Implement**. Review the agent names, checkout and consequences.
The labeled action confirms a routine request. A separate check appears when you
would override a hold, create a branch, replace a commit or include existing changes.

| What you want | What to choose |
| --- | --- |
| Give one agent an instruction | Choose **After send → Nothing**, leave **Relay** unchecked and choose **Send**. |
| Review uncommitted changes | With two peers, choose **Nothing** and check **Relay**. Use **Send** for new work or **Stage-relay review by [agent]** to review existing changes. |
| Work on a task branch and publish a handoff commit | Choose **After send → Commit**. Check **Relay** for a peer review. Leave the instruction empty on a dirty checkout to snapshot the staged, unstaged and nonignored untracked changes as they stand. |
| Fold work into the latest eligible local task commit | Choose **Squash to last commit**, verify the displayed tip and confirm it is unpublished. **Relay** reviews the combined commit. |
| Review existing commits | Select the reviewer, expand **Committed review**, inspect the **Review baseline** and send the displayed range for review. |

With **Relay** checked, **Nothing** uses Stage relay. **Commit** and
**Squash to last commit** use Commit relay. Two peers start with **Nothing**
on `main` or the locally recorded default branch and **Commit** on task branches.
Changing the branch or HEAD pauses a Stage run.
**Run settings** controls automatic continuation and the turn
limit. [Stage relay](docs/SETUP.md#stage-relay) · [Committed work and review](docs/SETUP.md#2--implementation)

For **Discuss**, enter a question, check one or both names beside **Ask**,
check that the prompts are empty and choose **Ask**. Each agent receives the same question
without the other’s answer or permission to edit the checkout. If a response
fails verification, AltCLI waits for the other dispatched turn and pauses
for inspection. Collapse **Independent answers** to keep Control in view.
Select the answers you want, choose **Add selected answers
to request** and edit the attributed text. Only starting a new request sends it.

To **plan first**, select **Plan & Implement** in a clean checkout. Fill in
**Task brief**, choose **After planning** and choose
**Start Plan**. Two planners start together even with automatic collaboration off.
After both drafts are verified, the first selected planner combines them and
the agents take turns refining the plan. In manual mode, use **Next turn**
for each of these steps. All planning documents stay outside the checkout.
Approval is required by default. Automatic entry requires
advance confirmation of the handoff and branch, waived approval and automatic
collaboration. Stage requires two peers and text only. Commit requires a task
branch. A Plan brief for Commit, standalone instruction
or new committed-work instruction can include PNG or JPEG attachments.
[Planning workflow](docs/SETUP.md#1--plan)

While work is underway, use **Add detail to this task**. During discussion or
parallel planning, all agents with an acknowledged active turn start checked.
Choose who gets the update and send once. AltCLI never queues it for a future turn.
Review live updates before continuing. A Stage update stops further handoffs.

## Terminals, attention and recovery

Use **■** in an agent’s toolbar to send one Ctrl+C immediately. Automation
stays held for inspection. Check the terminal to see whether the agent stopped.
In each workspace terminal, the keyboard toggle shows **View** while
observing and **Typing** when input is enabled. Multiple connections can type into the same pane.
Manual input holds automation for that worktree, or across the host when its worktree
cannot be verified. **Control access** shows the holds and recovery actions for the
checkout. A relay handoff can replace unsent text in the recipient’s prompt.
[Terminal controls](docs/TERMINAL-PROTOCOL.md#observation-keyboard-and-recovery)

The activity line follows commands, runs, agent work and Background actions across
tabs. **Attention** shows open and unseen counts across all projects. For a waiting
plan, choose **Open Control access → Show in Activity** to review the captured version.
You can leave it waiting and return later. **Pause controller**
stops scheduling later handoffs while the current agent can keep working. After a restart,
AltCLI checks each owned run. A verified, unsent handoff can proceed with the browser
closed. A possible delivery stays held. If typing needs your decision, open **Review
handoff** in Console or return through **Attention**. [Pause and recovery](docs/SETUP.md#pause-and-recovery)

To receive phone links while the browser is closed, configure [Phone notices](docs/SETUP.md#phone-notices)
under **Settings → Host configuration**. Delivery is off by default and works with Background disabled.
**Agents → CLI installations** lets the owner qualify a local Codex or Claude Code release for Background.

**Automatic agent recovery** is on by default. After a restart, AltCLI can reopen a
confirmed missing, recovery-ready agent under its last verified tmux name using its
saved conversation ID. An unresolved provider confirmation keeps the checkout reserved.
In **Projects → worktree → Agents**, you can select a saved conversation to resume or
preview a fresh recreation. A replacement agent cannot inherit a running assignment. [Agent recovery](docs/SETUP.md#agent-recovery)

**Agents → CLI installations** sets live launcher defaults for Codex, Claude Code and Antigravity CLI and previews upgrades for recognized installations. [CLI installations](docs/SETUP.md#cli-installations)

Under **Agents**, **Helper** is an interactive Codex or Claude Code session with
read-only AltCLI tools. **Background assistant** can investigate Attention items with
Codex or Claude Code when enabled. Set **Wait before investigating** in Background Settings to give yourself time to resolve issues. Phone notices still go out immediately. App actions and host commands need your confirmation or a saved
permission. Review requests and outcomes in **Log**. [Helper guide](docs/GLOBAL-AI.md) · [Background assistant guide](docs/BACKGROUND-ASSISTANT.md)

## Finish a task

In **Projects**, the worktree’s **Branch** tab offers **Squash into main** for all or
a selected prefix of the task commits. To reuse the checkout, preview **Update from main**,
**Rebase onto main** or **Reset to main…** and inspect the consequences. To retire it,
**Finish branch** helps close its launched sessions. **Check removal** previews removal
of an integrated worktree while keeping the branch. **Discard** requires the typed
branch name and deletes both on confirmation. **Command history → Export history** in
Console downloads the worktree’s runs, turns and handoff journal. [Task worktrees](docs/SETUP.md#create-a-task-worktree)

## Development and status

AltCLI is an experimental, single-host Next.js/Node application with a React console,
SQLite workflow store and tmux transport. Run one backend per store. Restart after
server-code changes once deliveries settle. **Settings → Console preferences** includes
the light and dark themes for this browser. **Settings → Host configuration** controls
Stage relay availability and automatic agent recovery for the host.

Run `node scripts/setup.mjs` once in each checkout. After active deliveries settle,
stop the other backend using the same database, then run on the server host:

```bash
scripts/run-server.sh                    # development, port 8788
scripts/run-server.sh -P                 # build and start production, port 8787
scripts/run-server.sh mbp26 -p 9000       # development + tunnel to mbp26, port 9000
```

The launcher shares the configured database and tmux socket. It reads this checkout's
`web/.env.local`, falling back to the main checkout's file for a linked worktree.
Existing agents keep their hook port; use `-p 8787` for the normal main endpoint.

With a client host supplied, open the printed localhost URL on that client using the
server's token. Ctrl+C closes the tunnel and stops the server, allowing up to 35
seconds for shutdown. See `scripts/run-server.sh -h` for options, or
`scripts/connect.sh -h` for a separate client-side tunnel.

From the repository root, run the standard checks or the gate that also runs browser tests:

```bash
./scripts/check.sh
./scripts/check.sh --e2e
```

AltCLI is not a sandbox: terminal input and agent launches give the authenticated owner
host-shell access. Installed-provider and physical-device acceptance remains open. Registry records and
the upgrade gate are implemented. Registry-only admission and a dedicated tmux endpoint
remain roadmap work. [Testing](docs/TESTING.md) · [Security](docs/SECURITY.md) · [Roadmap](ROADMAP.md) · [Architecture decisions](Architecture_Decision.md)

The [web workspace](web/README.md) contains the browser, host and JSON contracts.
The [shared API description](shared/README.md) documents the HTTP interface.
[Workflow reference](docs/WORKFLOWS.md) · [Open decisions](docs/OPEN-DECISIONS.md)

## License

[Apache License 2.0](LICENSE) · [NOTICE](NOTICE)
