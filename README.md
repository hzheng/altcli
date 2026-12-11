# AltCLI

AltCLI coordinates Codex and Claude Code sessions running in tmux. From a desktop or
iPhone browser, choose a Git worktree, inspect its terminals and send work to one agent
or two collaborators. Use **Stage relay** for uncommitted changes and **Commit relay** for
committed work on a task branch.

## Start

Use Node 24 (`.nvmrc`) on the host that runs tmux. From the repository root:

```bash
node scripts/setup.mjs
cd web && npm run dev
```

Setup installs dependencies, links skills and configures lifecycle hooks. Restart the coding
CLIs to load the hooks. For Codex 0.157+, launch `codex --no-daemon` in tmux and trust the
hooks in `/hooks`. To check terminal captures before sending commands, set
`ALTCLI_ENABLE_INPUT=false` in `web/.env.local` before starting the backend.

Open `http://127.0.0.1:8787` and enter the token from `web/.env.local`. In **Projects**,
choose the checkout, select its agents and open **Console**. For private phone access, see
[Tailscale setup](docs/TAILSCALE.md). For installation, upgrades and host settings, see
[local setup](docs/SETUP.md).

## Using Stage relay

To review uncommitted changes on `main` or the recorded default branch, select two peers in
that checkout. Open **Implementation → Control**, confirm **Ready to send**, then choose
**Stage-relay review by [agent]**. The instruction box accepts optional review context.

The reviewer stages the changes they accept and leaves their own edits unstaged for the
next pass. You decide when to commit. To have an agent make a change *before* review,
enter an instruction and choose **After send → Stage relay**. The peer reviews it if
the worktree changed. Automatic continuation and the turn limit govern later passes.

On a task branch, two peers can switch from **Commit relay** to **Stage relay** for one
run. Changing the branch or HEAD during a Stage relay pauses it. Enable new runs under **Settings → Host configuration → Stage relay availability**.
[Stage relay setup](docs/SETUP.md#stage-relay) · [Reviewer staging rules](docs/SKILLS.md#mapping-relay-to-the-skill)

## Choose a phase

### Plan first

Start **Plan** in a clean checkout. One or two agents draft in sequence, then review the
same version of a shared plan. AltCLI stores the drafts outside the worktree. Editing the
plan invalidates prior endorsements. By default, Implementation waits for your approval
and branch choice. You can also start Implementation directly. [Planning workflow](docs/SETUP.md#1--plan)

### Implementation

**Send** gives the selected agent one instruction. On a task branch, **After send → Commit**
adds one handoff commit when the agent changes project files. **Commit & relay** asks a
peer to review that commit. For unfinished work, leave the instruction empty to snapshot
the current changes, including nonignored untracked files. For existing commits, use
**Committed review** and choose the baseline. [Implementation workflow](docs/SETUP.md#2--implementation)

A new task worktree starts at the commit you confirm. Prepare its environment and start
its agents there. When the work is ready, preview **Squash into main** to integrate all
or part of the branch. **Check removal** removes an integrated worktree and keeps its
branch. **Discard** deletes both. The handoff journal lives in AltCLI’s data directory.
Use **Export history** to keep a copy. [Task worktrees](docs/SETUP.md#create-a-task-worktree)

## Native terminals and explicit launch

**Display** watches a pane. **Terminal** lets you type in it. Multiple browsers can type
into the same pane, and their input can interleave. Typing holds automation for that
worktree, or for every worktree if AltCLI cannot identify it. Inspect **Control access**
before releasing a hold. When sending, readiness also authorizes replacing unsent text in
the recipient’s prompt. [Terminal controls and recovery](docs/TERMINAL-PROTOCOL.md#observation-keyboard-and-recovery)

In **Projects**, open a worktree’s **Agents** tab. **External agents** appears below **Workspace
group** and includes panes in that worktree’s subdirectories. Panes outside a listed worktree
appear under **Other directories**. Choose **Add agent…**, review the pane and its
directory, and confirm. Agents at a checkout root then
appear in that checkout’s group. Other agents appear under **Managed directory agents** for
terminal access. **Stop managing** leaves the pane running.

Setup enables native terminals and agent launches in new configurations. **Launch agents…**
previews the checkout, commit and program. Recreating missing sessions after a reboot
starts fresh CLIs. [Launch setup](docs/SETUP.md#optional-native-terminals-and-launch)

## Status and boundaries

A spinner on a command shows that its request is in progress. The activity line stays visible
across tabs and follows runs, agent work and Background actions after the request returns.

The host owns each run. Closing the browser leaves it running. **Pause controller** stops
further handoffs while the agent can keep working. A backend restart, uncertain delivery or
missing completion evidence pauses the run for inspection. Check the terminal before taking
control or sending again. [Pause and recovery](docs/SETUP.md#pause-and-recovery)

This experimental, single-host application supports runs with one or two agents. Installed
provider and device acceptance remains open. Native terminal input gives the authenticated
owner host-shell access. [Security](docs/SECURITY.md) · [Host acceptance checks](docs/TESTING.md#host-acceptance-still-required)

Under **Agents**, **Helper** answers questions using read-only app tools. **Background
assistant** lists items that need attention and can run bounded Claude investigations
when enabled. [Helper](docs/GLOBAL-AI.md) · [Background assistant](docs/BACKGROUND-ASSISTANT.md)

## Accepted next direction

Registered repositories, app-created task workspaces and a dedicated tmux server are the
accepted direction. The records and upgrade gate are implemented. Discovery still supplies
the worktree and agent inventory. [ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md) · [Roadmap](ROADMAP.md) · [Open decisions](docs/OPEN-DECISIONS.md)

## Technology and layout

One Next.js application runs the React console and the Node controller. Run one backend
process per SQLite database. Restart it after server-code changes once active deliveries settle.

| Path | Contents |
| --- | --- |
| `web/src/components/` | Browser UI |
| `web/src/server/` | Control plane, workflow store and tmux transport |
| `web/src/contracts/`, `shared/openapi.yaml` | API types and HTTP contract |
| `hooks/`, `scripts/` | CLI lifecycle hooks, setup and repository checks |

## Checks and documentation

```bash
./scripts/check.sh
./scripts/check.sh --e2e
```

[Testing guide](docs/TESTING.md) · [Workflows](docs/WORKFLOWS.md) · [Architecture decisions](Architecture_Decision.md)

## License

[Apache License 2.0](LICENSE) · [NOTICE](NOTICE)

AltCLI records the last observed conversation of each agent it launches. With automatic recovery enabled, startup reopens a confirmed missing agent under its last verified tmux name using that saved ID. Projects also offers manual selection from its history. A missing provider handshake keeps the checkout reserved for inspection. See [agent recovery setup](docs/SETUP.md#agent-recovery).
