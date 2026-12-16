# Native terminal protocol

Setup writes `ALTCLI_ENABLE_TERMINAL=true` and `ALTCLI_ENABLE_AGENT_LAUNCH=true`
into a new `web/.env.local`; a missing line means off. Change either only at a
settled host restart. Use the project
`npm run dev` / `npm run start` commands in `web/`; they run `server.ts`, a
loopback-only custom Next host. A plain `next start` cannot serve the terminal
upgrade route. The host never creates another ControlPlane or SQLite store:
Next's process singleton exposes a small gateway through `globalThis`.

## Connection and output

1. Mounting a terminal opens observation by posting `protocol: 2`, a target, dimensions and a page-memory
   browser UUID to `/api/v1/terminals`, using the usual bearer and origin checks.
2. The response contains a ten-second, single-use ticket and connection ID.
   Connect to `/api/v1/terminals/socket`, with no query string, and send
   `{"ticket":"…"}` as the first JSON frame within five seconds. Missing/null or
   foreign Origin and foreign Host are rejected. The ticket stays in page memory. The owner token can be saved by explicitly enabling
   **Stay unlocked on this device**. Keep both credentials out of URLs and logs.
3. `reset` establishes a new stream generation. `out` carries generation,
   contiguous sequence, raw byte count and base64 bytes. `active` labels the actual
   attached pane/session and the effective tmux window size (`size`, for example
   `120x40`), which other clients may also influence. `keyboard`, `hb` and
   `closed` report authority/liveness.
4. After the `xterm.write(bytes, callback)` callback, send
   `{"type":"processed","generation":"…","sequence":1,"processedBytes":123}`.
   The cumulative byte count must equal the server's credit record. Receiving a
   WebSocket message alone never acknowledges rendering.
5. Send `{"type":"heartbeat","generation":"…"}` every ten seconds. Thirty
   seconds without renewal closes the owned attachment. Reconnect is observation
   only, with a fresh generation and screen, never an input replay.

Limits: eight connections per host, four per session; 16 KiB raw output frames;
1 MiB outstanding plus queued raw bytes, with one bounded 64 KiB in-flight PTY
chunk. The broker pauses/resumes its attachment at high/low watermarks (256 KiB
low), never SIGSTOPs the worker. Ten seconds without processed credit while output
is outstanding disconnects a slow consumer. Credit/queue entries are also bounded.
Incoming WebSocket controls are limited to 16 KiB, without compression. Input
uses bearer-authenticated HTTP, at most 4 KiB per frame, 32 KiB server queue and
256 KiB per second. Browser paste/queue is bounded at 256 KiB. Input sequences
are contiguous and receipts are limited to the latest 64 in one generation.
Conflicting/expired duplicates or uncertain responses are never replayed.
Browser input queues belong to one connection generation. A late success or
failure from a retired generation cannot stall or revoke the new keyboard. A grant
or release replaces the generation while output acknowledgments and heartbeats for
the old one may still be in flight; the server ignores those for the connection's
last few retired generations (any other generation still closes it), and a keyboard
decision completes in the browser only once the new generation's reset is applied.
Leaving the terminal, changing views or collapsing an expanded terminal drops
unsent queued text. One input event (for example a paste above 4 KiB) spans several
frames. If its first frame was already sent, its remaining frames are still sent,
so a bracketed paste is never truncated. Bytes already admitted may still take effect and remain
covered by the manual hold.
Resize requests are debounced by 120 ms in the browser, with one in flight. The
server independently permits one per connection per 100 ms, with one native
inspection in flight, returning 429 on excess. Dimensions clamp to 20–500 columns
and 5–200 rows. Hidden terminals send no zero-sized resize.

## Observation, keyboard and recovery

An observer attaches with tmux `read-only,ignore-size` only after the session's
windows are verified as manually sized. Automatically sized windows use captured
text: tmux 3.5a otherwise counts ignored clients when no ordinary client supplies a
size. Never alter discovered/global window sizing or lifetime options to make
observation work. A changed sizing policy, server or pane identity closes the
attachment, as does an observer client that tmux moved to another session. The
target pane leaving its original session, or that session ending, closes the
writer too; nothing falls back to another session. Incompatible
`destroy-unattached` settings refuse attach.

A workspace writer uses a read-only display client that still supplies window size. Ordered
input goes to the original pane through a uniquely named temporary tmux buffer; tmux prefixes and command bindings reach
the CLI instead of navigating. A moved display client closes the writer. Use a desktop tmux
client for tmux navigation and prefix-driven copy mode. Bracketed text paste is assembled only
in the attachment's bounded memory, then sent through a uniquely named, immediately deleted
tmux buffer with `paste-buffer -p -r -d` to that same pane. This preserves program-specific paste
markers and newlines. An incomplete paste is discarded when the attachment closes, never replayed.
Image Insert uses the same pane-directed paste operation and refuses copy mode. Mouse reports are sent only when
the original pane’s program requests them, translated to its coordinates; clicks outside it
do not navigate. Escape, Ctrl+C or q can leave copy mode entered from a desktop client.

The keyboard **Input** status reports this worktree's active connections and lists all held scopes. There is
no exclusive keyboard owner. Global AI's own terminal is the exception to everything about the
hold below: it requests input automatically once connected, shows no toggle, and its `acquire`
returns `manualSession: null` without joining any manual-input period. Its display client
is read-only; ordered input frames write only its exact original pane, bypassing synchronized-pane broadcasts too,
so tmux prefixes go to Helper's CLI and cannot navigate the client into another session.
An externally moved display client closes instead of following. Pending writes drain
before close, and uncertain writes are never replayed. Other terminals' holds and
in-flight automation do not block Helper input. Elsewhere, the
**Terminal / Display** toggle is the only input request,
including from captured-only observation. Terminal requests `acquire` with an idempotent request
ID, exact observer generation and `expectedBootId`; Display releases that connection's writer.
There is no first-key input field or pre-grant queue. Focus, copy/selection, history scrolling,
paste in Display and terminal-generated replies never acquire input. The browser enables typing
only after the matching HTTP result, socket writer generation and already-received output are
processed, so input uses the current terminal modes. Native attachments advertise the per-client `sync` capability;
the broker waits for the first synchronized redraw's end before the writer frame (five-second
limit). This changes no tmux sizing or global option. The byte boundary follows
[tmux 3.5a’s synchronized-output implementation](https://github.com/tmux/tmux/blob/3.5a/tty.c#L1569);
xterm 6 supports those sequences. Response/frame order is immaterial; reset alone is insufficient.
View changes, disconnect or uncertainty drop unsent queued input and retain any already created
manual barrier; an event already partly sent still drains as described above. No input is
replayed into a replacement generation. A pending grant does not pull focus back after the user moves elsewhere.

Writers may coexist in this or another browser, even on one pane. Native tmux interleaving and
size negotiation still apply. Each connection has one attachment, replaced on promotion or stop;
no extra persistent service is created. The first writer durably records its verified Git index identity, snapshots every pane whose agent
or directory belongs to that worktree, and holds only owned runs in that scope before input. Other
worktrees continue, including automatic handoffs. An unverified target uses a global period. A writer
joins an existing global period first, otherwise its own worktree's period without overwriting
original checkpoints or aggregate byte evidence; each newly written pane is added to the original snapshot, including when joining an unsettled
period that needs recovery. Admission excludes setup, delivery, launch and Finish operations on overlapping scopes; existing writers have independent input queues.
Legacy owners still need settlement/takeover. Current modern turns can finish while held but
cannot dispatch a successor; branch-scoped Stage relay keeps its fault/takeover rule.

Operations wait on every worktree they write or check for settlement: squash covers both task
and integration checkouts; creation covers its source; launch and Finish cover their selected
worktree. Reconciliation of one period leaves the others and their run holds intact. Schema 21
marks every older period global because its writers could navigate. A settled backend restart is
required to activate this transport; restarting never certifies old input as settled.

The terminal's mode toggle names the current state, **View** or **Typing**, beside the symbol for the
next action. Choose the keyboard to enable manual input (`acquire`) or the eye to return to view only
(`release`) for this connection. Its pressed state
reports whether typing is enabled. A failed or closed connection first opens a fresh observer
connection. A status badge beside it appears only for other states
(disconnected, replaced CLI, held or unresolved manual input). An action's acknowledgement freezes
the local queues it stops and posts `/api/v1/terminals/stop` with period ID, boot ID and the exact connection, generation and
writer revision set. Plain stop accepts subsequent byte revisions, drains admitted work and
retains the barrier. A replacement generation is always refused. Before the action reconciles
the period, extra bytes must match input this page confirmed before freezing. The stop receipt
records the last admitted input sequence for each writer generation. Later or unconfirmed input,
even through the same connection, requires another review. Another browser's writers are
stopped only by an action's acknowledgement that lists them. Disconnect, expiry, Lock and restart
retain the barrier and mark the period for recovery; new writers may still join it, and other
existing writers remain live. Metadata contains identities,
checkpoints, times, input sequences and byte counts, never raw input. Schema 28 retains each writer generation, final admitted sequence and counts
of admissions, confirmed writes, refusals and unknown outcomes. Admission is
durable before a possible write. A crash with a missing receipt leaves an
uncertain frame. Only a fully accounted unused period with no overlapping
live writer or pending send can clear automatically, even on an idle checkout.

**Strict settlement API:** the command-bound `handoffRequestId` / `keyboardSettlement` path
retains its narrower contract: one healthy period, no affected run checkpoints and no remaining
unselected writer. A caller freezes its selected local queues before sending one checked
batch stop; pending input/paste refuses the action. `confirmReady: true` requires
exact aggregate and writer revisions, so bytes admitted after confirmation refuse settlement.
Strict inventory/activity/background-work/checkpoint checks must succeed before ordinary dispatch.
A failed check still stops those writers and retains the barrier and reason. The `handoffRequestId`
binds successful settlement to the exact frozen command; `keyboardSettlement` carries the returned
period ID/revision through admission, branch setup and delivery checks. New activity or keyboard changes in an overlapping scope, or restart, invalidate it. A changed draft, target, activity or view cancels dispatch and
preserves the draft; an uncertain response is never retried. This is distinct from the current
browser's human-inspection sequence below. Settlement alone never continues a run.

**Current browser actions:** the action's acknowledgement lists the exact holds it clears,
including remote writers, recovery records and any controller runs it ends. It stops all listed
writers, records the human input decision, then attempts the chosen action through its normal
checks. A changed view/draft/target or refusal/uncertain response cancels the rest; already
recorded decisions stand. For an eligible saved handoff, **Review handoff…** binds one
confirmation to both the indicated input and the next action. The server
checks writer generations and sequences, stops only those listed, drains and
rechecks before consuming the saved decision. Older explicit checkpoint reviews
still require the original checkpoint. **Take control** ends the run. Viewing
a result performs no scheduling. See [handoff recovery](WORKFLOWS.md#recovering-a-handoff).

Schema 18 migrates each legacy period independently, preserving its original IDs, snapshots,
run references, revisions and byte evidence, with no surviving live grant. Unresolved records
remain barriers until explicitly reconciled. The original singleton fields are archival metadata;
`writers` is current authority and `live` is their aggregate. `recoveryRequired` retains the
automation barrier; new writers may join while preserving that evidence and adopting the current boot.
Protocol-2 opens and host-boot checks make older tabs fail closed. Adopt only at a settled restart;
older servers refuse this schema instead of interpreting concurrent writers as one owner.

Copy-mode and synchronized-input changes revoke Plan and Implementation readiness
on the state poll, even when workspace discovery has not changed. Clearing the mode
requires a fresh readiness confirmation.

Reconciliation never resumes a run. Validated original checkpoints need their
existing explicit review action; previously paused/faulted runs need takeover.
The settled check requires unchanged pane identities, known idle/ready activity
and unchanged directories for agent panes, and no new surviving processes across
all panes. Ordinary shells and editors need process evidence, not agent activity;
their directory changes alone do not fail settlement. The original foreground
command must also remain unchanged, guarding shell `exec` with an unchanged PID.
Older non-agent snapshots lacking that evidence need a human decision. Panes that
disappear or exit during manual input, unknown agent activity, and changed
checkpoints retain the barrier. A pane that had already exited when the keyboard
was granted (such as a remain-on-exit launch pane) has no process tree to read; it
neither blocks the grant nor fails settlement while it stays exited.

In the browser, an action's readiness acknowledgement, or **Take control…** in Control access,
records this human decision for each unresolved period covering the action’s worktree after one confirmation, including when no agents remain or feature flags are
off. Its notes say that earlier input may have run commands or left background work; the fixed
acknowledgement wording is recorded as the decision note, with no checkbox or typed note.
`POST /api/v1/terminals/reconcile` accepts either `confirmReady: true` for the
settled check, or `confirmInspected: true` with a nonblank single-line `note`
(at most 1,000 characters). Both require the current `manualSessionId`,
`expectedRevision` and an idempotent `requestId`. The human decision records
possible prior/background effects and releases only the addressed period; all other periods remain held, including overlapping global periods.
Affected runs retain their keyboard holds, checkpoints and faults. It does not
certify settlement or send anything. Any live keyboard, in-flight operation, or unresolved delivery/setup/launch in an overlapping scope refuses reconciliation. Never clear SQLite rows
by hand.
Terminal selection, Control recipients and keyboard grants are independent. Browser input remains bound to its original pane. Control-pane drafts, including the Plan brief, stay editable while
a keyboard or manual barrier holds dispatch; only their actions are blocked, with
the reason shown. Ctrl+Shift+Escape moves focus to **Control access** even when
Activity is collapsed. The terminal shows this hint while it has
focus, and it never sends input or changes keyboard ownership. Focus moves on the
shortcut's first key release, so xterm also sees that release and does not ignore the
next inserted text (IME, emoji, phone keyboards) when the user returns. Touch keys and
one-shot Ctrl/Alt modifiers send bytes only under a grant; modifiers clear on
blur, view change and revocation. The visual viewport refits for mobile keyboards
and rotation. Alternate-screen wheel-to-arrow translation is suppressed when
mouse reporting is off. OSC clipboard/title changes are consumed; HTTP(S) links
require explicit confirmation. Output is never controller instructions or HTML.

The workspace keyboard toggle shows the current state, **View** or **Typing**.
Terminal focus and the **For this request** checkboxes leave this grant unchanged. A separate compact badge appears for
**Disconnected** (a crossed circle), **Manual CLI/shell** (a warning triangle: the registered CLI process was replaced,
for example it exited to a shell), **Observing · manual input unresolved** or **held** (a warning triangle), or
other exceptional states; ordinary **Typing enabled** and **Observing** badges are omitted while
the toggle is available. Help text (on hover, keyboard focus and tap) says what it means and what to do;
actionable failures stay visible in the status line. The page's connection indicator works the
same way (Connected, Not current, Connecting). It reports connection freshness only. In a Console workspace pane, the status line below the output shows the actual pane, foreground command and effective window size. If focus
moved elsewhere while a keyboard grant was pending, the terminal does not take
focus back. The toggle queues no first input. With native terminals
enabled, Settings also explains the worktree scope and global fallback and the terminal limits.

Hover over, focus or tap the short commit hash for the checkout path, branch, full
hash and working tree status. **Recheck** refreshes the checkout and agent information.
By default, **Activity** is collapsed and **Agents** and **Control** are open.
Activity and Control move one row at a time. When Control sits beside Agents,
its arrows place it directly above or below Agents. Activity moves past both
together. Your browser remembers the order.
The Activity bar keeps the run’s status and next step visible. An **!** marks
an interrupted agent or one needing attention. Run details stay available
even if the agents disappear. **Command history** remembers its open state per worktree.

When the pane shows **activity unknown · Mark ready**, clicking it confirms that you inspected
the terminal, found an empty prompt and verified that there are no background writers.
AltCLI refuses the mark while a current report for that CLI shows a working turn or active
background work, including a report received by another AltCLI listener.
**Connected** and **last seen** labels open the agent’s row, where you can inspect the
report and optionally mark an unowned agent ready. Opening the row changes nothing.
When an agent needs attention,
a single warning triangle in its heading opens the matching run in Attention, or the agent’s
activity details when there is no matching item. Its help also identifies a manual
input hold on the checkout. You can inspect Control access with Activity open or closed.

Each worktree has one Control pane. Each terminal has its own connection.

- **Stacked** is the default. **Focus** shows one terminal and follows the next agent that starts working.
  Select an agent tab to switch terminals, or use Left, Right, Home and End on the tabs.
  Long names are shortened on tabs and shown in full in the terminal heading.
  **Side by side** falls back to Stacked on narrow screens. The browser remembers
  your preferred layout and Control placement.
- Control can collapse above or below the terminals. Side placements stay open
  and move below on narrower screens. On phones the drawer shows the same Control pane.
- Collapsing either Agents or Control clears readiness and preserves the draft,
  recipients and terminal connections. Hidden terminals accept no new input.
  Changing views keeps keyboard input bound to its terminal.
- Use **Swap agents** for two panes. With more panes, drag a grip or focus it
  and use the arrow keys. The browser remembers pane order per worktree.
  Reordering preserves the participants and roles of an active run.
- **Readiness:** each action's one check sits beside it and is offered only while the Console
  shows that action. While a controller run, an uncertain delivery or request, or manual input
  holds the checkout, the check lists each consequence and the action clears those holds in the
  Take control order (plus stopping every live writer) before it starts; the first refusal or
  unknown result stops, and nothing is sent or retried. The check is bound to the holds' exact
  identities (commands, deliveries, record revisions, writer generations); a draft, target, view
  or activity change while they are cleared, or the composer unmounting (Lock, another workspace),
  cancels the action, and only the sent draft is cleared.
  Ready for a new Send, Commit or review also explicitly authorizes replacing unsent
  text in that recipient's terminal prompt. `replaceDraft` is recorded on the initial
  command only. Before Enter, a recognized mixed prompt can be cleared once with
  Backspace/Delete and replaced with the intended command; the complete input must
  then pass the usual exact-command check. Unreadable layouts, unverified replacement
  and transport failures retain uncertainty. Stage relay, Plan and implementation
  successors replace a recipient’s unsent draft on dispatch. The initial Plan, context
  resets and initial API requests without draft consent keep the draft guard.
- **Access** on the Control bar opens **Control access** even when Control is collapsed.
  An **!** beside Control flags a decision. If Access is offscreen, the worktree
  toolbar or an existing warning provides a shortcut. With no agents, the toolbar
  hosts Control access. An uncertain delivery prompts you to inspect the terminal.
  **Review N issues** opens Control access at the leading issue. Active typing
  appears on the **Access** button. Hover over or focus it to read
  the full label, or tap it to inspect the active terminals.
  **Recheck agents** refreshes CLI identity, **Show terminal** opens the blocked pane
  and **Inspect in Projects** opens the recorded worktree operation. Projects, Settings
  and Helper do not show it. Its open state is remembered per worktree, and takeover names the
  exact checkout. **Needs you** describes the holds that require attention. **Take control…**
  confirms ending the checkout’s controller run, clearing an uncertain-request warning,
  releasing an older delivery hold and recording the decision on earlier manual input, in that
  order. Workspace reset sits beside the identity issue. **Other notes** shows routine
  guidance and optional agent readiness actions as soon as Control access opens.
  **Review plan**, **Inspect checkpoint** and **Inspect queued handoff** open
  Activity and focus the current run without sending a command.
  If a paused run has no checkpoint or queued handoff, use **Access** to inspect recovery options.

Terminal tools are icon buttons that keep their full accessible names, with help on hover and
focus, and a **?** legend that also works by tap and shows the same symbols as the buttons: **Reconnect** (observe only),
**Captured text** / **Show terminal**, **Expand terminal** / **Collapse terminal**,
**Screen reader mode**, **Paste text** and **Attach image**. The legend fits the space its pane and
the window leave below it; when longer, it scrolls by wheel, swipe, or the arrow, Page, Home and End
keys while **?** has focus, without moving the page. Escape hides it and keeps focus on **?**.
**Expand terminal** enlarges the existing surface in the page without opening a new connection or changing keyboard ownership.
In a workspace pane the mode toggle, **Clear context…** and Expand share the
agent heading. Paste and Attach image appear while typing. Captured text, Screen reader
mode and the legend appear alongside them when they fit. In a narrow toolbar, **More
terminal tools** (⋯) opens these three controls beside its button. Captured-only workspace
panes retain Clear context and the snapshot timestamp. Helper keeps its own toolbar.
The former visible focus-escape button is gone (September 25 decision); the shortcut and its
on-focus hint remain. A focus outline identifies the active surface. Snapshot timestamps appear only alongside the captured-text fallback.
Multiline paste into a terminal without bracketed-paste support requires a
warning confirmation because newlines can execute immediately; paste above
16 KiB also requires confirmation. **Paste text** reads the clipboard only on
that explicit click in Terminal mode; it does not enable input. Multiline/large paste asks before sending. A delayed result is
discarded if focus, input, view or grant changed. Clipboard denial falls back to
the keyboard/system Paste action. Accepted text uses xterm's single paste path,
without an added Enter. Image files take the separate attachment path below; a paste that carries them types no text.

**Screen reader mode** enables xterm's accessible output tree explicitly. It
defaults off because xterm 6 disables its emoji/`insertText` fallback in that mode;
ordinary key events remain usable. Turn it off when a software keyboard cannot
enter text, or use Captured text for reading. This option does not establish
physical screen-reader or Safari/IME acceptance.

## Image attachments

A screenshot is a file, not keystrokes. In a card in **Terminal** mode, pasting an image (or
choosing **Attach image**, the picker for phones and denied clipboards) uploads it to this host;
nothing is typed, granted, focused or submitted by the upload. Display mode, a hidden card, a disabled
host or a terminal that is not a registered Claude Code or Codex instance uploads nothing and says why.
A paste carrying both an image and text asks which to use; Cancel pastes the text through the usual
checks, and the same paste never does both. HTML and URLs are never read or fetched. The picker is bound
to the connection, generation, view and target at the click; files returned after any of them changed
are discarded. Drag and drop is not supported.

`POST /api/v1/attachments` takes one raw PNG or JPEG body with JSON metadata in the `x-altcli-upload`
header (a client request ID, the canonical workspace root, an optional display name). Authentication
precedes any read or allocation; a read-only host refuses. Limits are fixed AltCLI bounds, not provider
limits: 10 MiB per image, four images and 20 MiB per tray or draft, 40 million pixels, two concurrent
uploads per host, and 512 MiB and 1,000 retained files per host. The server checks structure without
decoding pixels. For PNG: the signature, a valid first IHDR (dimensions, bit depth and color type,
compression, filter, interlace), every chunk's length and CRC, only known critical chunks, no animation
chunks, a palette for indexed color, one contiguous run of image data, and IEND as the last bytes. For
JPEG: the start marker, every segment inside the file, one frame header with nonzero dimensions, a scan
after it and an end-of-image marker; bytes after that first end marker (such as appended MPF images) are
stored but not inspected. The declared type must match. Files are written exclusively (`0600`) under
`<data directory>/attachments/` (`0700`, an ordinary directory outside every workspace) only after
validation, and published by a no-clobber link. A retry of the same request ID with the same bytes
returns the stored receipt; different bytes conflict. Nothing retries automatically.

Each thumbnail states what AltCLI observed: Uploading, Ready to insert, Inserting, **Reference inserted**
or **Insertion uncertain**. **Insert** is one explicit intent in the connection's ordered input lane
(`POST /api/v1/terminals/{id}/input` with `image`), sharing its generation, sequence and receipts; typed
input must finish sending first. The server rechecks the boot, the registered CLI process and its
directory, and the image's bytes, then takes fresh evidence that the writer still shows the original
pane in the original session as its last step before the write (a writer that navigated tmux, even while
the image was being prepared, is refused). Without awaiting anything further it rechecks authority,
records the image's use and the manual-input evidence and writes `ESC[200~'<absolute path>'ESC[201~`,
never Enter. The pane-directed paste operation forwards the
paste markers only to a program that enabled bracketed paste. A refusal before the write returns the
image to Ready; a failed write or lost response is uncertain and never resent. These checks narrow, but
do not remove, tmux's inspection/write race and interleaving with other writers. Removing an inserted
preview only hides it: it does not retract the text or any copy the provider received.

On September 29, 2026 a probe on this host (tmux 3.5a, a private socket, a disposable image) observed the
single-quoted, backslash-escaped and raw path forms, including spaces and Unicode, become `[Image #1]` in
Claude Code 2.1.285 (auto permission mode, `--no-chrome`) and Codex 0.159.0 (`--no-daemon`); after a
manual submit both described the image correctly. That is the verified reference; other CLIs are refused.
A reference in the prompt is not evidence that a model read the image, and remote SSH or container panes
cannot read a host path.

Control reuses the uploads for plain Send, new committed work and a Plan's shared brief (other Control
fields stay text-only and say so). An instruction or brief is required with images. Pending or failed
uploads and recipients other than Claude Code or Codex block the action before any hold is cleared.
Adding, removing or replacing an image, or an upload finishing, clears any pending risk confirmation. Uploads
belong to the page draft, so one that finishes after its composer was hidden by a phase, view or
workspace switch still reaches the draft.
Admission freezes ordered descriptors (path, media type, size, dimensions, SHA-256) and pins them with
the run; every later assignment carries them, and bytes are rechecked before each dispatch, pausing the
run with ownership retained if they changed. Plain Send's prompt names an input manifest
(`<assignments>/<command>.input.json`) that holds the instruction and descriptors, so no image path is
typed where a CLI could turn it into an image token and change the exact prompt that correlation checks.
In the same probe both CLIs read such a manifest and inspected its image outside the checkout without a
permission prompt in those configurations; other permission modes may ask.

Unreferenced uploads are drafts, reclaimed after 24 hours or deleted by **Remove**
(`DELETE /api/v1/attachments/{id}`, refused once any use is recorded). Images that may have been used
never expire in this increment, and a full quota refuses new uploads with the retained size and count:
there is no in-app release yet, and deleting files by hand breaks recorded references. History exports
keep descriptors, not image bytes; back up the attachment directory with the host data. Lock forgets
previews and drafts; server-side references remain.

Drop input, used-reference management/release, the pixel-decoding decision and explicit
app-conversation/job scope are [proposed follow-ups](adr/ADR-0020-native-terminals.md#proposed-image-completion-work),
not capabilities of these endpoints. Active or uncertain references must not be evicted as a
quota workaround; deleting a copy cannot retract provider data.

## Launch

Project entry accepts an existing absolute directory, typed or chosen with **Browse…**, a
read-only, bounded host directory listing (`POST /api/v1/directories`: immediate folders only,
hidden ones on request, symbolic links shown with their destination, `.git` presence only as a
hint). Git classifies the listed directory itself: main or linked checkout, actual branch and
the locally recorded default branch; a linked worktree offers its verified main checkout. Adding
sends the shown checkout, repository and branch, and the host refuses when any changed. It
canonicalizes Git common metadata and remembers empty checkouts. Missing tmux is an empty inventory only
for a verified absent-server response; permission and malformed metadata failures
remain errors. No dummy session is created.

Profiles store a versioned executable and literal argv (32 arguments, 1 KiB each,
4 KiB total). Saving never runs a program. Presets are explicit editor choices.
A two-minute server-held preview binds checkout/index/common directory, branch,
HEAD, profile revision, absolute executable, environment digest and full launch
UUIDs. Confirmation records the batch and every checkout reservation atomically
before the first possible effect. It never switches an existing checkout.

Each item sequentially creates an inert placeholder, configures session lifetime,
session-local mouse reporting and remain-on-exit, stores/verifies its full marker and exact identities, then
issues one direct-argv respawn. `/usr/bin/env` guarantees a multi-argument tmux
invocation; trailing semicolons receive tmux-specific escaping. No implicit shell
or login files. Launch clients strip control/framework/Git override variables.
At execution, all old server/session environment names except fresh TMUX identity
are removed, then a narrow host environment is supplied: PATH, locale, home/user,
CLI configuration directories and SSH agent socket. API keys, OAuth tokens and
all proxy environment variables are omitted. Prepare CLI credential stores;
profiles requiring credential or proxy environment variables are unsupported
by this launch path. Explicit
absolute `ALTCLI_ENV` and loopback `ALTCLI_URL` references are retained, never the
controller bearer token. Launch records retain an environment digest, while tmux
retains the nonsecret launch settings in `pane_start_command`. Never put secrets
in profile arguments or these settings.

A session is named `<profile>-<branch>` (slugged), numbered `-2`, `-3`… when that name is live on
the server or held by an unsettled launch anywhere on the host; confirmation refuses a previewed
name taken since instead of renaming it. The name is never identity.

Successful siblings are retained. Generic startup, immediate exit and uncertain
steps keep reservations until exact inspection or an explicit human decision.
Startup is not readiness. Missing markers, server replacement and name reuse are
never adopted; current absence cannot prove no execution. Human reconciliation
records a note acknowledging possible prior/background effects. It never retries,
removes sessions, deletes worktrees or rewrites history. A new launch needs a new
preview. Mock launches are labelled simulated and appear in mock discovery.
Launch cards in Projects expose status and recovery, without embedded terminals.
Open the checkout in Console to view and control its managed agents; startup
that has not exposed a supported agent yet remains inspectable in host tmux.
Scoped browser access to the exact startup launch is
[proposed, not implemented](adr/ADR-0021-project-entry-and-agent-launch.md#proposed-launch-completion-work);
the existing launch-ID target does not bypass unresolved launch reservations.

Live launched sessions are closed by **Finish branch** on a linked task worktree
([ADR-0013](adr/ADR-0013-confirmed-branch-setup.md#confirmed-closing-of-launched-sessions)):
`POST /api/v1/projects/worktrees/finish/preview`, `…/finish` (confirm), `…/finish/continue` (the
removal or discard step) and `…/finish/reconcile` (inspect, record a decision, or stop before the
Git step). Only sessions proven by server identity, session ID and full launch marker, wholly
inside the worktree, are closed, by session ID; survivors and uncertain results keep the owner.
A closed launch is retired from terminal and discovery targets and keeps its history.

For a recorded launch, `POST /api/v1/launches/{id}/cleanup/preview` captures
the original session's current evidence. `POST …/cleanup` requires that preview's
request ID and digest plus `confirmInspected: true`, acknowledging possible
background effects. A `live` preview additionally requires `confirmStop: true`,
acknowledging interruption. Only the original unshared single pane can be removed;
tmux rechecks its process PID for live closing or dead status for dead cleanup,
and refuses new windows/splits or a changed marker.
Verified absence can retire an already-killed session without touching a reused
name. The decision and launch reservation are durable before execution. Duplicates
return the recorded operation, and `POST …/inspect` verifies uncertain cleanup
without retrying removal. Conflicting owners are refused; a
keyboard targeting another pane keeps its existing barrier and checkpoints.
Cleanup hides retired cards while keeping their records. See the
[ADR-0021 cleanup extension](adr/ADR-0021-project-entry-and-agent-launch.md).

## Deployment acceptance

Use private tmux sockets and fixture repositories first. Check the actual remote
proxy's WebSocket upgrades and buffering, HTTP input latency under output load,
Safari/IME/touch behavior, disconnect/restart and installed CLI lifecycle evidence
before enabling the flags on a deployed host. Repository tests are not evidence
of a real coding agent or physical phone being accepted.

### Recovery observations

A managed hook reads the full launch marker and numeric tmux instance in the same
query as the session name. It reserves a numbered file before interpreting the
callback and flushes its metadata before the ordinary HTTP POST. The optional
`spool` hint contains a stream hash and sequence. The host derives the stream
from its recorded launch independently. A bounded importer records its SQLite
cursor and the resulting observation together, then acknowledges the files.
Missing sequences, unfinished writes, overflow and unreadable files leave a gap.
Older launches write under the default hook-events directory. New launches receive
the installation-specific directory through `ALTCLI_HOOK_EVENTS`.

When recovering a handoff after restart, the controller rechecks each journaled
writer inside the decision transaction. A newer turn imported by another server
or an unprocessed hook on disk holds the handoff for inspection. An imported
callback that leaves the last native observation unchanged preserves the original
receipt. The journal alone cannot establish that a quiet agent is idle.

SessionStart source and SessionEnd reason are observations. Clear, fork and
compaction do not complete workflow commands. A later callback cannot prove that
its session was selected later. Historical IDs are available in Projects. On loss
of tmux, automatic recovery may reopen the last unambiguous saved ID with a qualified CLI. An observed conflict requires inspection. A missed switch may leave an older ID saved.
A manual resume previews the exact UUID and argv. A mismatch or missing handshake
keeps the checkout reserved until a deliberate reconciliation.
