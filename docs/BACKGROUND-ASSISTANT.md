# Agents tab, attention and the Background assistant

## Scope and status

Implemented locally on October 2, 2026, from the endorsed Plan of run `aec693b1` (revision 3) recorded in the
[ADR-0022 amendment](adr/ADR-0022-app-wide-ai-instances.md#october-2-amendment-attention-first-background-assistant):

- a central **Agents** tab with three kinds of agents, each with its own profiles;
- **attention**: deterministic, durable records of runs, Plan checkpoints, launches, CLI upgrades and setup operations that need you, with no model involved;
- shared read contracts for Helper and Background jobs: output schemas, explicit principals and new attention and launch reads;
- a strict assessment validator, one recorded private tmux runner, explicit enablement and bounded Claude Code or Codex investigation jobs;
- owner-confirmed or explicitly delegated app actions and host commands, with a durable **Log** (schema 24).

The runtime is implemented locally. Background is disabled by default; saving profiles and browsing never starts it. The installed
Claude Code 2.1.288 probe, and on October 3, 2026 the 2.1.289 probe, passed using synthetic issue evidence, scoped MCP reads, validated
structured output and verified process-group exit. The same real-tmux pipeline also passed with the installed provider; its restart and cancellation cases use a fixture provider. Neither is physical-device or production-data acceptance.

Background profiles inherit the selected CLI's launcher unless a profile supplies a direct override. After a path or release change, stop and preview the profile again. New releases still require qualification. [CLI installations](SETUP.md#cli-installations)

## The Agents tab

The top bar is **Console · Projects · Agents · Settings**. Agents holds three kinds:

| Kind | Sections |
| --- | --- |
| Workspace agents | **Inventory**: the selected checkout's agents, with status and **Show … in Console**. **Profiles**: the agent launch profiles that were in Settings → Console preferences |
| Helper | **Chat**, **Session**, **Profiles** (formerly Settings), **Evidence** and **Guide**. `/global-ai` opens Agents → Helper → Chat |
| Background assistant | **Attention** (the default), **Activity**, **Log**, **Profiles** and **Settings** |

Settings → Console preferences links to each kind's profiles. Viewing a list or switching kinds changes nothing; names, membership and
launches stay in Projects and instructions stay in Console. Each kind keeps its section in page memory, which Lock clears.

Profiles have a purpose: `agent`, `helper` or `background`. Each list shows only its own purpose, and only an agent profile can launch a
worktree agent. Background profiles accept direct `claude` with `--model` and `--effort`, or direct `codex` with `-m` or `--model`
and `-c` or `--config` for `model_reasoning_effort`. The host supplies all job restrictions and rejects other flags. Saving a Background profile launches,
enables and sends nothing.

## Attention

The host derives attention from its own records: never from terminal output, captures or a model.

| Item | Raised when | Stays quiet |
| --- | --- | --- |
| Run | An owned run is paused with a typed cause: uncertain delivery, an interrupted turn, a completion gate, terminal input to review, a backend restart, or another recorded pause | Your own Pause, and routine waits such as a manual Next turn |
| Plan | An owned Plan waits at its checkpoint for approval, a disagreement decision, branch consent or manual continuation | An agreed Plan whose authorized automatic transition the controller performs |
| Launch | A workspace launch, cleanup or Helper start is uncertain, or recovery of a managed agent needs inspection, awaits provider confirmation or reports a conversation mismatch | Routine launch status without an uncertainty or recovery issue stays on the launch card |
| Setup | Creation, integration, update, rebase, reset, rename, removal or discard is uncertain. Finish needs attention or has an uncertain session or Git step. | Applying, Git applying and ordinary waits for Git confirmation |
| Upgrade | An installation upgrade is uncertain | Normal progress and verified settlement |

**Open in Projects** navigates to the exact operation. A squash holding two checkouts has
one item. Finish and a child removal or discard have independent records. The project keeps
a recovery control after worktree removal. Helper can read all items. Background investigates
only runs, plans and launches, including Helper starts.

Each underlying issue has at most one open item. A material change revises the item in place. When the issue ends, the item resolves with a disposition read from the current record, which never
claims task success or that an agent stopped. A later recurrence opens a new item. An unreadable record keeps its item open and marks it
stale; absence never resolves it.

**How changes are detected.** Run, checkpoint, launch and Helper writes record a semantic fingerprint and a monotonic version in the same
SQLite transaction, so a rolled-back transition leaves nothing behind. After the commit, a coalesced wake-up reconciles. A pass when the
controller starts and a 15-second sweep repair anything a write path missed, reading only recorded state: no tmux, Git, terminal or model.
An unchanged source writes nothing, however often it is read. Typed pause causes (`pauseCause: user | restart`) distinguish your own Pause
and a restart; no reason text is classified.

**Attention** shows the total open count and how many are unseen, even when Background is off.
On small screens the flag shows the open count and its accessible name includes both counts.
It opens **Agents → Background assistant → Attention**. Each item puts the recorded facts
and actions ahead of optional explanations. **Open** goes to the matching Control access,
launch card, project operation, CLI installation or Helper session. Opening leaves the issue unseen.
**Mark seen** keeps it open. Mark seen records the exact revision for every browser and changes no run, approval, hold or
reservation. A newer revision is unseen again. Recently resolved items stay listed with their disposition.

| Interface | Content |
| --- | --- |
| `GET /api/v1/attention?id=<uuid>` | One open item or retained resolution. Use separately from paging. |
| `GET /api/v1/state` | `attention`: open and unseen counts, the newest 20 open items, 10 recent resolutions and whether more exist |
| `GET /api/v1/attention?status=open\|resolved&cursor=` | Every item, newest first, 50 per page |

The feed and every page carry `revision`, a digest of the open set that changes whenever an item opens, resolves, changes or is
marked seen in any browser. **Show all** reads every page and shows that copy only while its pages agree with each other and with
the feed's current revision. It reads them again after any change, so a resolved item, an old revision or a stale Mark seen never
stays on screen.
| `POST /api/v1/attention` | `{ "action": "mark-seen", "itemId", "revision" }` for the item's current revision |

All open items are kept; resolved history keeps the newest 200 within seven days. Attention starts with the controller singleton, on the
first request or hook event after the backend starts, and then runs without any browser. Item text is rendered as text, never HTML.

## Read contracts shared with Helper

Every read tool declares an `outputSchema`, and the host checks each reply against it before it leaves the host; a mismatch is refused
(`TOOL_CONTRACT`) rather than returned. MCP's `structuredContent` and its serialized text carry the same reply. New tools:

| Tool | Result |
| --- | --- |
| `list_attention` | Open attention items for every project (Helper only) |
| `get_attention_item` | One item with its revision, facets and destination |
| `get_launch` | One recorded workspace launch or Helper start: status, phase, message and identity facts |

Reads take an explicit principal set by the transport, never by model input. Helper keeps its owner-approved host-wide reads. A Background
job reads only its admitted item and that item's run or launch: no host-wide listing, and a `get_run` without
plan text, objection text or the publication summary and checks. `get_capabilities` reports contract `global-ai-read-v2` and
`backgroundAssistant: { attention: true, runtime: "available", enabled: <current enablement> }`.

## Assessment validation

Both qualification checks and regular Background jobs tell the selected CLI the assessment limits. The host checks each answer independently of the CLI schema.

- Exact fields, with the item ID and revision echoed exactly
- Plain text without disallowed control or bidirectional-override characters
- Up to 300 characters for the summary, 600 for the likely cause and 200 per step, uncertainty or evidence note
- Up to four next steps and four uncertainties
- One to six citations of host-minted evidence IDs actually served to that attempt
- A destination allowed for the item's kind

One bad citation rejects the whole answer. A valid assessment proves its citations' provenance, not its interpretation, and the assessment itself cannot
approve, resolve, certify readiness or act. Effects use the separate action admission contract below.

## Storage, upgrade and recovery

Store schema 22 added `attention_sources`, `attention_items` and the run field `pauseCause`. Schema 23 adds Background settings, attempts, semantic-version admission records, settle timestamps and rolling-hour accounting. Schema 24 adds action permissions, proposals and an append-only audit, and identifies delegated decisions separately. The host backs up an existing versioned store before migration. Pre-registry
stores must first meet the settlement gate. See [store upgrades](SETUP.md#upgrade-an-existing-store)
for the current schema and rollback procedure.

Upgrading restarts the backend: stop the old one while no delivery is active. The usual recovery then pauses owned runs (with
`pauseCause: restart`) and marks interrupted deliveries and starting launches uncertain. It keeps their owners and replays nothing, and
attention raises an item for each.

## Tests

| Command (from `web/`) | Covers |
| --- | --- |
| `node --experimental-strip-types --test scripts/attention.test.ts` (part of `npm run test:workflow`) | Real SQLite and workflow fixtures: typed pauses, revisions, A → B → A versions, rollback, sweep repair, stale records, paging, Mark seen, launches, Helper starts, the schema-21 upgrade and the assessment validator |
| `npm run test:global-ai` | Shared read contracts plus durable Background scheduling, capability separation, limits, stale answers, native process boundaries and real-tmux restart recovery with a fixture provider |
| `npm run probe:background` | Opt-in installed Claude probe with synthetic evidence; consumes the configured login’s provider allowance |
| `ALTCLI_BACKGROUND_REAL=1 node --experimental-strip-types --test scripts/background.integration.test.ts` | Opt-in complete host → recorded tmux runner → installed Claude → scoped MCP → validated assessment path, using synthetic evidence |
| `npx playwright test e2e/agents.spec.ts` | A real paused run in Attention, Mark seen and navigation-only Open, launch and Helper destinations, paging, and the three kinds and their profiles |

## Enablement, jobs and controls

Create a named Codex or Claude Code profile in **Agents → Background assistant → Profiles**. For Codex or an unlisted
Claude release, [qualify the installation](SETUP.md#cli-installations) first. Then use **Settings → Preview enablement**. The preview
binds the exact profile revision, resolved executable, environment and provider version. Confirm the scoped data disclosure and shared
provider allowance. The first eligible issue starts one recorded private tmux session, separate from Helper, on the configured endpoint.
It stays outside Git and has no browser terminal or workspace-input exemption. **Activity** shows recent jobs; current explanations appear
beneath the corresponding **Attention** item with likely cause, next steps, uncertainty and citations.

Under **Agents → Background assistant → Settings**, choose **Wait before investigating** and **Save wait**.
Choose 20 seconds (the default), 1 minute, 5 minutes, 15 minutes or Custom (1–86,400 whole seconds).
The host counts time already spent waiting on the same issue version. A material change restarts the wait.
Resolving the issue before admission skips the job. An edit applies to pending and new investigations, preserves
active jobs and requires a new enablement preview. Phone notices (ntfy) do not wait for investigation.

Startup reports `settings.startup: { state, code, since } | null`. Existing records without this field read as `null`;
this does not reclassify an uncertain instance. The global manual-input guard is unchanged.

| Evidence at startup | State and recovery |
| --- | --- |
| Manual-input guard refuses before its callback | `deferred`, with no pause or inspection requirement. No provider probe or launch ran. Keep the same reservation and authorization; retry the guard when the hold clears. Identical polls do not rewrite settings or advance their revision. When no eligible issue waits any longer, the deferral clears to the ordinary enabled state; a later issue under the same hold defers again. |
| Configuration, provider validation or preparation fails while phase is still `reserved` | `invalid` and paused, with no native inspection requirement. Correct the error and Resume, or Stop and preview again. Private preparation files may remain. |
| Native phase advanced beyond `reserved` before failure | Uncertain, paused and requiring inspection. Keep the original identity and ownership; never retry automatically. |

Runner polls first select one settled, eligible issue using stored state. Empty or unsettled polls do not inspect tmux or resolve/probe the
provider. For an eligible issue, the host verifies the runner and configuration, then rechecks that exact issue ID, material revision,
source version, enablement and admission limits after awaited validation and descriptor work. It never substitutes a newer candidate.
An unverifiable runner needs inspection; a configuration failure after verified runner inspection pauses as a known `invalid` failure.
Its message says that no job was admitted and the recorded runner is unchanged, because preparation did not run again.
Shutdown or a revoked enablement cannot publish a new claim or restore an older active settings snapshot.

The host, not the browser, admits work. A trusted runner receives one persisted claim and starts a fresh provider invocation. A lost delivery
is never replayed. The runner's private transport capability is separate from the model's issue-scoped MCP capability; neither is the owner
token. Prompts use stdin, tools use private descriptors, and results use bounded structured stdout. The host independently checks the result
and served evidence. An answer applies only to the same item ID, material revision, semantic source version and enablement.

| Limit | Value |
| --- | --- |
| Active work / settle | One job after the configured wait on the same semantic version (default 20 seconds) |
| Admission | 10 starts per rolling hour; at least 30 seconds apart; one automatic attempt per version |
| Deadline / tools | 120 seconds; 12 scoped tool calls |
| Evidence / result / native output | 64 KiB / 8 KiB / 1 MiB |
| Pending work / failure circuit | 100 coalesced oldest eligible issues; pause after 3 consecutive failures |
| History | Latest 200 settled attempts, plus unresolved work and each current referenced assessment; Activity displays the latest 20 and Attention carries up to 200 current explanations |

**Pause** stops admission and lets the current job finish. **Disable** revokes result eligibility and tools and requests bounded cancellation.
Neither clears unknown execution. **Inspect** checks the exact recorded session and any private completion receipt; **Resume** is an explicit
revalidation after inspection or pause. **Retry diagnosis** is explicit and obeys the same rate limits. **Stop Background** confirms the exact
session and refuses extra panes or unresolved attempts. A changed profile requires stopping the old instance and previewing a new one.
Closing or locking a browser leaves enabled work running. Host shutdown/restart revokes capabilities, keeps unfinished work uncertain, and
requires Inspect and Resume. It never creates a replacement session automatically.

Each Codex installation requires local qualification. The adapter runs [Codex exec](https://developers.openai.com/codex/noninteractive/)
with a private schema, ephemeral thread, read-only sandbox and the scoped MCP bridge. It skips user `config.toml`,
disables hooks, plugins, shell, web search and subagents and uses the host's Codex login. Global `AGENTS.md`
instructions may still reach the provider. The runner checks the single turn's events, scoped tool calls and structured
answer. Codex messages marked as commentary or partial answers never count as the assessment.
A final answer, or a message without a phase on older streams, must contain structured JSON.
An unexpected tool or incomplete turn fails the job. Codex may leave the model unreported.
The host independently validates the assessment and requires native process settlement for both providers.

Built-in support covers Claude Code **2.1.288** and **2.1.289**. The owner may also [qualify an exact local executable](SETUP.md#cli-installations). Preview reports the detected and supported versions
when a CLI update is not yet supported; other versions require a native capability probe before enablement.
The Claude adapter disables built-in tools, inherited settings and hooks, skills, automatic memory,
connectors and known built-in plugins. Only the scoped MCP server and structured-output tool are accepted at initialization.
It removes owner and tmux correlation variables from the child environment. Unexpected tools, plugins or hook events fail the invocation.
This is a cooperative same-user CLI boundary, not an OS sandbox. Managed policy can prevent it from operating; it does not bypass that policy.
The adapter follows the official [CLI](https://code.claude.com/docs/en/cli-reference),
[structured-output](https://code.claude.com/docs/en/headless) and [plugin](https://code.claude.com/docs/en/plugins/mods/overview) contracts.
A result becomes usable only after native exit and an empty invocation process group. Timeout, lost receipts or surviving work keep ownership.

`GET /api/v1/background` returns settings, current explanations and recent attempts. Owner-authorized POST controls share that route;
`/background/runner` and `/background/tools` accept their distinct loopback capabilities only.

Notices for pending actions remain deferred. An assessment grants no authority.

## Phone delivery

[Configure one optional destination](SETUP.md#phone-notices). The host records an item and
its notice together. Pending checks, ordinary pauses, seen flags and explanation changes stay
quiet. A decision change can notify again. Returning from a temporary check to the same decision
does not. The sender rechecks the destination and current incident before claiming work.
A closed or superseded issue loses its queued notice. An unreadable source keeps it waiting.
Changing a destination never redirects queued work. A send already in progress may still arrive.

The host counts tests and summaries toward 20 attempts per rolling hour. A later summary
counts only remaining issues. The individual request is limited to 4 KiB, the response to
64 KiB and the deadline to 10 seconds. A 2xx response needs a message ID. Pre-send failures
and 4xx responses are failures. Redirects, server errors, malformed receipts and possible sends
without confirmation stay uncertain. A claim still unsettled after 20 seconds becomes uncertain
on the next sweep. No attempted send is replayed. Settings lists the latest 20 outcomes from a history of 200 within seven days.
A test retains its minimal request receipt for duplicate detection after it leaves that history.
Opening a link shows the current issue or retained resolution and leaves acknowledgement to you.

## Confirmed actions, standing permissions and Log

The owner’s October 2 clarification accepts effects in addition to diagnosis
([ADR-0023 amendment](adr/ADR-0023-app-tools-and-delegated-authority.md#october-2-amendment-confirmed-background-actions)).
Background may request app operations or host commands, including file edits. Both providers use the same action controls and every request uses
`request_action` and is written to SQLite before execution. `get_action_permissions` describes the contract; `get_actions` reads outcomes
for the admitted issue. The installed OpenAPI contract is available through bounded documentation reads.

All three permissions default to **Ask every time** in **Agents → Background assistant → Settings**:

| Permission | What allowing it authorizes |
| --- | --- |
| App actions | Future requests to the existing owner API, including previews, agent launch/input and worktree operations, through the same validators and operation gates |
| Host commands and file changes | Future executable/argument requests as the host user, including explicit shell programs, file changes and network use |
| Readiness and risk decisions | In combination with App actions, explicit delegation of decisions normally acknowledged by a person, including Plan approval and reconciliation; this never supplies native idle/completion evidence |

Saving requires explicit acknowledgement and a current permission revision. It never approves an existing proposal. The model has no
permission-setting tool; the app-action path rejects Background’s own endpoints, private capabilities and lifecycle hooks. An action is
bound to its exact payload, instance, enablement, issue revision, semantic source version, permission revision and a 30-minute expiry.
Changed or revoked inputs cannot authorize it. App-specific preview digests, branch/roster versions and manual-input checks still apply.
Plan keeps its original human-only setting: a separately delegated approval freezes `authority: background` with the action ID and policy
revision. Delegated inspection records are separate from human inspection. Neither type changes unknown process evidence into idle.

**Log** shows requests needing a decision before the history. Inspect the exact command or app body, check the acknowledgement, then
**Approve and run** or **Deny action**. Permitted future requests may run with the browser closed. Background holds one action slot;
other allowed requests wait for its release and are revalidated before admission. There are at most four proposals per investigation
and 100 pending proposals. Duplicate request keys and equivalent payloads return their original record instead of replaying a possible
effect. A settled action after its investigation ended may trigger a fresh investigation, within the existing job rates and budgets.
That follow-up grants no further effects by itself.

Host commands use argument arrays, stdin, a 120-second bound, an 8 KiB captured-output bound and process-group cancellation. They do not
inherit the app token or tmux/hook environment. This is full same-user host access, **not an OS sandbox or a path confinement mechanism**.
A program can access other directories, launch programs or perform network operations. The audit records requested commands and results,
not every filesystem write or system call inside a program; it cannot resist deliberate same-user modification of its own database.
A command exit or app HTTP receipt does not prove that all effects or a workflow task completed.
While manual terminal input holds any worktree, a host command is refused before it starts. Like any refusal before launch, it is recorded
as failed and does not hold the action slot.

App outcomes depend on exact grant evidence, not an HTTP status or exception class alone. Settlement atomically revokes an unused grant,
so a delayed handler cannot consume it afterward. Missing evidence is never treated as unused. All reachable owner handlers, including
the Helper wrapper, are covered by an explicit route inventory and behavioral guard tests.

| App evidence | Action result |
| --- | --- |
| Grant is proven unused and revoked | `failed`: the handler never ran, including a refusal before handler entry or an unknown route. Release only Background's slot. |
| Consumed grant for an audited read, with a valid 2xx receipt | `completed`: the read returned its result. |
| Consumed grant for an audited read, with an error or unavailable result | `failed`: the read had no effects. |
| Other consumed grant with a valid 2xx receipt | `accepted`: request receipt only; task completion remains unverified. Inspect the original operation. |
| Other consumed grant with an error, malformed/oversized receipt, disconnect, timeout or abort; or missing grant evidence | `uncertain`: retain Background's slot until inspection; never replay. |

The audited reads are exactly `GET /api/v1/launch-profiles` and `GET /api/v1/launches`, without query strings. GET alone is not read proof:
Helper's view can revoke a capability and Attention's GET can reconcile stored state. Other routes stay unclassified here.
As an interim rule, `accepted` releases Background's slot just as the old successful receipt did, while the original app operation keeps
its own ownership and gates. This is not end-to-end effect serialization. Durable receipt tracking and retry policy are later increments.
Log and `get_actions` retain these distinct outcomes; an accepted receipt never grants a completion claim.

The database retains action payloads, rationale, principal, authorization source and revision, timestamps, native PID, bounded/redacted
results, refusals and unknown outcomes. It also logs tool requests/results, job starts/finishes, lifecycle controls and permission changes.
History pages contain 50 entries and have stable cursors; audit history is not automatically pruned. Credential literals are refused in
proposals and recognized credentials are redacted in results. No model reasoning trace is requested or recorded.

Disable cancels the active command or app delivery; earlier effects may remain. Restart changes in-flight actions to **uncertain**,
never retries them, and retains their slot. **Record inspection** requires an owner note and refuses a still-running recorded command
process group. Its acknowledgement names what was inspected: a stopped command for a host command, or the app request and its original
operation for an app action. It releases only the Background action slot; original app operations and their holds remain authoritative. Stop Background
refuses unresolved effects as well as unresolved model jobs.

`GET /api/v1/background/actions?before=<entry-id>` reads Log and unresolved requests. Owner POST on the same route saves permissions or
approves, denies and reconciles an exact proposal. App execution uses one-use, exact-request grants alongside the ordinary owner HTTP
authentication; the model never receives that credential. Claims, decisions and audit events share the existing SQLite owner.

Action tests include a real temporary-file write, cancellation and surviving process groups; real owner HTTP, grant replay/forgery,
source/policy revocation, queued work, restart, paging, and delegated Plan authority. Browser tests exercise Log confirmation and concurrent
permission changes on desktop and iPhone Chromium viewports. `npm run probe:background:actions` is an opt-in installed-Claude probe:
Claude Code 2.1.288 / Haiku, and on October 3, 2026 2.1.289 / Haiku, each proposed one synthetic file write; it remained pending until the fixture owner confirmed, then executed once
and produced SQLite audit records. This is synthetic local acceptance, not production-data or physical-device acceptance.
