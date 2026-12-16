# AltCLI roadmap

**December 14, 2026.** The shared request, Discuss, Plan handoff and recovery changes
(D58–D61) are implemented locally. **A quiet agent can block a handoff after restart.**
Surviving workers can still report their own turns. [Installed-provider checks](docs/TESTING.md#quiet-writers-after-restart)
found no way to verify a quiet agent's activity during an outage. Owner attestation
remains an open decision. Optional phone notices use the existing evidence rules.

| Priority | Next work | Success for the owner |
| --- | --- | --- |
| 1 | [Decide whether to allow owner attestation after restart](#quiet-agents-after-restart) | Decide how to handle a quiet agent when its provider cannot prove activity. Until then, keep the saved handoff under inspection. |
| 2 | [W4 · Phone notices](#w4--send-one-ntfy-compatible-notice), then [W3 · Setup items](#w3--surface-uncertain-setup-work) | Leave the browser and receive one notice when a decision is needed. Open the exact issue, including uncertain setup work once W3 lands. |
| 3 | [W0 · Qualify a Claude Code release](#w0--qualify-a-claude-code-release-locally) | Test an unlisted installation locally and use it for Background if it passes. Recheck after an upgrade. |
| 4 | [I2 · Recorded membership and registration](#i2--use-recorded-membership-everywhere) | Register a repository in Projects. Only its recorded workspaces and agents can join a run. |
| Later | [W1–W2](#proposed-app-wide-assistance-and-completion-work) and [I3–I7](#i3-through-i7) | See Background's status and actions on the issue. Create, launch and finish a task without enrolling unrelated sessions. |

W4 uses Attention items for confirmations, inspections and Plan decisions
with Background disabled. W3 adds setup issues. When I2 changes who may join
a run, repeat the recovery checks and preserve access for existing owners.

W0–W4 can proceed independently of workspace membership. See [Workflows](docs/WORKFLOWS.md)
for current behavior, the [decision ledger](Architecture_Decision.md) for accepted designs
and [Testing](docs/TESTING.md#shared-control-and-collaboration) for collaboration checks.

## Peer relay and restart recovery

**Local behavior.** The server rechecks the original run after an answer or restart.
It can dispatch an authorized, unsent turn once when the checkout, participants, results
and writer activity are verified. A delivered turn waits for its own result. Uncertain
deliveries stay owned and are never replayed. A saved Pause, manual wait, Plan approval,
branch decision or Stage/Commit choice survives restart.
See [Recovering a handoff](docs/WORKFLOWS.md#recovering-a-handoff) and the December 13 amendments to
[ADR-0011](docs/adr/ADR-0011-server-owned-relay-runs.md),
[ADR-0017](docs/adr/ADR-0017-phase-orchestration-and-evidence.md),
[ADR-0019](docs/adr/ADR-0019-terminal-input-and-checkpoints.md) and
[ADR-0020](docs/adr/ADR-0020-native-terminals.md).

**December 14 fixes covered by local regression tests**

| Case | Expected result |
| --- | --- |
| An answer races completion of its own command, session and source turn | Refuse a late answer before typing. If the hook arrives during the write, require inspection even when result capture finishes later. A different planner finishing leaves the answer eligible for automatic continuation. |
| A quiet checkout agent has no current activity evidence after restart | Show **Inspect the handoff** with the agent's name. Keep the queued work and owner. A startup report or an idle report for a different turn leaves the handoff under inspection. |
| Another server imports a newer turn, or a hook file is unprocessed, while a saved handoff resumes after restart | Recheck each launched writer's journal inside the decision. Keep the owner, queued work and budget. A callback that leaves the last native observation unchanged does not block. |
| Stage starts with existing changes and the first reviewer objects | Include the original context in the peer's first correction. Preserve the staging contract. If the full instruction and marker exceed 2,000 UTF-8 bytes, pause without sending or spending a turn. |

### Quiet agents after restart

**The gap.** Live observations start empty. Before releasing a saved handoff the server
checks every agent sharing the checkout's index, including unselected agents in
subdirectories. A surviving worker can report its original turn. For a turn completed
before shutdown, an exact retry returns the stored receipt and a new prompt belongs
to a different turn. The installed `RecoveryEvidence` in `web/src/server/launches.ts`
supplies no `activityBoundary` to bridge that gap. A saved synthesis, Stage review,
Plan decision or **Continue** can therefore remain blocked indefinitely.

**Provider checks, December 14.** In [isolated probes](docs/TESTING.md#quiet-writers-after-restart),
both providers completed an extra turn without advancing the app's journal. The
foreground process and conversation stayed the same. Adopted agents had no launch
journal. No tested version qualified for automatic recovery of quiet agents.

The server checks recorded process generations and journal gaps on restart. A quiet
writer needs independent evidence matching the launch stream, conversation, turn
and activity in `coveredActivity`. A saved completion must match the same receipt.
The positive path has simulated coverage only. An earlier idle badge, transcript,
duplicate hook, elapsed time or **Mark ready** cannot authorize dispatch.

**Open policy question.** Allowing an owner to attest that a named agent is idle would
change the evidence requirement. It needs a separate decision and amendments to
ADR-0011 and ADR-0020 before implementation. Keep this outside the provider work.
Address [owner attestation](docs/OPEN-DECISIONS.md) next. Uncertain deliveries must
never be replayed. **Take control** ends the run and discards its queued handoff.

**Exit checks.** Use a disposable checkout, private tmux server and one backend on the
agents' hook port. Close browsers and disable Background. Record the installed versions
and results separately from the simulated terminal tests.

| Restart case | Required outcome |
| --- | --- |
| Both Discuss turns were delivered and one answer was saved before restart | Keep ownership until the surviving agent returns its verified answer. Complete with both answers and no further dispatch, even if the first agent stays quiet. |
| Both original workers report their own turns after restart | Verify the drafts and send one synthesis when authorized. Duplicate reports add no turns. |
| Restart twice after saving a synthesis or Stage review but before claim | Without proof for a quiet agent, keep the same assignment under inspection. With complete proof, send it once without charging again. |
| Restart at a Plan decision | Block approval while proof is missing. Once verified, restore the original choice and wait for the owner. |
| Disabled hooks, a journal gap, a replaced process or only a report from another server | Name the blocker, keep ownership and dispatch nothing. Repeat with an unselected writer sharing the index. |

### Recovery acceptance

- Reproduce the two-draft case with a clarification during the last turn. Verify **one synthesis,
  zero repeated drafts**, unchanged hashes and one additional budget charge. Test both
  orderings of the write receipt and result capture. A verified earlier answer needs no
  prompt. An overlapping write needs one revision-bound confirmation when all other checks
  pass. Race two confirmations and invalidate stale consent on new evidence.
- Restart before claim, during delivery, while a worker runs, after completion, after saving a
  successor and at a human checkpoint. Repeat the restart. Each safe automatic case proceeds
  without manual reconciliation. Every ambiguous send has zero repeat deliveries. Include an
  idle checkout with a stale keyboard grant and a waiting run with no pending delivery.
- Exercise an unused keyboard, refused input, partial paste, multiple writers, disconnect,
  unknown scope, a different worktree, overlapping groups, a moved pane, replaced CLI,
  changed HEAD, new background process, missing lifecycle fields and explicit Pause.
  Confirm no cross-worktree release or silent takeover.
- Race duplicate and out-of-order hooks, concurrent confirmations, a late native turn, history
  truncation and restart. Verify the same run ID, endorsements, policy and remaining budget.
  Check Plan, committed peer relay, fixed roles and the existing Stage relay restrictions.
  Test a restart while the owner is choosing a relay and after the choice is recorded.
  Neither case may substitute another relay or start implementation twice.
- Compare the counts of automatic continuations, prompts and takeovers by reason in SQLite.
  The owner-facing breakdown remains planned.

## Proposed app-wide assistance and completion work

Keep the owner's standing permissions and exact one-use grants for [Background](docs/BACKGROUND-ASSISTANT.md).
Attention, recovery and notices must work even when no model is available.

W4, W3 and W0 are implemented locally in that order. The checks below describe their scope.
Real destination, installed-provider and physical-device acceptance remain open.
W1 and W2 are future work.
Update [ADR-0022](docs/adr/ADR-0022-app-wide-ai-instances.md),
[ADR-0023](docs/adr/ADR-0023-app-tools-and-delegated-authority.md) and the relevant guides with
each behavior. The numeric limits explicitly marked proposed still need validation.

### W0 · Qualify a Claude Code release locally

Local qualification now also covers Codex. Each Codex installation needs both owner-confirmed
probes. The owner can set the investigation wait independently of phone notices.
The built-in list in `web/scripts/background-native.mjs` covers Claude Code 2.1.288 and
2.1.289. Manual probes still require a listed version. A confirmed local probe pins the absolute executable.
Use **Qualify this release for Background** in CLI installations and from the version
diagnostic. Keep the built-in list and let an owner qualify an exact executable on
this host. Qualification applies to Background jobs only, independent of restart evidence.

- Preview the canonical path, version, SHA-256 and two synthetic probes. Explain that they
  consume the configured login's provider allowance.
  Require owner confirmation. Run `web/scripts/background-native-probe.ts` and
  `web/scripts/background-action-probe.ts` in sequence against that absolute executable in a
  private temporary environment. Allow an unlisted version only for the confirmed probes
  until both pass. Keep ordinary job admission and manual probe defaults intact. Bound output
  and enforce deadlines.
  Verify scoped reads, structured evidence and an action that waits for confirmation and runs once.
- Serialize probes against one another and upgrades of that executable. Recheck identity before
  recording both successes. Store probe results, model when known and time in SQLite. Show the
  source of qualification. A failure or timeout records an attempt only. Never retry automatically.
  Keep qualification and revocation owner-only, outside Background and Helper authority.
- Test a listed release, an unknown release, a passing fixture, a changed byte, a moved executable,
  deletion of local approval and a concurrent upgrade. A local record requires matching path,
  bytes and version on future validation. Avoid executable probes on idle polls. Keep a failed
  attempt visible in CLI installations. Record real-provider acceptance separately.

### W1 · Give Background one status item

Derive one `background:status` Attention item from stored settings, attempts, actions and admission
records. Show repeated-failure pause, invalid startup, inspection required, uncertain actions and
an exhausted hourly start allowance. Link to the exact recovery surface.

- Raise the limit alert only when the rolling cap of ten starts per hour is the sole blocker for
  an eligible issue. Clear it when capacity returns or the queue empties. The 30-second spacing,
  deferred startup, deliberate Pause and Disable alone stay quiet.
- Fingerprint typed reasons and relevant IDs. Mark changes in the originating transaction and
  repair on the regular sweep, including time-based resolution. Test advancing the clock, repeated
  sweeps, three failures, Resume and inspection. No duplicate alerts or self-investigation.

### W2 · Review and follow actions on the issue

Show recorded facts first, then the current explanation, proposals, expiry, decisions and results.
Join the newest four actions per open item by item ID, revision and source version in the Background
view. Include settled actions and keep outstanding approvals and inspections reachable through
**Open in Log**, even after the issue resolves. Refresh action state independently so a proposal
cannot invalidate its parent or start another investigation.

Reuse the same action card and exact preview, **Approve and run**, **Deny action** and **Record
inspection** controls in Attention and Log. Link to the task. Revalidate the digest, item, policy,
authority and expiry on the server. Show `accepted` as a request receipt. Show an operation outcome
only from its own authoritative record. Preserve known pre-effect refusals and audited read results.
A consumed grant and an HTTP error alone cannot establish that a write had no effect.

Add an owner-only **Proposal expiry** preference with a 30-minute default. The proposed range is
5 minutes to 24 hours. Keep it separate from enablement and permission revisions. Change only
future proposals, report the value through `get_action_permissions` and show the actual expiry.
Test stale tabs, a source changing and changing back, simultaneous approvals, revoked permission,
pagination, lost replies, restart and one execution across both views.

### W3 · Surface uncertain setup work

Create one item per operation for uncertain worktree creation, integration, update, rename,
removal or discard, and for Finish in `attention`, `uncertain` or `git_uncertain`. Open the
matching Projects recovery control by project and operation ID. An applying operation alone
creates no alert. Test each transition and its restart behavior. Unreadable records stay open
and stale. Opening an item performs no action.

Keep setup, Background status and CLI upgrade items outside automatic investigation. For W1
and W3 update Attention sources, destinations, the Console, Helper's enforced output schemas
and OpenAPI together. Verify Helper can read the new items and Background never claims them.

### W4 · Send one ntfy-compatible notice

Offer one opt-in HTTPS destination with server, topic, optional access token, Console origin
and **Send test notice**. Keep details off by default. Store the token as a host secret. Exclude
it from API responses, logs, outbox records and the knowledge base.

- Enqueue in the same transaction that opens an actionable Attention item or changes its
  primary reason or title. Deduplicate by item ID and revision. At derivation, read
  `run.recovery.state` because pending checks and inspections share the `completion_gate`
  facet. A transition from `pending` to `confirm` or `inspect` warrants one notice. Skip
  transient checks, routine manual waits, the owner's Pause, resolution, repeated observations
  and changes to the explanation alone.
- Include uncertain setup items with W3. With W2, send a separate notice when a proposal
  awaits an owner decision and deduplicate it by pending action ID.
- Publish bounded JSON from the host to the confirmed destination. Send a minimal deterministic
  title, a link to `?attention=<itemId>` and applicable expiry. Exclude model text and credentials.
  Include project details only by opt-in. Verify the issue is still current. Never redirect an old
  notice to a newly configured destination. A link focuses the exact item or its resolution
  after sign-in and never marks it seen, approves or resumes work.
- Persist a claim before sending. Record success with the message ID, a known failure for
  pre-send errors or a 4xx rejection, and uncertainty for 5xx, timeout or disconnect after a
  possible send. Treat an interrupted claim as uncertain on restart. **No automatic retries**,
  including known failures. Show recent outcomes in Settings.
  A rolling cap of 20 attempts per hour coalesces overflow into a later summary.
  Field tuning remains open.
- Use a local fake receiver to test one request per key, recurrence, a changed destination,
  non-ASCII text, rate limiting, redaction, rejection, timeout, disconnect, server error and
  restart. With AI disabled, test pending → resolved (zero notices), pending → inspection
  (one notice across restarts) and phone navigation to open and resolved items.

**After W0–W4.** In a disposable task, follow a real blocker through assessment, pending
proposal, phone notice, one approval and a verified outcome in Attention and Log. Repeat with
saved permission, refusal and uncertainty. Defer the operation catalog (W5), audit export (W6),
assessment replay corpus, additional channels and providers. A later operation catalog can
start with ordinary profile launches, linking the action ID to the original request and preview
digest at reservation so a receipt can be followed through to its outcome.

## Registered repositories and task workspaces

[ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md) defines the target.
Enforce recorded membership before changing the tmux endpoint. Inspect outside writers
before switching sockets. Deliver I2–I7 in order.

### I2 · Use recorded membership everywhere

1. **Protect existing stores.** The original full settlement check covers pre-schema-20 upgrades.
   Add a distinct transition for enforcement on newer stores, including schema 28. Share the
   read-only preflight with `npm --prefix web run upgrade:check`. List unresolved owners,
   deliveries, input, setup, Finish, launch, replacement, CLI upgrade, Helper and Background
   operations before changing anything. Keep refused stores intact for the previous version.
   Back up settled stores privately. Preserve history, stopped intent and unresolved records.
   Never use automatic recovery to clear an upgrade blocker.
2. **Separate membership from condition.** Build normal inventory from confirmed repositories,
   recorded workspaces, logical agents and launch generations. Verify canonical common Git
   directory, workspace creation ID, root, Git directory, index and expected task branch.
   A recreated path is a new lifetime. Show empty, missing, mismatched and pending workspaces.
   Keep retired history readable. Avoid Git inspection of unrelated pane directories.
3. **Resolve external-agent compatibility explicitly.** An adopted CLI can already have a launch
   row and workspace ID. Check its provenance through replacements. The proposed migration
   follows ADR-0024's app-launch rule for task membership. Preserve prior records, conversation
   history, inspection and release without closing foreign sessions. Explain lost eligibility
   and the new launch path in the preview. Reconcile December's ADR-0021 adoption and relaunch
   rules with ADR-0024 before cutover. Keep directory terminals separate from task membership.
4. **Enforce at the service boundary.** Use one current check across groups, Send, Discuss, Plan,
   Implementation, committed review, Stage relay, launches, recovery, edits, terminal access,
   image insertion and lifecycle events. Cover compatibility routes, direct API requests,
   Helper reads and delegated app requests. Revalidate live identity at claim and delivery.
   Retain exact-owner recovery access. Under this target the base is for inspection and new task
   setup. In-place branch creation leaves the normal flow. Two recorded peers can still choose
   Stage relay on a task branch with its existing branch and HEAD checks.
5. **Include registration with enforcement.** Expose `POST /api/v1/projects/settings` in Projects
   for pending and new repositories. Confirm the base, selected local integration branch and
   default profiles with a revision check. Preserve separate Create and Launch until I5. Never
   fall back silently to another branch or promote an ambiguous workspace. This moves the
   registration surface forward from ADR-0024's I6 so that enforcement never strands a pending
   repository. Amend the ADR's increment table when I2 lands.

Test same-origin clones, independent linked indexes, conflicting groups, path reuse, revoked
or replaced agents and simultaneous clients. Prove that a foreign pane cannot join through a
direct request or become a participant after restart. Keep history and inspection available.

### I3 through I7

| Order | Deliverable and exit check |
| --- | --- |
| I3 · Outside writers | Inspect the app, user-default and affected previous tmux endpoints at removal, discard, squash, checkpoint and Finish boundaries. Distinguish absent from unreadable. Test identical pane numbers on separate servers, extra windows and subdirectory occupants. Keep the existing warned confirmation for Update, Rebase, Reset and Rename. |
| I4 · Dedicated endpoint | After I3, persist `<data directory>/tmux.sock` or a validated absolute override. Gate endpoint changes on settlement. Use one resolver for transport, launch, hooks, terminals, cleanup, recovery, Helper and Background. Test private parents, safe startup environment, first launch, quoted attach, rename, old sockets, restart and no fallback. |
| I5 · Create & launch | One confirmed preview binds repository revision, exact ref and commit, path, branch, profiles, arguments, executables and names. Verify creation before launching. Transfer ownership without a gap and record each outcome. Zero agents means Create only. Inject crashes and duplicates at every step. Preserve successful siblings without retry or rollback. |
| I6 · Finish the owner flow | Use the selected integration branch throughout creation, squash, reuse, Finish and removal. Test a base on a topic branch, `release` checked out elsewhere and an unrelated `main`. A moved or missing ref requires a fresh preview. Verify registration through history on desktop and phone. |
| I7 · Deploy | Demonstrate the full lifecycle with installed agents, migration of a settled copy, refusal of a blocked copy, restart and restoration of a compatible private backup and binary. |

## Migration and implementation sequence

Keep the original step numbers for cross-references. [Open decisions](docs/OPEN-DECISIONS.md)
tracks longer direct Stage requests, retention of discussion answers, provider support
for concurrent turns and owner attestation for quiet agents after restart.

| Step | Remaining work |
| --- | --- |
| 3 · Recovery | [Verify activity across restart](#quiet-agents-after-restart) for quiet agents. Keep inspection and ownership wherever a provider cannot supply proof. |
| 4–6 · Planning | Decide how to support native plan mode, queued guidance and membership changes without losing the approved brief or reusing stale endorsements. |
| 7 · Larger planning groups | Validate adapter evidence, permissions, replacement and recovery before enabling three or more planners. Protect independent outputs and finalized drafts. Keep implementation limited to one or two members. |
| 8 · Remote work | Require exact published commits, divergence handling, host-specific grants and frozen plan transfer. Remote workers and optional PRs remain deferred. |

## Native terminals and agent launch

Use the [terminal protocol](docs/TERMINAL-PROTOCOL.md) and
[installed-host checklist](docs/TESTING.md#terminal-and-launch-release-checklist) to verify each track.

| Track | Remaining work |
| --- | --- |
| M0–M3 · Transport, display, input and recovery | Verify Linux and macOS native transport, desktop and phone writers, keyboard and paste isolation, accessibility, disconnect and the recovery cases above. |
| M4, M4A and M4B · Launch and images | Exercise installed CLI login, trust, readiness, exact conversation recovery, image insertion and end-to-end Plan/relay attachments in a disposable checkout. |
| M5–M6 · Remote access and release | Verify private HTTPS/WSS, physical Safari input and IME, suspension, network changes, simultaneous desktop access, host restart and rollback. |
| B1–B2 · Launch follow-ups | B1 proposes access to the exact reserved startup pane while preserving its holds. B2 retains image drop and reference management, optional environment profiles and broader image scope. Create & launch belongs to I5. |
| Assistance | Verify actual provider capabilities and decision quality separately from the [W0–W4 checks](docs/TESTING.md#proposed-app-wide-assistance-and-completion-checks). |

Linked-task directory move under [ADR-0013](docs/adr/ADR-0013-confirmed-branch-setup.md)
remains unimplemented. Native iOS, a third supervisor and generalized multi-agent implementation
remain deferred.

## Release gate

Run the [acceptance scenarios](docs/TESTING.md#acceptance-scenarios) on a fresh checkout.
Installed-agent and physical-device validation remain open.

- Keep `web/src/contracts/`, `shared/openapi.yaml`, mock fixtures and the applicable ADRs and
  guides synchronized as each change lands. Update [open decisions](docs/OPEN-DECISIONS.md)
  when choices are settled. Run the relevant web checks with `npm --prefix web run` and
  `test:workflow`, `test:global-ai` or `typecheck`. Exercise affected desktop and phone views.
- Run `./scripts/check.sh` and `./scripts/check.sh --e2e` for UI changes. On Linux and macOS
  run `npm --prefix web run test:native`, `npm --prefix web run probe:terminal:ws`,
  `npm --prefix web run build` and `node web/scripts/terminal-websocket-probe.mjs --production`
  in order. Check typed bytes, mouse reports, synchronized panes and bracketed paste.
- **R · Host rollout.** Record the exact revision, OS, tmux, CLI, model and hook versions,
  checks run and omissions. Separate mocks, disposable native fixtures, installed-provider
  runs and physical-device results. Verify backups and installer recovery. Restart the development
  backend only when deliveries have settled. Keep limitations visible in the setup and security guides.
