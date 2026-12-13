# AltCLI roadmap

**December 13, 2026 · Redesign agent collaboration.** Give each selected agent the original
request on its first turn. Start with review handoffs, then bring Control into one pane per
worktree, support Stage after planning and add independent discussion.

| Priority | Next work | Success for the owner |
| --- | --- | --- |
| 1 | [Relay redesign, shared Control and discussion (D58–D60)](#shared-control-and-discussion) | Enter one request, compare independent answers or send work for review against the same request. Choose an eligible relay after planning. |
| 2 | [Peer relay and restart recovery](#peer-relay-and-restart-recovery) | The next authorized peer gets the right turn once. A brief interruption preserves the work already done. |
| 3 | [Background and Attention, W0–W4](#proposed-app-wide-assistance-and-completion-work) | Leave the browser, get a useful notice, make one decision and see the outcome on the issue. |
| Separate migration | [Managed workspaces, I2–I7](#registered-repositories-and-task-workspaces) | Register a repository, create a task, launch its agents and finish it without enrolling unrelated sessions. |

The relay redesign comes first because it defines what recovery can resume. After a restart,
AltCLI needs to know who acts next, which request and change they review, and which decisions
still belong to the owner.

W0–W4 can proceed without changing workspace membership or granting Background new operations.
For current behavior see [Setup](docs/SETUP.md), [Workflows](docs/WORKFLOWS.md) and the
[decision ledger](Architecture_Decision.md).

## Shared Control and discussion

**Accepted December 13, 2026 · Implementation pending.** [D58–D60](Architecture_Decision.md#shared-control-and-discussion)
define four collaboration increments. The current console still has per-agent Implementation
controls and a separate Plan form. Plan currently leads to Commit on a confirmed task branch.

The [shared Control pane](docs/WORKFLOWS.md#shared-control-for-the-next-console)
will offer **Discuss**, **Plan → Implement** and **Implement**. The
[recommended sequence](Architecture_Decision.md#recommended-implementation-order)
uses the existing workspace admission rules and one- or two-agent groups.
Step 7 still governs larger planning groups and concurrent drafts.

### 1. Give reviewers the original request

Commit already carries the task for new work. Extend automatic Stage reviews
to include the same brief as review context. Each agent receives it on its
first assigned turn, alongside the incoming change when reviewing. Keep the
reviewer's instructions and any relay note separate from the brief. [ADR-0014](docs/adr/ADR-0014-commit-relay-and-deprecation.md#shared-intent-on-implementation-turns)

**Verify** that both relays deliver the full request on the review turn, even
when the patch omits a requirement. Unchanged work triggers no review. Check
existing-change reviews, snapshots and objection corrections. Preserve the Stage baseline and
staging rules, exact Commit range and turn budget. Reject unsupported inputs
before dispatch without truncating text or dropping attachments. Stage stays text-only.

### 2. Consolidate Control by worktree

Replace per-agent composers and the separate Plan form with one request for
all checked agents by default. Show who acts first and who reviews. Let the
user pick the first implementer for **Peer relay**, show the assigned worker
for **Worker + reviewer** and hide peer controls for solo. Keep native input
bound to its terminal. [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md#shared-control-for-a-worktree) · [ADR-0020](docs/adr/ADR-0020-native-terminals.md)

**Verify** on desktop and phone that switching terminal focus preserves the
draft and recipients. Changing the request, recipients or action must clear
readiness. Check keyboard holds, prompt replacement, standalone Send, snapshots
and reviews of existing changes.

### 3. Allow Stage after planning

Extend Step 6 so the user confirms the handoff up front or at the checkpoint.
Automatic entry requires advance confirmation. Bind the first actor and handoff
to the frozen plan and brief. Stage requires two eligible peers, an enabled host
setting and the confirmed branch and HEAD. Commit requires a task branch and
supports solo, Peer relay and Worker + reviewer. Keep plan approval, branch
consent and automatic continuation independent. [ADR-0016](docs/adr/ADR-0016-plan-phase-and-approval.md#implementation-policy-and-scope)

**Verify** that both handoffs carry the approved brief and frozen plan under
all four approval and automation combinations.
Test missing consent, changed HEAD, disabled Stage, incompatible inputs and
competing approvals from two clients. Start at most once and never substitute
another handoff.

### 4. Collect independent answers with Discuss

Assign each selected agent the same brief under one worktree reservation.
Track each answer against its own agent, command, source turn and brief.
Withhold peer answers and grant no project or Git writes. Stop after the
answers settle. Let the user select attributed answers, edit the next prompt
and explicitly start a discussion, plan or implementation. [ADR-0015](docs/adr/ADR-0015-collaboration-policies-and-solo.md#discuss-and-reuse-answers) · [ADR-0017](docs/adr/ADR-0017-phase-orchestration-and-evidence.md#independent-discussion-answers)

Record the worktree digest and branch or detached state at Start. Recheck both
before each dispatch and at each settlement. Pause and retain ownership on a
mismatch or unreadable state.

**Verify** that selecting one of two answers sends nothing until Start and
only that answer appears in the new request. Test a branch switch at the same commit.
Before enabling concurrent answers, test overlapping, duplicate and missing
completions, restart and unknown activity without replay. Keep code edits sequential.

### Open questions and validation

The [open decisions](docs/OPEN-DECISIONS.md#open-choices-and-intentionally-deferred-work)
include delivery of long briefs and frozen plans to Stage, answer format and
retention, and provider support for concurrency. Apply the [release checks](#release-gate)
to each increment and record mock, installed-agent and physical-device results separately.

## Peer relay and restart recovery

After an owner answers an agent or the backend restarts, AltCLI should usually continue
without another click. When a decision matters, show what happened and offer one way to
continue the same run. Reserve **Take control** for ending it.

### When a clarification interrupts planning

A two-agent Plan can have both drafts finalized, automatic continuation enabled and the first
planner queued for synthesis. If manual input overlaps completion, the controller can still end
up paused with a faulted keyboard hold and no usable checkpoint. **Take control** stops the run
and releases ownership. The owner loses the queued handoff even though the drafts survive.

Today, `WorkflowStore.recover()` pauses owned runs, `InteractionStore.recover()` invalidates live
checkpoints and `InputAuthority` marks outstanding keyboard periods for inspection. Automatic
agent recovery can reopen a conversation, but it leaves the workflow paused. **Recheck and relay**
covers a narrow Implementation completion case. **Review input and continue** needs a valid checkpoint.

**Proposed change.** Recover the original run and decide the next action from recorded facts.
Start with Plan handoffs between agents, then apply the same rules to committed work and review.
Record the changes to [ADR-0011](docs/adr/ADR-0011-server-owned-relay-runs.md),
[ADR-0017](docs/adr/ADR-0017-phase-orchestration-and-evidence.md) and
[ADR-0020](docs/adr/ADR-0020-native-terminals.md) with the implementation.

Follow the [saved collaboration choices](#shared-control-and-discussion). After Plan,
restore the confirmed Stage or Commit handoff. If the owner has yet to choose, wait.
The staging contract stays intact. Automatic recovery of a Stage turn still requires
equivalent evidence and a separate decision on manual input. Discuss ends with independent
answers. Recovery must never turn those answers into a new request.

### Decide automatically whenever the evidence permits

| What AltCLI can establish | What the owner experiences |
| --- | --- |
| No input was admitted, or the host refused it before writing. All applicable writers have stopped, queues drained and no uncertainty remains. | Clear only that input hold automatically. Recheck any affected run without asking for an inspection note. |
| An answer was delivered through the interaction bound to the current agent and turn. That same turn finished with a valid result and clear activity. | Keep the answer and result. Once all checks pass, follow the saved relay policy without a click. |
| An agent is still working, a Stop hook is exiting, input is draining or a required observation is pending. | Show what is pending and who goes next. Recheck on fresh evidence. Keep unrelated worktrees moving. |
| The next turn is authorized and demonstrably unsent, with the original participants, checkout and results verified. | Dispatch it once, even after a backend restart. A terminal result with no remaining decision closes normally. |
| The owner selected manual continuation, paused the run, reached the turn limit, or owes a Plan, relay, branch or objection decision. | Restore that exact choice or wait. Preserve the original pause reason. Never turn a restart into consent. |
| Free-form typing may have changed the task, or continuing would stop a live keyboard. All other checks can be satisfied. | Offer one targeted confirmation showing the affected writers, consequences and proposed recipient. Preserve the run. |
| Delivery may already have happened, an input write has an unknown outcome, a participant changed, artifacts conflict or a writer cannot be accounted for. | Retain ownership. Explain the specific uncertainty and offer inspection or a safe recheck. Never resend the command or silently replace the participant. |

**Example confirmation**

> **Continue planning with Claude?** Both drafts are saved. Manual input was recorded in this
> checkout. Continuing will stop the listed keyboards, verify the drafts and send Claude the
> synthesis assignment. No implementation will start from this confirmation.
>
> **Continue with Claude** · **Keep paused** · **Inspect details**

Show one confirmation dialog in the active Console and keep the decision in Attention for
someone returning on a phone. Name the worktree, affected keyboards, last verified result and
next action. Offer **Take control** separately and say that it ends the run. Bind confirmation
to the displayed revisions. If new input arrives, stop the handoff and show what changed.
Dismissing the prompt keeps the run paused. One inspection should cover both the keyboard
hold and the queued handoff.

### Delivery sequence

1. **Keep the reason and the next step.** Persist the actual cause of each hold separately from
   pause intent and turn completion. A later result must not overwrite an earlier blocker with a
   generic reconciliation message. Retain the original checkpoint evidence, authorized next
   action, command and input revisions, frozen group and policy, turn budget and result identity.
   Preserve the shared brief and each assignment's role and review target. Never infer the
   recipient from terminal focus.
   Track keyboard acquisition, admitted input, confirmed writes, pre-write refusals and uncertain
   writes separately. Store sequence numbers and counts without recording keystrokes. A byte
   count alone cannot identify a reply or prove that a prompt was submitted.
2. **Handle input without losing the handoff.** Keep concurrent writers and per-index holds,
   with the global fallback for unknown scope. Prefer an answer bound to the agent's current
   question. Check all overlapping writers, their generations and final admitted sequences.
   Wait for active input to drain. Stop another client's live writer only with explicit consent.
   If synthesis is due and the ordinary checkpoint is missing, verify every required draft
   against its captured identity, hash, exact completion and original baseline. Never
   create a fresh checkpoint that erases intervening changes. Where the only open question is
   the owner's intent after typing, the confirmation above authorizes just that next step.
   Missing or conflicting execution evidence still requires inspection.
3. **Recover automatically on startup.** Have the server inspect every durable owner before
   dispatch, including those beyond recent history. Revalidate each worktree independently
   so one blocked run cannot stall the others. Restore waiting decisions, distinguish
   never-claimed turns from possibly sent turns, and observe a surviving worker in place.
   For a delivered turn, wait for its own correlated completion. For a validated result,
   recheck its saved successor. An in-progress dispatch at shutdown requires a delivery
   receipt or inspection. Never recreate the assignment from its prompt or transcript.
   Invalidate old browser writer grants and refresh live evidence.
   Settle unused keyboard periods automatically when the durable record proves no input
   was admitted and no writer or pending send survives. Cover idle checkouts with no active run
   as well as those with a queued handoff. A disconnect, elapsed time or restart alone proves nothing.
   Reopening a saved conversation under [ADR-0021](docs/adr/ADR-0021-project-entry-and-agent-launch.md)
   gives it a new instance. It cannot inherit a frozen execution. Preserve stopped intent and
   keep setup, launch and Background effects under their own recovery rules.
4. **Use one server decision for startup, live events and confirmation.** In `ControlPlane`,
   recheck the exact workspace/index, branch, HEAD, worktree fingerprint, agent registration,
   tmux and CLI generation, prompt echo, command/session/source-turn IDs and provider-specific
   background evidence. Verify Plan roster, epoch, brief, revisions and hashes or the committed
   publication and journal as applicable. Before entering Implementation, recheck the first actor
   and confirmed handoff against the exact plan, brief and checkout. Keep plan approval, relay
   choice and branch consent independent. Never infer a missing choice from the checkout's default.
   A restored display status, a file on disk or a model's judgment cannot advance a run.
   Recheck on relevant events and use bounded read-only checks for transient waits. Surface a
   persistent blocker in Attention without polling the provider continuously. An unchanged
   wait should never produce repeated prompts, notices or model jobs.
5. **Advance once.** In one `WorkflowStore` transaction compare the original owner, command,
   policy, budget, input, checkpoint and activity revisions. Record the decision and its evidence,
   consume the result once and create at most one successor, or reuse an already planned one.
   Recheck at the normal dispatcher claim. Ignore duplicate or stale events. A competing writer
   or changed revision invalidates the attempt. Never replay an uncertain delivery, bypass approval,
   or schedule from a browser effect. Background may explain the decision. Recovery works
   with Background disabled and every browser closed.

### Recovery acceptance

- Reproduce the two-draft case with a clarification during the last turn. Verify **one synthesis,
  zero repeated drafts**, unchanged hashes and one budget charge. A verified reply needs no
  prompt. Ambiguous manual intent needs one confirmation. Changed evidence cancels it.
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
  Count automatic continuations, prompts and takeovers by reason so needless prompts are visible.

## Proposed app-wide assistance and completion work

The current [Helper](docs/GLOBAL-AI.md) provides owner-operated reads. [Background](docs/BACKGROUND-ASSISTANT.md)
can investigate eligible Attention items and propose actions under separate app, host-command and
risk permissions. Keep the owner's standing permissions and exact one-use grants. Deterministic
Attention, recovery and notices must work even when no model is available.

The five increments below carry forward the December 12 choices. Land them in order.
Update [ADR-0022](docs/adr/ADR-0022-app-wide-ai-instances.md),
[ADR-0023](docs/adr/ADR-0023-app-tools-and-delegated-authority.md) and the relevant guides with
each behavior. The numeric limits explicitly marked proposed still need validation.

### W0 · Qualify a Claude Code release locally

The current Background adapter accepts only releases listed in `web/scripts/background-native.mjs`.
An upgrade can leave a working CLI ineligible. Offer **Qualify this release for Background** in
CLI installations and from the version diagnostic. Keep the built-in list and let an owner
qualify an additional exact executable on this host.

- Preview the canonical path, version, SHA-256 and two synthetic probes. Explain that they
  consume the configured login's provider allowance.
  Require owner confirmation. Run `web/scripts/background-native-probe.ts` and
  `web/scripts/background-action-probe.ts` in sequence against that absolute executable in a
  private temporary environment. Preserve manual probe defaults, bounded output and deadlines.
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

- Enqueue in the same transaction as a new open item, a material change to its primary reason
  or title, or a proposal waiting for the owner. Deduplicate by item ID and revision or pending
  action ID. No notice on resolution, repeated observation or explanation changes alone.
- Publish bounded JSON from the host to the confirmed destination. Send a minimal deterministic
  title, a link to `?attention=<itemId>` and applicable expiry. Exclude model text and credentials.
  Include project details only by opt-in. Verify the issue is still current. Never redirect an old
  notice to a newly configured destination. A link focuses the exact item or its resolution
  after sign-in and never marks it seen, approves or resumes work.
- Persist a claim before sending. Record success with the message ID, a known failure for
  pre-send errors or a 4xx rejection, and uncertainty for 5xx, timeout or disconnect after a
  possible send. Treat an interrupted claim as uncertain on restart. **No automatic retries**,
  including known failures. Show recent outcomes in Settings.
  A proposed cap of 20 notices per hour coalesces overflow into one later summary.
- Use a local fake receiver to test one request per key, recurrence, a changed destination,
  non-ASCII text, rate limiting, redaction, rejection, timeout, disconnect, server error and
  restart. Test phone navigation to open and resolved items with AI disabled.

**End-to-end exit.** In a disposable task, follow a real blocker through assessment, pending
proposal, phone notice, one approval and a verified outcome in Attention and Log. Repeat with
saved permission, refusal and uncertainty. Defer the operation catalog (W5), audit export (W6),
assessment replay corpus, additional channels and providers. A later operation catalog can
start with ordinary profile launches, linking the action ID to the original request and preview
digest at reservation so a receipt can be followed through to its outcome.

## Registered repositories and task workspaces

[ADR-0024](docs/adr/ADR-0024-registered-repositories-and-managed-workspaces.md) defines the target.
I0 and I1 established the decision, registry, pre-registry upgrade gate, repository settings,
verified workspace lifetimes and launch links. Today Projects still discovers checkouts and
supports explicit external-agent adoption. I2–I7 form a separate migration, in this order.

### I2 · Use recorded membership everywhere

1. **Protect existing stores.** The original full settlement check covers pre-schema-20 upgrades.
   Add a distinct transition for enforcement on newer stores, including schema 27. Share the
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

The collaboration sequence preserves [D27 and D28](Architecture_Decision.md). Commit relay precedes
Plan, and sequential planning precedes concurrent drafting. [Workflows](docs/WORKFLOWS.md) owns
the current contracts. The [historical roadmap](docs/history/2026-09-16-pre-hardening/ROADMAP.md)
preserves the earlier console milestones.

| Steps | Current position and remaining work |
| --- | --- |
| 1–2 · Local commit relay and fixed roles | Solo, peer and worker/reviewer flows are implemented locally. Retain journal validation, explicit review ranges and the existing Stage relay skill. Commit relay is the task-branch default. Stage relay is optional there and the default on `main` or the recorded default today. |
| 3 · Policy and recovery | Settled policy changes exist. [Peer relay and restart recovery](#peer-relay-and-restart-recovery) follows the [collaboration redesign](#shared-control-and-discussion). Preserve exact participants, deliberate pauses and takeover semantics. |
| 4–6 · Assignments, Plan and approval | One or two members draft sequentially. Solo produces a recommendation. With two planners, withhold drafts until both settle, synthesize once and require endorsement of the same revision. Keep one frozen transition, currently into Commit. [D60](#3-allow-stage-after-planning) adds explicit relay choice alongside independent plan approval and branch consent. Native plan mode, queued guidance and membership changes remain open. |
| 7 · Larger groups and concurrency | Later, validate larger rosters, adapter evidence, permissions, replacement and recovery before enabling three or more planners. Concurrent drafts need independent output ownership and protection of finalized artifacts. Keep implementation limited to one or two members. |
| 8 · Remote work | Later, require exact published commits, divergence handling, host-specific grants and frozen plan transfer. Remote workers and optional PRs remain deferred. |

## Native terminals and agent launch

The local implementation includes concurrent keyboard input scoped to a worktree, pane-directed delivery,
image attachments, profile launches, agent recovery, explicit adoptions, CLI defaults and
confirmed upgrades and relaunch. Keep [terminal behavior](docs/TERMINAL-PROTOCOL.md) and
[installed-host acceptance](docs/TESTING.md#terminal-and-launch-release-checklist) distinct.

| Track | Remaining work |
| --- | --- |
| M0–M3 · Transport, display, input and recovery | Verify Linux and macOS native transport, desktop and phone writers, keyboard and paste isolation, accessibility, disconnect and the recovery cases above. |
| M4, M4A and M4B · Launch and images | Exercise installed CLI login, trust, readiness, exact conversation recovery, image insertion and end-to-end Plan/relay attachments in a disposable checkout. |
| M5–M6 · Remote access and release | Verify private HTTPS/WSS, physical Safari input and IME, suspension, network changes, simultaneous desktop access, host restart and rollback. |
| B0–B2 · Reliability and launch follow-ups | Keep B0 fixes under regression tests. B1 proposes access to the exact reserved startup pane while preserving its holds. B2 retains image drop and reference management, optional environment profiles and broader image scope. Create & launch belongs to I5. |
| A1–A4 · Assistance | A1 Helper reads, A2 bounded investigations, A3 in-app Attention and A4 authorized effects exist locally. W0–W4 extend these. Verify actual provider capabilities and decision quality separately. |

Linked-task directory move under [ADR-0013](docs/adr/ADR-0013-confirmed-branch-setup.md)
remains unimplemented. Native iOS, a third supervisor and generalized multi-agent implementation
remain deferred.

## Release gate

Use [Testing](docs/TESTING.md) for detailed scenarios. The October Git fixture, WebSocket
knowledge-base preparation, tmux byte handling, deferred Background startup, idle polling and
grant-based receipt fixes are present in source. Keep them covered on fresh checkouts. Historical
CI counts cannot establish the status of a new revision.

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
