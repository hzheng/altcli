# ADR-0021: Explicit repository entry and agent session launch

> October 1, 2026: [ADR-0024](ADR-0024-registered-repositories-and-managed-workspaces.md) adds confirmed repository settings (implemented as metadata) and records which task workspace each launch joins; launch becomes the only way an agent enters, base-checkout launches leave the normal flow and Create & launch is accepted, in later increments.

Status: accepted direction; implementation proposal. Setup enables its flag; a missing flag means off.

An explicit absolute repository path adds metadata through canonical Git common
directory identity. No scan, clone, dummy tmux server or Git mutation is implied.
Users prepare environments. AltCLI may explicitly launch versioned executable +
argv profiles in a main or linked checkout, after a captured preview and human
confirmation. This amends the agent-placement boundary in ADR-0012/ADR-0013;
existing branch/worktree and end-of-task consents remain separate.

Launch has durable per-checkout reservations shared with Start, keyboard input
and setup. Configure an inert placeholder's safe lifetime and exact full-UUID
marker before executing an arbitrary program once. Verify literal arguments,
absolute executable and the actual child environment, including old tmux state.
Never source shell configuration implicitly, store controller credentials in a
profile, retry an uncertain spawn, adopt a reused name or delete successful
siblings. Observed startup is not readiness. Uncertainty survives restart until
inspection or a recorded human decision; history is retained.

tmux retains execution argv in pane metadata. Launch therefore omits API keys,
OAuth tokens and proxy environment variables, including values inherited by an
existing tmux server. Use CLI credential stores; profiles requiring credential
or proxy environment variables are unsupported. Only nonsecret host settings
and configuration paths enter the launch argv.

September 25 update: a launched session is named from its profile and branch
(`<profile>-<branch>`), numbered `-2`, `-3`… when that name is live on the server or held by an
unsettled launch anywhere on the host; confirmation refuses a previewed name taken since, rather
than renaming it. Launch identity remains the session ID and full-UUID marker, never the name.
Live launched sessions are closed through the separately confirmed Finish branch of
[ADR-0013](ADR-0013-confirmed-branch-setup.md#confirmed-closing-of-launched-sessions); its history
is kept. Repository entry can also browse host directories read-only and adds the checkout Git
reports, refusing when the browsed directory, repository or branch changed since it was shown.
Launch cards provide status and recovery actions. Terminal views are in Console
when the checkout is selected; Projects does not embed a second terminal view.

September 26 extension, explicitly requested by the owner: each launch card offers
**Clean up…** for a dead or missing app-launched session, independently of finishing
the branch. A read-only preview binds the recorded server/session/pane identity and
full launch marker. Confirmation acknowledges possible surviving background work.
For a retained dead session, only the original single pane/window, unshared and
still dead, can be removed; tmux rechecks these conditions in its command queue.
A missing original session only retires its card. Names are never removal targets,
and a replacement session is never stopped by cleanup. Expanded/shared
sessions require the broader Finish branch preview or manual host inspection.

For a managed exited pane, Projects can bind cleanup to the displayed session
name and pane process as well as the launch marker. **Delete** ends with removal.
**Recreate** records the inspected name with the cleanup and, after verified
absence, offers a separately confirmed fresh launch in the same checkout. The
receipt survives a restart and can be used once. Fresh recreation and exact-ID
resume both require the original name to be free.

The cleanup decision and checkout reservation persist before any removal. Unknown
results retain ownership across restart; **Refresh launch status** checks absence without retrying.
Verified absence retires the card, console entry and terminal target without a
workspace reset. Saved registrations remain historical; surviving agents keep
their names and group selection. Launch and acknowledgement history is retained.
Existing run/delivery/setup owners and keyboard records
targeting that pane block cleanup. A keyboard on another pane may remain active;
its manual-input barrier, snapshots and workflow checkpoints are preserved. This
does not certify that background work stopped or that the task completed. SQLite
v16 prevents older backends from reconciling away an unresolved cleanup.

September 27 update: cleanup also offers **Close agent** for a running session,
with explicit acknowledgement of interrupted work. The final tmux check binds the
original pane PID. Group membership does not gate closing; existing identity,
ownership, background-work and no-retry safeguards still apply.

## CLI installations

The owner may set a host-wide executable path for Codex, Claude Code or Antigravity CLI. A bare provider name in a profile follows this setting. An explicit profile path pins its launcher. Previews for inherited paths bind the default revision and resolved file. Running instances, their identities and recovery qualifications retain their existing boundaries.

An explicit preview and owner confirmation permit upgrading a recognized existing Homebrew Codex or Antigravity cask or a managed native Claude installation. The host chooses the installer and arguments. The operation records consent before spawning, holds conflicting admissions, and retains uncertainty through restart until inspection and reconciliation. Other installations use manual maintenance. Antigravity remains a manual workspace profile.

## October 3 amendment: recreate verified missing sessions

The owner requested recovery after a host reboot. Each existing worktree, including
main, can explicitly recreate its previously observed app-launched sessions once
their original server/session identities are verified absent. A read-only check
offers the action; unreadable inspection is not absence. The preview uses current
enabled profiles and the current verified checkout, with exact executable, arguments
and new session names. Confirmation rechecks absence, the historical launch records,
checkout, profiles and normal launch gates. It reserves a fresh batch and retires
only its missing predecessors atomically, retaining their history. It never kills
or adopts a replacement session, clears an unresolved owner, resumes a conversation
or replays a task. The confirmation acknowledges inspection of possible surviving
work. Duplicate or uncertain requests follow the existing no-retry launch contract.
Sessions that AltCLI never launched still use the ordinary profile launch flow.
This is a recovery extension to the current runtime, not ADR-0024's later admission
or dedicated-socket increments. Installed-agent and physical-device acceptance
remain separate from fixture validation.

## Proposed launch completion work

Proposed future direction, not implemented: offer browser access to an exact
verified launch before it qualifies as a coding agent. The existing launch-ID
terminal target is only a starting point: unresolved launch reservations currently
block keyboard admission. A future scoped startup interaction must retain that
reservation, block unrelated automation and preserve truthful needs-attention
state. Session names alone cannot authorize access; login, trust and model prompts
must not be converted into fake readiness or automatic approvals.

Optional named host environment profiles and Create & launch remain proposals.
Environment design needs allowlists, secret references, redacted previews and
configuration-bound consent, not blanket inheritance or credentials in argv.
Creation and each launch need separate durable outcomes: never launch into a
guessed path after uncertain creation, retry an uncertain batch or delete
successful siblings. These proposals do not change today's explicit launch
consent or credential/proxy omissions. See
[open choices](../OPEN-DECISIONS.md#proposed-app-wide-assistance-and-completion-choices)
and the [roadmap](../../ROADMAP.md#proposed-app-wide-assistance-and-completion-work).

See [the protocol](../TERMINAL-PROTOCOL.md) for API, environment and recovery rules.
Remote/provider/mobile acceptance remains separate from fake and private-fixture
validation. Setup enables the feature flags; a missing flag means off.

## December 7 amendment — startup recovery

A confirmed coding-agent launch records a logical agent, its generation and running intent.
On backend startup AltCLI inspects recorded launches without waiting for Console. Reusing
a surviving process requires zero terminal input. Close agent and retiring cleanup record
stopped intent in their claim transaction. Finish branch records it only after revalidating
its checkout and preview, with each attempted kill, for the sessions it closes and for running
agents whose sessions are verifiably gone from their recorded tmux server. Recovery and Finish
share the endpoint, boot and server-generation checks for that absence. The Finish record keeps
a receipt of those stops, so inspection after an interruption reports only recorded effects. A
record from before receipts is judged by the stops tied to its request, and keeps its hold while a
session it never closed is still open. With
nothing to close, those agents alone can be confirmed. A session it leaves open, or one whose absence
cannot be established, keeps running intent. A completed worktree removal or discard stops every agent
recorded for that checkout in the same transaction. Exiting a CLI directly leaves running
intent in place. A settled launch that never recorded a session is left to its own launch
status.

Automatic agent recovery is a host-wide SQLite preference under Settings → Host configuration. It defaults to on and imports an explicitly configured legacy value once.
With launch, input and automatic recovery enabled, the host has standing authority to
resume the recorded provider UUID in the verified checkout under the last verified
tmux name. The December 8 amendment permits the last reliably observed ID as the
restore target. This includes IDs first captured at launch or during periodic live
observation. An unrecorded switch can reopen an earlier conversation. Conflicting
or missing selections require inspection. Restoring a CLI never resumes a paused
AltCLI workflow. Execution fields and executable realpath must match. A changed branch,
checkout lifetime, occupied name or competing owner blocks the effect. A replacement
gets a new launch marker and holds its checkout through the provider handshake.
Timeout and mismatch preserve ownership for inspection. Existing groups follow a
confirmed replacement for future work. Frozen runs keep their original participants.

The host may remove a dead single-pane session automatically only with an independent
execution generation that survives exit and can be checked in tmux's removal command.
tmux 3.5a lacks a qualified witness. **Inspect, clean up and restore** binds the
operator's acknowledgement to the displayed dead instance, preserves running intent,
and then applies the same resume checks. A gap leaves the historical IDs available for
explicit selection in Projects. Fresh recreation is still a separate confirmed choice.

Codex and Claude can accept turns while hooks are unavailable, so the saved ID
can lag the selection at shutdown.
Claude's live process registry can corroborate a replacement handshake. Codex sends
no resume callback; since December 8 the root thread that the replacement process
holds open for writing corroborates a Codex replacement instead. A hookless
interval or a retained registry file alone cannot establish power-loss coverage.
Since December 9, preview, confirmation and execution each refuse a resume once the
CLI's transcript for the selected ID is confirmed missing; an unreadable store, or a
Claude transcript found under another project, lets the CLI decide. Neither CLI
writes one before the conversation's first turn, so an ID observed only in the
registry or a thread lock may have nothing to resume. A replacement whose exact pane
exits before confirmation needs inspection, keeps ownership and retains its exit.
A failed-fork reply to the respawn command proves the program never started. When
tmux also verifies the marked pane is dead with process ID -1 in its own queue,
AltCLI removes its placeholder, records the launch as failed and returns a
replacement's claim to the verified-missing original, so
a later recovery check may try again. Reconciling a replacement that never reached an
observed pane also leaves the agent on its original launch, but only an explicit resume
may follow it. Stopped intent stays final for automatic recovery. After Close agent or
cleanup has verified the session's removal, the owner may preview and confirm resuming
a saved conversation, which restores running intent.

### December 12 amendment — relaunching an idle CLI

The owner can preview and confirm one live managed Codex or Claude worktree agent in CLI
installations or the worktree’s Agents tab. The current enabled profile must still
use the same provider. An adoption without a linked profile uses the current CLI
installation default and standard resume arguments without creating a saved profile.
The owner selects an exact historical ID with a readable
transcript in the current environment. Only a matching foreground observation can
preselect it. Claude recovery and relaunch accept native versioned
executables. The foreground registry must report the exact release identified by
the executable path, and the resume callback must confirm the selected conversation.
Automatic recovery still requires the original execution fields and executable path.

Recheck native idle activity, background processes, input ownership, the checkout,
profile, executable and exact foreground CLI before exit. Persist the replacement
claim first. A guarded exit targets the original CLI in a single retained tmux
pane. For a shell-backed adoption, confirmation includes exiting the plain
interactive parent shell once the CLI has exited and no jobs remain. Never type a
launch command into a shell. Respawn only after observing
the original pane dead, without forcing it or falling back to a new session.
The normal exact conversation handshake transfers group membership and retires the
old process registration. An unknown result keeps the claim for inspection and
never triggers another exit, respawn or automatic cleanup.

Homebrew can move a running Codex image to the same version’s `.upgrading`
directory before deleting it. Recognize this exact missing path for the original
adopted PID and start time only when both files are absent. Keep the recorded
executable unchanged and require the live conversation before relaunch. This
exception grants no automatic recovery or permission to dispatch with missing files.

### December 15 amendment — relaunching without idle evidence

When no current native report shows the CLI idle, the owner may explicitly accept
unverified activity for one relaunch. This covers a missing report after a server
restart, a manual ready mark, an interrupted turn and a different or unknown hook port.
The preview records the acceptance, its digest covers it, and confirmation rechecks it.
The acceptance never extends to a reported working turn, reported background work or an
in-progress activity update. This includes a current report received by another AltCLI
listener or restored from the verified journal; such reports can block but never establish idle.
Every other pre-exit check still applies: background processes, input ownership,
the checkout, the profile, the executable, the exact foreground CLI and the conversation.
Background never supplies this acceptance. If the CLI was still working, the guarded
exit interrupts that turn.

### December 13 amendment — Codex profile selection

Adoption, recovery and relaunch recognize stable numeric Codex releases in the
supported Homebrew and packaged release layouts. Native binary, exact process,
argument, transcript and foreground conversation checks still apply.
For a new adoption match the running executable. For an unlinked adoption or
its previous installation-default replacement match the relaunch target.
Use only enabled workspace profiles with safe exact-ID resume arguments.
Prefer a unique match or a single matching confirmed repository default.
Otherwise multiple matches require an owner selection. The confirmed launch
records the selected profile and all its arguments. An existing link takes
precedence. Automatic recovery never infers or changes a link.

### December 9 amendment — managing an existing pane

External agents lists live Codex and Claude panes from every directory on the configured
tmux server. Only explicit owner confirmation admits the verified foreground instance to
management. At a usable checkout root, confirmation also records the project and makes
the agent eligible for workspace selection. In subdirectories and outside Git, confirmation
provides terminal access at the observed directory. AltCLI records the exact tmux identity
and CLI process generation. A shell may be the pane's parent. Explicit release leaves
the external session running.

For a single-pane session at a checkout root, the preview can bind one enabled agent profile that resolves
to the running executable and has verified exact-ID resume arguments. Once the foreground
selection and saved transcript are verified, the existing startup recovery policy may
reopen that conversation in a newly launched session after verified absence. Other
external panes remain available for live management.

## December 15 amendment on Claude Code qualification

A confirmed two-minute preview can reserve one resolved Claude Code or Codex installation for two fixed
synthetic probes. Preview, confirmation and both probes use no worktree, so only server-wide
manual input holds apply. Qualification leaves all input records and the Background runner's
launch guard intact. Recheck selection, path, file identity, version and streamed SHA-256.
Bind profiles, consent and results to the selected provider. Older records belong to Claude Code. Exclude conflicting upgrades in both directions. Preserve private start receipts for the
wrapper, detached provider and action fixture until all groups settle. Uncertainty survives
restart. Owner inspection can release a failed attempt only after verified settlement.
[CLI installations](../SETUP.md#cli-installations) describes the owner controls.
