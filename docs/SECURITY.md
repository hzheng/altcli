# Security and operational boundary

The host owns workflow execution and verifies each handoff. The controller inspects Git
during a relay. Separate, confirmed operations can create a branch or worktree,
squash into an integration checkout, reuse or rename a task branch, or remove or
discard its worktree. Each has its own preview and ownership rules. [ADR-0013](adr/ADR-0013-confirmed-branch-setup.md)

AltCLI controls coding agents with their existing host privileges. It is not a
sandbox, process attestation system or lock against external filesystem writers.
A malicious agent running as the same Unix user can access the token or tmux socket.

## Access

The backend binds to 127.0.0.1. Browser API calls and lifecycle hooks authenticate with the 256-bit owner bearer
token. Helper and Background use scoped loopback capabilities for their tools. Exact host/origin allowlists,
cross-site refusal, bounded JSON and literal terminal arguments remain enforced.
The console renders captured output as text. Background host commands require
the authority described under [app-wide assistant authority](#app-wide-assistant-authority). The token grants read access to all pane previews on the
configured tmux server, even panes not registered as workers.

Keep token/config/store backups private. Setup uses restrictive file modes; browser
tokens remain only in memory unless the user turns on **Stay unlocked on this
device** in Settings, which keeps the token in that browser's local storage so the
page reopens without it (anyone using that browser profile can then open the
console; the host still checks the token on every request, a refused token is
dropped, and Lock always forgets it). Never use NEXT_PUBLIC_* for a secret. Hook posting is
restricted to loopback; ordinary remote access uses private Tailscale Serve, not
public Funnel. The theme initializer and palette stylesheet are fixed inline content.
Include their hashes or supply nonces when configuring a production CSP. Production CSP,
device pairing/revocation and rate-limit hardening remain acceptance work, not claimed protections.

## Delivery and execution

The transport reservation protects delivery only. A separate server-owned run
retains execution ownership across clean deliveries. Only current correlated
completion plus explicit clear background-work evidence can schedule another
participant. Missing evidence pauses. No outcome line alone proves quiescence or
correct Git staging. No terminal text is parsed as an authorization signal.

Events carry exact command nonce and prompt echo, pane/server/socket identity,
source session and turn. Claude requires a matching start acknowledgment; old
follow-up events cannot complete a newer turn. The session is pinned within a
command, not across the registration. Event dedup and next-command creation are transactional.
The owner token is the trust boundary; these event identities are correlation, not
cryptographic attestation of a CLI.

One backend process per database is supported. Startup pauses active runs and
never replays uncertain sends. A browser is an observer/controller client, never
the scheduler. Locking or closing it does not pause the server. Multiple views
share the same run policy and budget. Use **Pause controller** to stop future handoffs or **Take control…** to reconcile and release the checkout.

Pause does not interrupt an in-flight send or running/background process. Explicit
takeover requires the human to inspect all participants, stop writers and reconcile
partial input. It releases ownership without recording task success. External
terminal typing remains outside the controller's filesystem authority; unmarked
Claude starts pause affected runs when the hook reports them. There is no guarantee
of observing every external command or descendant writer.

## Git and lifecycle limits

Pairs require canonical root/gitdir/standard-index identity. Custom per-worker
GIT_INDEX_FILE and related overrides are unsupported and must not be used. Pane
identity and process-name checks narrow but do not eliminate the check/use race.

Codex notify does not supply background-work proof, so the server compares the
processes under or attached to the pane before delivery and at completion. This
detects surviving work in the pane's process tree or on its controlling terminal;
it is not process attestation and cannot prove the absence of deliberately detached
work. An unreadable process table remains unknown and pauses. Claude versions
without current Stop response/background fields also pause. Installed-version and
real-agent acceptance is required before leaving a run unattended.

## Installation and storage

CLI defaults and installation upgrades require owner access with host input and agent launch enabled. The web console previews a fixed installer command for a recognized installation and verifies the target at confirmation. The updater runs as the host user with bounded output, a deadline and a durable upgrade hold. CLI status reads inspect filesystem metadata. Custom wrappers and version pins use manual maintenance. [CLI installations](SETUP.md#cli-installations)

The hook installer validates both edit plans first, preserves unrelated entries,
refuses unsupported TOML, backs up changed files with mode 0600 and atomically
replaces each file. Two files are not a single transaction; retain backups until
validation succeeds. Concurrent external edits and configuration formats outside
the supported subset require manual reconciliation.

The host refuses to open a store written with a newer schema. See [store upgrades](SETUP.md#upgrade-an-existing-store) for the current version and rollback procedure. Delivery
history, lifecycle inbox, run/turn records and prompt text are plaintext outside
managed worktrees. Workflow/audit retention is not yet pruned. Raw screen snapshots
are not stored. Hook correlation context is private local data. No runtime log or database
should be committed. The handoff journal is such app data: it stays under the
controller data directory, and its export (`/api/v1/history/export`) carries
prompts, findings and archived patches in plaintext, so store exports with the
same care. The schema-20 upgrade ([ADR-0024](adr/ADR-0024-registered-repositories-and-managed-workspaces.md))
leaves a `0600` copy of the previous store, with the same plaintext, in the data directory until you delete it,
and answers only with the list of unresolved work, rather than migrating, while any owner or uncertain operation remains. The optional tracked relay log is a distinct protocol artifact defined
by ADR-0014, not permission to commit runtime data. The original review skill remains responsible for staging;
the staging controller issues no Git mutations and does not independently prove its outcome.
Stage relay runs on task branches, `main` and the recorded default branch. Each run is bound to the branch and commit confirmed at start and rechecked read-only
before every delivery and at each completion; a change pauses the run with ownership retained.
Confirmed **Update from main** and **Rebase onto main** (ADR-0013) add controller Git writes to a clean
linked task worktree: replayed commits written with `git commit-tree --no-gpg-sign` (object database
only), a create-only `refs/altcli/preserved/<requestId>` ref at the old tip, and
`git checkout --no-overwrite-ignore --no-recurse-submodules -B`. Confirmed **Reset to main** writes the
same ref and checkout. Before the checkout, it discards the uncommitted tracked changes the user previewed
and explicitly confirmed losing, with `git reset --hard HEAD`. Those changes cannot be recovered; untracked and
ignored files are untouched. Repository hooks are disabled for every ref and worktree write. The app never deletes recovery refs, so old task history stays reachable locally until the
user deletes them. Update, Rebase and Reset warn about concurrent editing and proceed on human confirmation
without native activity or process-evidence prerequisites. Update and Rebase leave conflicts for manual
resolution; Reset warns about permanent loss of uncommitted tracked work. They do not stop agents.
Confirmed **Rename** runs `git branch -m` with hooks disabled, then the previewed `tmux rename-session`
for each still-verified open session AltCLI launched there, whatever branch its name recalls, except one renamed to its agent name. Its warning advises avoiding concurrent
Git commands and telling agents the new branch name; missing or active native/process evidence does
not block preview or confirmation. All refuse run ownership. None fetches or pushes.
Directory move is not implemented.

---

## Validation and permissions

### Workspace and group readiness before any new run

Validate the selected workspace against current pane discovery, not a cached display label: exact instance identities/generations; eligible adapters; distinct members; enabled member-count limit; common canonical cwd; common local worktree/index; clean-entry requirements; and no conflicting owner. Unknown/non-agent panes are not automatically selected. Surface relevant unselected agents sharing the checkout and reconcile potential writers.

Validate one-member groups as solo, not two references to one instance. Worker + reviewer requires distinct identities; Peer relay also needs two. Enforce these server-side. The later N-agent Plan policy is enabled only after its complete-roster, adapter, and recovery checks are accepted; discovering three panes alone does not enable it.

Branch setup uses [ADR-0013](adr/ADR-0013-confirmed-branch-setup.md)'s separate confirmed operation. Publication validation remains read-only, and run inspection does not implicitly authorize creating a branch or fixing the environment.

### Project identity and task-worktree creation

Projects use canonical local Git common directories, not remote URLs. Worktree/index
identities still own execution; never replace that lock with the shared project key.
Git worktree inventory can show empty or unavailable checkouts without claiming any
agent is ready. Discovery and navigation do not mutate Git or save registrations.

Confirmed creation is constrained to a known project, revalidated source identity,
exact committed baseline, new branch and unused destination under the task-worktree
root. Normal bearer/origin checks and host input enablement apply. Use argument
arrays, disable hooks for setup, and reject branch/path collisions, destination
symlinks and overlap with known checkouts or controller metadata. The source may
be dirty because no source file/index is copied or changed. Do not copy ignored
secrets, install dependencies, launch/move agents or edit ignore rules.

Persist the operation and a project-scoped setup owner before Git. Identical requests
return their recorded result, and restart never replays creation. A failure after
attempting Git retains uncertain ownership until explicit read-only reconciliation.
No automatic rollback, branch deletion, worktree removal or cleanup is permitted.
Explicit worktree removal has its own preview, exact integration evidence, clean
tracked/nonignored state, occupancy checks and durable uncertainty owner under
ADR-0013. Ignored files are deleted with the checkout after a confirmation warning;
removal never uses force and retains the branch and history.
**Finish branch** (ADR-0013, September 25) is the only path that closes tmux sessions: it
closes only sessions AltCLI launched for that worktree, proven by server identity, session ID
and the full-UUID launch marker, after a preview whose evidence digest must still match and an
explicit acknowledgement when work may be running. It kills by session ID with an argument
array, never by name or `kill-server`, keeps survivors and uncertain results owned, and then
reuses the confirmed removal or discard unchanged. Sessions the user opened are never closed.

**Rename tmux to …** renames one session AltCLI launched to its saved agent name, limited to
letters, numbers, spaces, hyphens and underscores. AltCLI refuses the rename if a run or
delivery owns the checkout. In the same command queue as the rename, tmux verifies the
current session name, server, session, window and pane identities, and launch marker.

The host directory browser used to add a project is read-only: it lists immediate folder names
(bounded, directories only, symbolic links shown with their destination) and Git's
classification of the listed directory to token holders. It reads no file contents and creates
nothing; adding still re-inspects the path and refuses a changed checkout, repository or branch.
These checks do not prevent a malicious same-user path race or configured Git
filters from running during an ordinary checkout; use trusted repository settings.
Ordinary status inspection, including workspace discovery and lifecycle verification, uses the repository's
configured filters and filesystem monitors. Use trusted repository settings; the public squash endpoint's
discovery refresh also has those semantics. Squash's own status and merge reads preflight selected filters,
external monitors and merge drivers, including initialized submodules. Its execution requires current native
and process evidence for agents in both checkouts. Shell panes need a foreground root shell and no task
processes; only argument-checked bounded sleep prevention is excluded alongside known CLI infrastructure.
Display acknowledgements do not establish writer clearance. Checks precede mutations; later activity does
not invalidate an already verified squash commit. These observations provide no OS isolation from external writers.

### Validate implementation publication, not just its existence

| Area | Intended validation |
| --- | --- |
| Identity | Expected run, bound workspace and group/membership revision, turn, exact participant generation, action, and policy revision. |
| Branch lineage | Recorded checked-out implementation branch, expected publication parent and task history; no silent branch following, divergence, or rewritten turns, including when main was explicitly chosen. |
| Review scope | Recorded baseline/head match the proposal actually assigned. |
| Log | Exactly one valid new entry; previous entries preserved; required fields and judgment valid. |
| Project diff | This turn's changes outside the exact log path. |
| Permission | Reviewer-only and objection turns do not alter project content. |
| Pre-existing work | Clean entry and pre-dispatch checks prevent earlier user work from being swept into a handoff. |
| Task scope | Enforce a controller-assigned path allowlist when an implementation action defines one. Planning file assignments use the separate phase-specific checks below. Otherwise show the complete project diff for review rather than claiming semantic scope can be inferred automatically. |
| Duplication | Not already consumed; competing publications for one turn are a conflict. |
| Evidence | Reported checks and limitations attributable to the revision evaluated. |
| Leftovers | Post-publication leftover digest is empty ([Publication, hooks, and completion evidence](adr/ADR-0017-phase-orchestration-and-evidence.md#publication-hooks-and-completion-evidence)). |
| Consistency | An explicitly supplied structured summary agrees semantically with decision plus derived diff; no duplicate result line is required ([What the log records and what Git supplies](adr/ADR-0014-commit-relay-and-deprecation.md#what-the-log-records-and-what-git-supplies)). |

Fast-forward publication is the starting policy; divergence pauses for reconciliation rather than force-push, reset, or rebase. A protocol violation is never "repaired" by rewriting user changes or laundering reviewer edits into a report-only result.

### Trust and human authority

A structured acceptance is a judgment, not proof of correctness, and a log entry does not cryptographically prove which model authored the work. Keep the narrow terminal interface, explicit targets, authentication/origin controls, read-only option, and no automatic retry of uncertain delivery. Host commands use only the confirmed Background action boundary described below. Permission escalation, destructive actions, scope expansion, and unresolved product choices require explicit human authority, including the owner's saved Background permissions where applicable. Same-user agents already have the filesystem, credentials, and tmux socket: scheduling checks and skill instructions are not operating-system boundaries.

### Plan validation and permissions

Before Plan entry: validate the clean project, common brief/baseline, selected group size under the enabled limit, N distinct eligible registrations in the same canonical cwd/worktree/index, complete required roster, safe distinct filenames, and narrow ignore/untracked state. Native output constraints are adapter-specific and cannot be bypassed by broadly enabling edits.

During drafting: allow disjoint active output grants only. At a completion, verify the completing artifact and protected project state while permitting other active owners to change their own assigned drafts. Frozen/idle/unassigned artifacts remain protected; unexpected files are not silently included. Before synthesis, verify the complete finalized manifest and that no draft writers remain active. Underlying snapshots do not prove who wrote an active peer's file or prevent reads.

During refinement: one writer, exact input/output versions, and an endorsement set for the required roster. On every change, invalidate stale approvals. Agreement from two agents cannot complete a later N-agent plan unless those two are the explicitly chosen required set under a new human-authorized roster revision. N=1 produces a version-bound solo recommendation and uses the approval gate without claiming an independent endorsement.

Before implementation: consume an exact-version human approval or a valid preauthorized agreement once, with all planning activity settled. Preserve final text, membership, findings, and authority. A plan document copied into the project during implementation is a protocol violation, not a reason to exclude more paths from project review.

Validate the actual file schema as well as hashes: expected regular file, bounded size, acceptable text encoding, no unexpected path indirection, and supported result fields. File content is untrusted display data; a plan instruction cannot grant itself runtime permissions or approve a phase transition.

## Native keyboard and launch permissions

An authenticated keyboard or launch user has host-shell power. Browser input stays
on its original pane, while desktop tmux clients can navigate and create shells;
executable profiles can run arbitrary programs. Worktree-scoped manual holds do not
isolate absolute paths, shared Git state or ports. Unknown targets and pre-change
periods retain a global hold.
This is not a sandbox. Keep the token and tailnet access limited to the owner.

The WebSocket upgrade requires exact Origin and Host; the short-lived, single-use
ticket is sent only in its first frame after a bearer-authenticated HTTP request.
No URL credentials, compression, raw input persistence or automatic uncertain
replay. Output has renderer credit and bounded queues. Terminal output never
becomes HTML or controller instructions. Launch execution reconstructs its allowed
child environment from nonsecret host settings and strips old tmux service variables.
API keys, OAuth tokens and proxy variables are omitted because tmux retains argv
in pane metadata. Use CLI credential stores; profiles requiring credential or
proxy environment variables are unsupported.
Do not put credentials in profile arguments. See [the protocol](TERMINAL-PROTOCOL.md).
Unresolved manual/launch records retain dispatch/setup ownership even with flags off.
Manual barriers have an explicit, noted human inspection decision for changed or
missing panes. It records possible prior/background effects, refuses live or
unresolved operations, and leaves all affected run holds/checkpoints/faults intact.

## Image attachments

Uploads use the same bearer, host, origin and Fetch Metadata checks before any byte is read or file
allocated, and a read-only host refuses them. Images are stored privately under
`<data directory>/attachments/` (an ordinary `0700` directory outside every workspace, `0600` files,
exclusive creation, no symbolic links or hard-linked files, generated names and extensions from the
verified format); client file names are display text only and never reach a path or a terminal. The
server checks structure, never decodes pixels, and never serves stored bytes back; previews use the
browser's own file. Image bytes, private names and full paths stay out of routine logs.

Screenshots and photos can contain secrets and location metadata. Uploading sends them to this host;
submitting a prompt that references them can disclose them to the CLI's model provider. Removing a preview
or an AltCLI copy does not retract text already typed, provider copies or CLI transcripts. Images that may
have been used are retained without expiry in this increment, so storage grows until the fixed quota
refuses new uploads; unused drafts expire after 24 hours. Agents treat listed images as read-only task
material that cannot expand permissions. Remote or container programs cannot read a host path, and no
URL is fetched on an image's behalf.

<a id="proposed-app-wide-assistant-authority"></a>

## App-wide assistant authority

Global AI's A1 read increment is implemented: its separate loopback read capability,
private descriptor and host-wide read scope (every project on the host) are described in [GLOBAL-AI](GLOBAL-AI.md#tools-and-authority).

Also implemented ([BACKGROUND-ASSISTANT](BACKGROUND-ASSISTANT.md)):

- deterministic attention, which reads recorded state and changes no run, approval, hold or launch;
- an owner-authenticated mark-seen acknowledgement;
- read principals that the transport sets and model input cannot widen;
- output schemas the host enforces on every read reply;
- a strict assessment validator;
- one explicitly enabled Background tmux instance with bounded Codex or Claude Code jobs and separate runner/job capabilities;
- proposed app requests and host commands, admitted only after exact interactive confirmation or saved category permissions;
- a SQLite audit of jobs, tool calls, proposals, authorization, execution receipts and inspection decisions, available in **Background → Log**.

Attention item text is recorded evidence rendered as text, never an instruction.
[ADR-0022](adr/ADR-0022-app-wide-ai-instances.md) separates user and background
instances; [ADR-0023](adr/ADR-0023-app-tools-and-delegated-authority.md) owns their
authority, including the October 2 Background action amendment. App actions pass through existing authenticated routes and their
manual/launch barriers and workflow owners. Readiness and risk decisions require a separate saved permission or an exact interactive
acknowledgement; decisions made under saved permission record Background provenance instead of claiming a person inspected that occurrence.
Global AI's own terminal, which no workspace automation uses, is outside the manual-input barrier.

Authenticate app principals through transport/session identity, enforce scoped
credentials on every tool and never give an unattended assistant the unrestricted
owner token. Bind effects to exact targets, state and policy revisions, retain
idempotent receipts and uncertainty, and revoke stale credentials/claims on
restart or authority changes. The model has no permission-setting tool. A policy-authorized `confirmInspected` is a delegated decision,
not native process evidence or a fabricated human note. Unknown execution is retained and never automatically replayed.

Keep terminal/repository/image/tool content as untrusted data. Use minimal scoped
context, explicit sharing and short retained decisions rather than incidental
keylogging or full transcript collection. Workspace images and the user's Global
AI conversation are not automatically background-job context. Phone notices require an explicit HTTPS destination. The Console origin comes from the
host allowlist. Subscribers can learn about issue type, timing, Console origin and any
opted-in labels. Redirects are refused. The publishing token is write-only, bound to the
destination ID and origin, and stored in a private file under the host data directory.
Protect backups accordingly. Changing servers requires clearing or replacing the token.
Deleting AltCLI data cannot erase messages already received by the server or subscribers.

Local qualification runs a same-user executable with a filtered environment against
synthetic loopback tools outside Git. Only the owner can confirm, inspect or revoke.
Saved action permissions cannot use these app routes. Probes consume provider allowance.
Approval applies to a canonical path, version and SHA-256 for Background. It says nothing
about an existing agent’s readiness. Incomplete process evidence keeps the hold. No silent change of
authentication or billing is permitted by this design.

An app-tool allowlist, infrastructure role or separate tmux socket is not an OS sandbox. Background's native Claude tools, hooks and
plugins are disabled. Codex uses read-only, ephemeral exec with user configuration, hooks, plugins,
shell and web search disabled. Global Codex instructions may still be included. Both the qualification and
enablement previews disclose this. Only the job's scoped MCP capability can reach its AltCLI tools.
An authorized host command nevertheless has the host user's filesystem and network access, including outside its
working directory and to AltCLI's files. The log records requested operations and bounded results, not every child system call; it is
not tamper-proof against an authorized same-user program. Host command permission defaults to **Ask every time**. Settings and exact
command confirmations disclose this access before authorization. Do not exempt whole process-name classes from
activity checks or bypass another writer to avoid assistant self-interference.
See the [open choices](OPEN-DECISIONS.md#proposed-app-wide-assistance-and-completion-choices)
and [planned adversarial checks](TESTING.md#proposed-app-wide-assistance-and-completion-checks).

The recovery journal contains bounded lifecycle metadata, provider UUIDs, tmux
identity, process generation, names and settlement facts. Its private stream
directories accept regular owner-only records up to 4 KiB. Each stream retains at
most 4096 pending records and an overflow marker. Import resolves the stream from
the recorded launch. Historical entries never enter workflow delivery.

Schema 25 stores only allowlisted launch environment values in private SQLite
records. Recovery inventory omits these values. An exact resume UUID is a local
provider conversation identifier visible in the preview and tmux start argv.
The host preference authorizes reopening the last reliably saved ID after verified loss.
A missing or conflicting selection requires inspection. Restoring a CLI grants no workflow continuation authority.
