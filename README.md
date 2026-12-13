# AltCLI

AltCLI lets you work with Codex and Claude Code in tmux from a desktop or phone browser.
Choose a Git worktree, watch or type into its terminals, and send an instruction to one
agent or ask two agents to review each other's work. A controller on the host coordinates
each handoff and keeps the run going when you close the browser.

## Collaboration and review

The [shared Control pane](docs/WORKFLOWS.md#shared-control-for-the-next-console)
is coming soon. You’ll write one request for the selected agents in a worktree
and choose how they work together. Each agent gets your request on its first
turn. A reviewer sees it alongside the change, so it can spot missing
requirements as well as bugs.

| | Discuss | Plan → Implement | Implement |
| --- | --- | --- | --- |
| Best for | Comparing ideas | Agreeing on an approach before coding | A well-defined task |
| Who starts? | Each agent answers independently | Each agent drafts a plan outside the checkout | One agent starts work |
| Can agents start together? | Yes, when supported | Yes, for independent drafts when supported | No, agents take turns |
| What follows? | You choose which answers to reuse and preview the next prompt | Agents review and refine one shared plan | The next agent reviews the changes against your request |
| When can project files change? | Never | After agents agree on the plan and you approve it if required | On the first work turn |

### Who edits and who reviews?

With **Peer relay**, you choose who starts. Both agents take turns reviewing
and improving the work. With **Worker + reviewer**, one agent edits the project
and the other reports findings for the worker to address.

With two agents, you’ll confirm the relay before coding. The shared Control
pane will let eligible peers choose **Stage** or **Commit** after planning.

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
3. Use the agent checkboxes to select one or two group members, then choose **Open console**.
   Group members must run at the root of the same checkout. You can also add a pane
   in a subdirectory or outside Git for terminal access under **Managed directory agents**.
   [Projects, worktrees and groups](docs/SETUP.md#select-a-project-worktree-and-group)

## Send work or request a review

In **Console**, select **Implementation** and open the recipient’s **Control** tab
(the sliders on its pane). Prepare the instruction or review range first. Inspect the
agents, checkout and listed consequences, then check **Ready to send** for Stage relay
or **Ready for implementation** for committed work. Each agent keeps its own view,
so you can watch one agent while preparing a request for another.

| What you want | What to choose |
| --- | --- |
| Give one agent an instruction | Enter it, set **After send → Nothing**, and choose **Send**. |
| Review uncommitted changes | With two peers, choose **Stage-relay review by [agent]**. The instruction box takes optional review context. To have one agent do new work first, use **After send → Stage relay**. |
| Work on a task branch and publish a handoff commit | Use **After send → Commit**, or **Commit & relay** to have the peer review the new commit. Leave the instruction empty on a dirty checkout to snapshot the staged, unstaged and nonignored untracked changes as they stand. |
| Review existing commits | In the reviewing agent’s **Control** tab, expand **Committed review**, inspect the **Review baseline** and send the displayed range for review. |

**Stage relay** is the default on `main` and the locally recorded default branch.
On a task branch, two peers can switch from **Commit relay** to **Stage relay** for
one run. Changing the branch or HEAD pauses a Stage run.
**Run settings** controls automatic continuation and the turn
limit. [Stage relay](docs/SETUP.md#stage-relay) · [Committed work and review](docs/SETUP.md#2--implementation)

To **plan first**, select **Plan** in a clean checkout. Enter the shared brief,
check **Ready for planning** and choose **Start Plan**. One or two agents draft
sequentially, then refine a shared plan stored outside the checkout. By default,
you approve the final version before Implementation. The current console uses
**Commit** on a task branch after planning. Solo runs have no review handoff.
Branch consent is separate. A Plan brief, standalone instruction or new
committed-work instruction can include PNG or JPEG attachments.
[Planning workflow](docs/SETUP.md#1--plan)

## Terminals, attention and recovery

In a workspace agent’s **Terminal** tab, **Display** observes the pane. The keyboard
toggle enables typing into it. Multiple connections can type into the same pane.
Manual input holds automation for that worktree, or across the host when its worktree
cannot be verified. **Control access** shows the holds and recovery actions for the
checkout. A relay handoff can replace unsent text in the recipient’s prompt.
[Terminal controls](docs/TERMINAL-PROTOCOL.md#observation-keyboard-and-recovery)

The activity line follows commands, runs, agent work and Background actions across
tabs. **Attention** opens the inbox for issues that need a decision. **Pause controller**
stops scheduling later handoffs while the current agent can keep working. A backend
restart or uncertain delivery leaves the run paused for inspection. [Pause and recovery](docs/SETUP.md#pause-and-recovery)

**Automatic agent recovery** is on by default. After a restart, AltCLI can reopen a
confirmed missing, recovery-ready agent under its last verified tmux name using its
saved conversation ID. An unresolved provider confirmation keeps the checkout reserved.
In **Projects → worktree → Agents**, you can select a saved conversation to resume or
preview a fresh recreation. Recovering an agent leaves its workflow paused. [Agent recovery](docs/SETUP.md#agent-recovery)

**Agents → CLI installations** sets live launcher defaults for Codex, Claude Code and Antigravity CLI and previews upgrades for recognized installations. [CLI installations](docs/SETUP.md#cli-installations)

Under **Agents**, **Helper** is an interactive Codex or Claude Code session with
read-only AltCLI tools. **Background assistant** can investigate Attention items with
Claude when enabled. App actions and host commands need your confirmation or a saved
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
