'use client';
import { ChangedPaths } from './ChangedPaths';
import { CommandButton, useReportWorkStarted } from './CommandActivity';
import { useEffect, useId, useRef, useState } from 'react';
import type { CommandRecord } from '../contracts/api';
import type { Group, ReviewPreview, WorkspaceGit } from '../contracts/implementation';
import type { ManagedSession, WorkflowState } from '../contracts/workflow';
import { api, HttpError } from '../client/api';
import { useRemembered } from '../client/memory';
import { IMAGE_ACTIONS, paneRequest, sendAction, type PaneAction } from '../core/pane-actions';
import { imagesBlocker, imagesKey } from '../client/attachments';
import { AttachImageButton, AttachmentTray, IMAGE_LIMIT_NOTE, pasteImages, useImageTray } from './AttachmentTray';
import { HelpTip } from './Hint';
import { isSha, MANUAL_STAGE_HELP, type RunSettings } from './RunSettings';
import { Acknowledgement, overrideKey, type Override } from './Holds';

type Preview = { key: string; data?: ReviewPreview; error?: string };
/** Read-only previews of one review range for one recipient. Every range is read by the server; nothing here is estimated or sent. */
function useReviewRange({ token, group, git, logPath, recipient, reviewTaskBase, commitPending, enabled, recheck, memoryKey, onPreview }: {
  token: string; group: Group; git?: WorkspaceGit; logPath?: string; recipient?: string; reviewTaskBase: string; commitPending: boolean; enabled: boolean;
  recheck: number; memoryKey: string; onPreview: () => void;
}) {
  const [baselineChoice, setBaselineChoice] = useRemembered(`${memoryKey}:choice`, ''); // '' = earliest candidate, a SHA, or 'other'
  const [reviewBase, setReviewBase] = useRemembered(`${memoryKey}:typed`, '');
  const [lastPreview, setLastPreview] = useState<Preview>(); const [explicitPreview, setExplicitPreview] = useState<Preview>();
  // Loading belongs to one request at a time: only the newest preview may show or clear it, whether it finishes or is cancelled.
  const previewRequests = useRef(0); const [previewing, setPreviewing] = useState(0);
  const previewKey = JSON.stringify([group.id, git?.head, logPath ?? null, recipient, reviewTaskBase, recheck, commitPending]);
  const last = lastPreview?.key === previewKey ? lastPreview : undefined;
  // Candidate baselines come from the server's first-parent chain, earliest (everything new to the recipient) to latest (the last commit only).
  const candidates = last?.data?.candidates ?? [];
  const chosen = baselineChoice === 'other' ? 'other' : candidates.some((candidate) => candidate.sha === baselineChoice) ? baselineChoice : candidates[0]?.sha ?? (last?.error ? 'other' : '');
  const chosenIndex = candidates.findIndex((candidate) => candidate.sha === chosen);
  // Any baseline other than the earliest is previewed as its own exact range; the typed one only on request.
  const explicitBase = chosen === 'other' ? reviewBase.trim() : chosenIndex > 0 ? chosen : '';
  const recent = explicitPreview?.key === JSON.stringify([previewKey, explicitBase]) ? explicitPreview : undefined;
  const selectedRange: ReviewPreview | undefined = chosenIndex === 0 ? last?.data : recent?.data;
  async function previewBase(base: string, signal?: AbortSignal) {
    if (!enabled || !git || !isSha(base)) return;
    const key = JSON.stringify([previewKey, base]); const request = ++previewRequests.current; setPreviewing(request); onPreview();
    try { const data = await api<ReviewPreview>(token, 'implementation/preview', { body: { groupId: group.id, head: git.head, ...(logPath ? { logPath } : {}), base, commitPending }, signal }); if (!signal?.aborted) setExplicitPreview({ key, data }); }
    catch (error) { if (!signal?.aborted) setExplicitPreview({ key, error: error instanceof Error ? error.message : 'Could not preview this range.' }); }
    finally { setPreviewing((current) => current === request ? 0 : current); }
  }
  useEffect(() => {
    if (!enabled || !git || chosen === 'other' || chosenIndex <= 0 || recent) return;
    const abort = new AbortController(); void previewBase(chosen, abort.signal); return () => abort.abort();
  }, [enabled, chosen, chosenIndex, previewKey, !!recent]); // previewBase reads the same keys as previewKey
  // This effect only reads committed objects. Sending always requires an explicit button click.
  useEffect(() => {
    if (!enabled || !git || !recipient || !isSha(reviewTaskBase)) return;
    const abort = new AbortController();
    void api<ReviewPreview>(token, 'implementation/preview', { body: { groupId: group.id, head: git.head, ...(logPath ? { logPath } : {}), recipient, taskBase: reviewTaskBase, commitPending }, signal: abort.signal })
      .then((data) => { if (!abort.signal.aborted) setLastPreview({ key: previewKey, data }); })
      .catch((error) => { if (!abort.signal.aborted) setLastPreview({ key: previewKey, error: error instanceof Error ? error.message : 'Could not read the commits to review.' }); });
    return () => abort.abort();
  }, [token, enabled, group.id, git?.head, logPath, recipient, reviewTaskBase, previewKey]);
  // Blocking follows the selected range: a refused derived range explains itself only until a typed baseline previews successfully.
  const hint = selectedRange ? '' : chosen === 'other' ? 'Enter a baseline commit and preview it first.' : last?.error || recent?.error || 'Reading the commits to review…';
  const reset = () => { setBaselineChoice(''); setReviewBase(''); };
  return { last, candidates, chosen, chosenIndex, recent, selectedRange, previewing, previewBase, setBaselineChoice, reviewBase, setReviewBase, hint, reset,
    consent: enabled ? [chosen, recent?.data ?? null, last?.data ?? null] : null };
}
type ReviewRange = ReturnType<typeof useReviewRange>;

/** The Review baseline selector with its exact range line and the typed "Another commit" preview. */
function RangePicker({ range, recipientName, snapshot, disabled, inputDisabled }: { range: ReviewRange; recipientName: string; snapshot: boolean; disabled: boolean; inputDisabled: boolean }) {
  const { last, candidates, chosen, chosenIndex, recent, selectedRange } = range;
  const earliestLabel = last?.data?.since === 'recipient' ? `all since ${recipientName}'s last commit` : 'all since the task baseline';
  const markerOf = (index: number) => [index === 0 ? `earliest: ${earliestLabel}` : '', index === candidates.length - 1 ? snapshot ? 'latest: current changes only' : 'latest: last commit only' : ''].filter(Boolean).join(' · ');
  return <>
    <label className="baseline">Review baseline<select aria-label="Review baseline" value={chosen} disabled={disabled} onChange={(e) => range.setBaselineChoice(e.target.value)}>
      {!last && <option value="">Reading commits…</option>}
      {candidates.map((candidate, index) => <option key={candidate.sha} value={candidate.sha}>{candidate.sha.slice(0, 6)} · {candidate.subject.slice(0, 60)}{markerOf(index) ? ` — ${markerOf(index)}` : ''}</option>)}
      <option value="other">Another commit…</option>
    </select></label>
    {last?.error && !(chosen === 'other' && recent?.data) && <p className="fine" role="alert">{last.error}</p>}
    {chosen !== 'other' && chosenIndex > 0 && recent?.error && <p className="fine" role="alert">{recent.error}</p>}
    {chosen !== 'other' && chosenIndex > 0 && !recent && <p className="fine">Reading the commits after <code>{chosen.slice(0, 6)}</code>…</p>}
    {chosen !== 'other' && selectedRange && <p className="fine">Relay {recipientName}: {selectedRange.commits.length} {selectedRange.commits.length === 1 ? 'commit' : 'commits'}{snapshot ? ' plus current changes' : ''} after <code>{chosen.slice(0, 6)}</code> through {snapshot ? <>the new snapshot (current HEAD <code>{selectedRange.head.slice(0, 6)}</code>)</> : <code>{selectedRange.head.slice(0, 6)}</code>}{markerOf(chosenIndex) ? <> — <strong>{markerOf(chosenIndex)}</strong></> : ''}{chosenIndex === 0 && last?.data?.since === 'task' ? ` (${recipientName} has published nothing on this branch)` : ''}. Newest: {selectedRange.commits[0]?.subject}.</p>}
    {chosen === 'other' && <section className="notice" aria-label="Another baseline">
      <label>Review baseline SHA<input aria-label="Review baseline SHA" value={range.reviewBase} disabled={inputDisabled} onChange={(e) => range.setReviewBase(e.target.value)} placeholder="Full commit ID immediately before the changes to review" /></label>
      <p>The baseline itself is excluded. All commits after it through {snapshot ? 'the new snapshot' : 'the displayed HEAD'} are included; author and date are not used to guess the range.</p>
      <CommandButton type="button" disabled={inputDisabled || range.previewing !== 0 || !isSha(range.reviewBase.trim())} onClick={() => range.previewBase(range.reviewBase.trim())}>{range.previewing ? 'Reading commits…' : 'Preview commits'}</CommandButton>
      {recent?.error && <p role="alert">{recent.error}</p>}
      {recent?.data && <><p>Relay {recipientName}: {recent.data.commits.length} commits{snapshot ? ' plus current changes' : ''} after <code>{recent.data.base.slice(0, 6)}</code> through {snapshot ? <>the new snapshot (current HEAD <code>{recent.data.head.slice(0, 6)}</code>)</> : <code>{recent.data.head.slice(0, 6)}</code>}. Check the range before starting.</p>
        <ul aria-label="Commits to review">{recent.data.commits.map((commit) => <li key={commit.sha}><code>{commit.sha.slice(0, 6)}</code> {commit.subject}</li>)}</ul></>}
    </section>}
  </>;
}

export interface PaneActionsProps {
  token: string; state: WorkflowState; group: Group; agent: ManagedSession; git?: WorkspaceGit; workspaceError: string;
  /** Discovery of the workspace's live agents; a change revokes readiness. */
  agentsKey: string;
  settings: RunSettings;
  /** First reason every action in this card is blocked (shared checkout gates, then this agent's own), or empty. */
  blockedReason: string;
  /** What proceeding overrides (controller runs, delivery holds, manual input), listed in the readiness check and cleared at start. */
  override: Override | null;
  viewEpoch: number;
  busy: boolean;
  /** Runs one request under the console-wide submission guard. */
  submit: (work: () => Promise<void>) => Promise<void>;
  /** The console's single readiness slot: the exact displayed state it was given for, so at most one card is ready. */
  consent: string; setConsent: (update: (current: string) => string) => void;
  /** The checkout's newest run and its status; a run started or finished anywhere revokes readiness. */
  runMark: string;
  recheck: number; draftKey: string;
  refresh: () => Promise<void>; onRecheck: () => Promise<void>; onMessage: (message: string) => void; onUncertain: (id: string, detail: string) => void;
  /** An accepted start: the console shows the recipient's terminal. */
  onSent: () => void;
  text: string; setText: (value: string | ((current: string) => string)) => void;
  /** Opens Control access for reference; nothing there is required before sending. */
  onOpenAccess: () => void;
  onOpenSettings: () => void;
}
/** Worktree actions. Only an explicit request targets the chosen first agent. */
export function PaneActions(p: PaneActionsProps) {
  const { settings: s, agent, group, git } = p;
  const members = group.members; const pair = members.length === 2;
  const label = (id?: string) => p.state.sessions.find((session) => session.id === id)?.label ?? 'agent';
  const fixedRoles = s.selectedPolicy === 'worker_reviewer';
  const canSend = !fixedRoles || agent.id === s.workerId;
  const canReview = pair && (!fixedRoles || agent.id !== s.workerId);
  const peerId = pair ? members.find((id) => id !== agent.id) : undefined;
  const name = agent.label; const peerName = label(peerId);
  const dirty = git?.clean === false; const clean = git?.clean === true;
  const { text, setText } = p;
  const { after, setAfter, stage: staging } = s;
  const committing = canSend && after.action !== 'nothing';
  const commitRelay = committing && after.relay;
  const instances = members.map(id => p.state.instances.find(i => i.agentId === id));
  const hookMismatch = instances.find(i => i?.hookPortMismatch && (i.agentId === agent.id || after.relay))?.hookPortMismatch;
  const squashBlock = !git ? 'Recheck the workspace Git state.'
    : git.integration || !git.branch || s.branchChoice !== 'stay' ? 'Squash requires staying on an existing task branch.'
    : s.trackLog ? 'Turn off the tracked journal in Run settings to squash.'
    : !git.taskBase || git.taskBase !== s.reviewTaskBase ? 'Squash requires the task baseline inferred by the server.'
    : git.head === git.taskBase ? 'There is no task commit after the baseline to squash into.'
    : git.squashLast === undefined ? 'The server did not report squash eligibility. Recheck the workspace. After a server update, restart the backend when idle.'
    : !git.squashLast ? 'Squash requires an unsigned, single-parent commit unique to this task branch. Check other branches, tags and remote-tracking refs.'
    : hookMismatch ? `Squash requires direct completion reports. ${hookMismatch}` : '';
  const candidate = squashBlock ? undefined : git?.squashLast;
  const squashHead = after.action === 'squash' ? after.head : '';
  const squash = canSend && after.action === 'squash';
  const squashAvailable = !!candidate && squashHead === git?.head;
  const stageBlock = !p.state.legacyEnabled ? 'Stage relay is disabled on this host. Enable it in Settings → Host configuration.'
    : !git?.stageRelay?.eligible || !git.branch ? git?.stageRelay?.reason || 'Recheck the branch before starting Stage relay.'
    : s.selectedPolicy !== 'peer' ? 'Stage relay uses peer review. Choose Peer relay in settings.' : '';
  const [note, setNote] = useRemembered(`${p.draftKey}:note`, '');
  const [context, setContext] = useRemembered(`${p.draftKey}:context`, '');
  const [reviewOpen, setReviewOpen] = useRemembered(`${p.draftKey}:reviewOpen`, false);
  // Images for this card's next instruction, remembered with its text; uploading sends nothing.
  const unsupported = (committing ? members : [agent.id]).map(id => p.state.sessions.find(session => session.id === id))
    .filter(session => session?.agentType !== 'claude' && session?.agentType !== 'codex');
  const textOnly = staging ? 'Text only (Stage relay)' : unsupported.length ? 'Text only for these recipients' : '';
  const images = useImageTray(p.token, group.repository, `${p.draftKey}:images`);
  const [imageNotice, setImageNotice] = useState('');
  // An empty instruction with a commit follow-up hands off the current changes as they stand instead of doing new work.
  // Attached images always need an instruction, so they can never turn a draft into a snapshot-only Commit.
  const handoffOnly = !text.trim() && !images.items.length && committing && dirty;
  // A refused start is shown in the card that sent it, cleared by the next attempt or Recheck.
  const [startError, setStartError] = useState('');
  useEffect(() => { setStartError(''); }, [p.recheck]);
  const keyRef = useRef('');
  const revoke = () => p.setConsent((current) => current === keyRef.current ? '' : current);
  const snapshot = useReviewRange({ token: p.token, group, git, logPath: s.logPath, recipient: peerId, reviewTaskBase: s.reviewTaskBase, commitPending: true,
    enabled: !squash && dirty && commitRelay, recheck: p.recheck, memoryKey: `${p.draftKey}:snapshot`, onPreview: revoke });
  const review = useReviewRange({ token: p.token, group, git, logPath: s.logPath, recipient: agent.id, reviewTaskBase: s.reviewTaskBase, commitPending: false,
    enabled: canReview && clean && !staging, recheck: p.recheck, memoryKey: `${p.draftKey}:review`, onPreview: revoke });
  const registrations = Object.fromEntries(members.map((id) => [id, p.state.sessions.find((session) => session.id === id)?.registrationId ?? '']));
  // The attached images' selection, order, hashes and upload states are part of what readiness confirms: any change revokes it.
  const stateKey = JSON.stringify(['pane', agent.id, agent.registrationId, group.id, group.revision, registrations, instances, p.agentsKey, git ?? null, p.workspaceError,
    s.consent, after, text, note, context, reviewOpen, p.state.legacyEnabled, handoffOnly, snapshot.consent, review.consent, p.runMark, p.recheck, imagesKey(images.items)]);
  // A changed set of overridden holds needs a fresh acknowledgement, even when its consequences read the same.
  const key = JSON.stringify([stateKey, overrideKey(p.override)]);
  keyRef.current = key;
  // Everything a click authorizes except the holds it clears (clearing ends runs and settles manual input, so those and the run mark
  // are excluded): target, view, drafts, settings and agent activity. The revision is monotonic, so restoring an earlier value while
  // the holds are cleared still cancels the start.
  const intent = JSON.stringify([agent.id, agent.registrationId, group.id, group.revision, registrations, instances, p.agentsKey, git ?? null, p.workspaceError,
    s.consent, after, reviewOpen, p.state.legacyEnabled, handoffOnly, snapshot.consent, review.consent, p.recheck, p.state.activities, p.token, p.viewEpoch, text, note, context, imagesKey(images.items)]);
  const intentRef = useRef({ key: intent, revision: 0 });
  if (intentRef.current.key !== intent) intentRef.current = { key: intent, revision: intentRef.current.revision + 1 };
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Once the displayed checkout, settings or range change, returning to old values must not revive consent.
  const consented = useRef(key);
  useEffect(() => { if (consented.current !== key) { const previous = consented.current; consented.current = key; p.setConsent((current) => current === previous ? '' : current); } }, [key]);
  const newBranch = !staging && s.branchChoice === 'new';
  const includeChanges = committing && dirty;
  const needsConsent = !!p.override || (squash && squashAvailable) || includeChanges || (newBranch && (committing || (canReview && clean && (fixedRoles || reviewOpen))));
  const readyLabel = staging ? 'Ready to send' : 'Ready for implementation';
  const common = p.blockedReason || (p.busy ? 'Wait for the current request to finish.' : '') || (p.workspaceError || !git ? 'Recheck the workspace Git state before starting.' : '');
  const branchLabel = s.branchChoice === 'new' ? `new branch ${s.branchName.trim() || '…'}` : s.branchChoice === 'stay' ? git?.branch ?? 'this branch' : 'the chosen branch';
  function reasonFor(action: PaneAction): string {
    if (common) return common;
    const stage = action === 'send_stage_relay' || action === 'stage_review';
    const sending = action === 'send' || action === 'send_stage_relay' || action === 'send_commit' || action === 'send_commit_relay';
    if (sending && !text.trim()) return images.items.length ? `Enter an instruction for ${name} to go with the images.` : action === 'send' || action === 'send_stage_relay' ? `Enter an instruction for ${name}.` : `Enter an instruction for ${name}; there are no uncommitted changes to hand off.`;
    if (new TextEncoder().encode(text.trim()).length > 2000 && sending) return 'The request exceeds 2,000 UTF-8 bytes. Edit it before sending.';
    if (stage) {
      if (!pair) return 'Select two agents for Stage relay.';
      if (stageBlock) return stageBlock;
      if (!s.limitValid) return 'Set the maximum automatic turns to a whole number from 1 to 200.';
    }
    if (action !== 'send' && !stage && s.branchReason) return s.branchReason;
    if ((action === 'commit' || action === 'commit_relay') && git!.clean) return 'No uncommitted changes. ';
    if (action === 'relay' && !git!.clean) return 'Commit or separate the current changes first.';
    if (squash && action !== 'relay' && !squashAvailable) return squashBlock || 'The selected commit is no longer eligible. Choose another follow-up or select the latest commit again.';
    if (action === 'commit_relay' && !squash && snapshot.hint) return snapshot.hint;
    if (action === 'relay') { if (review.hint) return review.hint; }
    if (images.items.length) {
      if (!IMAGE_ACTIONS.includes(action)) return action === 'stage_review' ? 'Stage relay sends text only. Remove the images.' : stage ? 'Stage relay sends text only. Remove the images, clear Relay or select Commit.' : 'Images go with an instruction to Send or committed work. Remove them first.';
      const blocker = imagesBlocker(images.items); if (blocker) return blocker;
      if (unsupported.length) return `Images are verified only for Claude Code and Codex recipients. Remove the images to send to ${unsupported.map((session) => session?.label ?? 'this agent').join(', ')}.`;
    }
    if ((p.override || (action !== 'send' && !stage && (newBranch || includeChanges || (squash && action !== 'relay')))) && p.consent !== key)
      return 'Confirm the listed consequences before starting.';
    return '';
  }
  const reportWorkStarted = useReportWorkStarted();
  const sendButton = useRef<HTMLButtonElement>(null);
  async function start(action: PaneAction) {
    const range = action === 'commit_relay' && !squash ? snapshot.selectedRange : action === 'relay' ? review.selectedRange : undefined;
    if (reasonFor(action) || !git) return;
    if (((action === 'commit_relay' && !squash) || action === 'relay') && (!range || range.head !== git.head)) return;
    const requestId = crypto.randomUUID(); const intentRevision = intentRef.current.revision;
    const sentImages = IMAGE_ACTIONS.includes(action) ? images.items : [];
    const submitted = { text, note, context };
    const request = paneRequest({ action, requestId, groupId: group.id, groupRevision: group.revision, registrations, agentId: agent.id, policy: s.selectedPolicy, workerId: s.workerId,
      text: action === 'commit' || action === 'commit_relay' ? '' : action === 'relay' ? context : text, reviewNote: note, branch: s.branch(), automatic: s.automatic, turnLimit: s.limit,
      pauseOnObjection: s.pauseOnObjection, logPath: s.logPath, reviewBase: range?.base, existingChanges: dirty ? git.fingerprint : undefined,
      squashLast: squash && squashAvailable && action !== 'relay' ? { parent: candidate.parent, confirm: true } : undefined, attachments: sentImages.map((item) => item.receipt!.id) });
    p.setConsent(() => ''); setStartError('');
    await p.submit(async () => {
      let dispatched = false;
      try {
        // The acknowledgement authorized clearing every listed hold first. The request was built from the confirmed draft before
        // that; a failed step, or any change to the draft, target or view meanwhile, stops before anything is sent.
        if (p.override) {
          await p.override.clear();
          if (!mounted.current || intentRef.current.revision !== intentRevision) throw Error('The holds were cleared, but the draft, target or displayed state changed. Inspect and confirm readiness again; nothing was sent.');
        }
        dispatched = true;
        const record = await api<CommandRecord>(p.token, request.path, { body: request.body });
        if (record.status === 'rejected') setStartError(`REJECTED: ${record.error ?? 'The server refused this start.'}`);
        else {
          p.onMessage(`${record.status.toUpperCase()}: ${record.error ?? `${action === 'send' ? 'Standalone instruction' : action === 'send_stage_relay' || action === 'stage_review' ? 'Stage relay' : 'Implementation'} started. The server owns this run.`}`);
          // Clear only the inputs this action consumed, and only if they still hold what was sent: a newer draft survives.
          const consumed = (sent: string) => (current: string) => current === sent ? '' : current;
          if (action === 'relay') { setContext(consumed(submitted.context)); review.reset(); }
          else { setText(consumed(submitted.text)); images.clearExact(sentImages.map((item) => item.key)); if (action === 'commit_relay') snapshot.reset(); if (action === 'commit_relay' || action === 'send_commit_relay') setNote(consumed(submitted.note)); }
          if (squash) setAfter({ action: 'commit', relay: after.relay });
          else if ((staging && !git.integration) || (committing && git.integration)) setAfter(null);
          reportWorkStarted(); p.onSent();
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'Start failed.';
        if (dispatched && (!(error instanceof HttpError) || error.status >= 500)) p.onUncertain(requestId, detail);
        else setStartError(detail);
      } finally { await Promise.all([p.refresh(), p.onRecheck()]); }
    });
  }
  const ids = useId();
  function attachImages(files: File[]) { const problems = images.add(files); setImageNotice(problems.join(' ')); }
  const sendChoice: PaneAction = handoffOnly ? commitRelay ? 'commit_relay' : 'commit' : sendAction(after); const sendReason = reasonFor(sendChoice);
  const showSendBlocker = !!text.trim() && !!sendReason;
  const sendLabel = squash ? `${handoffOnly ? 'Squash current changes' : 'Send & squash'} ${name}${commitRelay ? ` → relay ${peerName}` : ''}`
    : handoffOnly ? commitRelay ? `Commit current changes & relay ${peerName}` : `Commit current changes ${name}`
    : staging ? `Send ${name} & stage-relay to ${peerName}` : committing ? `Send & commit ${name}${commitRelay ? ` → relay ${peerName}` : ''}` : `Send ${name}`;
  const stageContinuation = s.automatic ? `Further reviews are automatic, up to ${s.limit} turns.` : 'One review, then stop. Improvements or objections pause the run for takeover.';
  // Pause on objection holds an objection for Next turn even under automatic continuation (WorkflowStore).
  const handoffContinuation = s.automatic ? `Further handoffs are automatic, up to ${s.limit} turns${s.pauseOnObjection ? ', except that a reviewer objection waits for Next turn' : ''}.`
    : 'Further handoffs wait for Next turn.';
  const stageHelp = `${name} carries out this instruction on ${git?.branch} at ${git?.head.slice(0, 7)}, then ${peerName} reviews the uncommitted changes if the worktree changed. In Stage relay, accepted changes are staged; commit the finished fix separately. Only automatic continuation and the turn limit apply from Collaboration settings; Stage relay keeps its existing objection handling. ${s.automatic ? `Later review turns continue automatically, within ${s.limit} automatic turns.` : MANUAL_STAGE_HELP}`;
  const noChange = `If ${name} changes nothing, it reports without ${s.logPath ? 'a project change (the tracked journal line is still committed)' : 'a commit'} and nothing is relayed.`;
  const squashHelp = `${name} folds ${handoffOnly ? 'the current changes as they stand' : 'the new work'} into ${squashHead.slice(0, 8)} on ${branchLabel}. This rewrites local history.${commitRelay ? ` ${peerName} reviews the entire replacement commit.` : ''}`;
  const sendHelp = squash ? squashHelp : handoffOnly ? commitRelay
      ? `${name} snapshots all staged, unstaged and nonignored untracked changes as they stand, then the controller relays the selected baseline through the new commit to ${peerName} after validating publication and completion. No pending requests are implemented. One local handoff commit with Git hooks disabled; project checks still run.`
      : `Commit current changes ${name}: snapshot all staged, unstaged and nonignored untracked changes as they stand. No new implementation or automatic relay. One local handoff commit with Git hooks disabled; project checks still run.`
    : !committing && !staging ? `Send one instruction to ${name}. No automatic commit, branch change, or relay; committing requires an explicit instruction.`
    : staging ? stageHelp
    : `${name} carries out this instruction, then publishes one handoff commit on ${branchLabel}${dirty ? ', including the current uncommitted changes' : ''}${commitRelay ? `; the controller then relays that commit to ${peerName} for review after validating publication and completion. ${peerName} reviews only what ${name} commits for this instruction` : ' and stops'}. ${noChange}`;
  const authorization = squash ? squashHelp : handoffOnly ? `${name} commits the ${git!.changeCount} uncommitted ${git!.changeCount === 1 ? 'path' : 'paths'} as they stand on ${branchLabel}, without new work${commitRelay ? `; ${peerName} then reviews the selected baseline through that snapshot` : ', then stops'}.`
    : !committing && !staging ? `${name} carries out this instruction only. No automatic commit, branch change or relay.`
    : staging ? `${name} works on ${git?.branch} at ${git?.head.slice(0, 7)}. If changes remain, ${peerName} reviews them against your request. Accepted changes are staged for you to commit. ${stageContinuation}`
    : `${name} carries out this instruction and publishes the result on ${branchLabel}${dirty ? `, including the ${git!.changeCount} uncommitted ${git!.changeCount === 1 ? 'path' : 'paths'} already present` : ''}, then ${commitRelay ? `${peerName} reviews only what ${name} commits (after ${git?.head.slice(0, 7)})` : 'stops'}. Changed project content is committed.`;
  const stageReviewHelp = `Stage-relay review by ${name}: ${name} reviews the uncommitted changes in this checkout on ${git?.branch} at ${git?.head.slice(0, 7)}; accepted changes are staged and nothing is committed for you. The text box is optional review context. ${s.automatic ? `Later turns continue automatically, within ${s.limit} automatic turns.` : MANUAL_STAGE_HELP}`;
  const relayHelp = `Relay ${name}: review every commit after the chosen baseline through the displayed HEAD. The earliest baseline is everything new to ${name}; the latest is the last commit only. ${fixedRoles ? 'The reviewer reports without changing project content.' : 'The peer may improve accepted code.'}`;
  const title = (reason: string, help: string) => `${reason ? `${reason} ` : ''}${help}`;
  const inputOff = !!common;
  const accessLink = <button type="button" className="quiet inline-link" aria-controls="control-access" onClick={p.onOpenAccess}>Why? Control access</button>;
  const readiness = <div role="group" aria-label={`Readiness for ${name}`}>
    <p className="fine">Starting confirms checkout writers are settled and allows replacing unsent text in {name}’s terminal prompt.{after.relay && ' Each relay handoff replaces its recipient’s unsent prompt text.'}</p>
    {needsConsent && <Acknowledgement label={readyLabel} checked={p.consent === key} disabled={inputOff} onChange={(checked) => p.setConsent(() => checked ? key : '')} lines={p.override?.lines ?? []}>
      {newBranch && <>I authorize creating and switching to <code>{s.branchName.trim()}</code> for committed work. </>}
      {squash && squashAvailable && <>I confirm <code title={squashHead}>{squashHead.slice(0, 8)}</code> “{candidate.subject}” is unpublished and authorize replacing it on <code>{git?.branch}</code>. </>}
      {includeChanges && <>Include the {git!.changeCount} currently changed paths in the handoff commit. </>}
      {p.override && 'I accept the listed changes to start this request.'}
    </Acknowledgement>}
    {p.override && accessLink}
  </div>;
  return <section className="pane-actions" aria-label={`Actions for ${name}`}>
    {canSend && <>
      <label htmlFor={`${ids}-text`}>Instruction for {name}</label>
      <textarea id={`${ids}-text`} aria-label={`Instruction for ${name}`} rows={3} value={text} placeholder={dirty && committing ? `Instruction for ${name} — leave empty to hand off the ${git!.changeCount} uncommitted ${git!.changeCount === 1 ? 'path' : 'paths'} as they stand` : staging ? `Instruction for ${name}, or optional review context. ⌘/Ctrl+Enter sends.` : `Instruction for ${name}. ⌘/Ctrl+Enter sends.`} onChange={(e) => setText(e.target.value)}
        onPaste={(e) => { pasteImages(e, attachImages, textOnly ? () => setImageNotice('Image skipped. This action accepts text only.') : undefined); }}
        /* The primary button's own checks apply: nothing is sent unless it could be clicked. */
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!sendReason) sendButton.current?.click(); } }} />
      <div className="attach-row">{textOnly ? <small>{textOnly}</small> : <>
        <AttachImageButton label="Attach image" className="quiet" disabled={p.busy} onFiles={attachImages} />
        <HelpTip label="Image limits" help={`Images go with this instruction. ${IMAGE_LIMIT_NOTE}`} /></>}</div>
      <AttachmentTray label={`Images for ${name}`} tray={images} onMessage={setImageNotice} />
      {imageNotice && <p className="fine" role="status">{imageNotice}</p>}
      <div className="follow-up">
        {/* A squash chosen for an older HEAD leaves every radio unchecked until the follow-up is chosen again. */}
        <div className="follow-up" role="radiogroup" aria-label="After send">
          <span>After send</span>
          {([['nothing', 'Nothing'], ['squash', 'Squash to last commit'], ['commit', 'Commit']] as const).map(([choice, text]) =>
            <label key={choice} title={choice === 'squash' && squashBlock || undefined}><input type="radio" name={`${ids}-after`} value={choice} checked={after.action === choice && (choice !== 'squash' || squashAvailable)}
              disabled={p.busy || (choice === 'squash' && !candidate)} onChange={() => {
                if (choice === 'squash') { if (candidate && git) setAfter({ action: 'squash', head: git.head, relay: after.relay }); }
                else setAfter({ action: choice, relay: after.relay && (choice === 'commit' || !stageBlock) });
              }} />{text}</label>)}
        </div>
        {pair && <label><input type="checkbox" checked={after.relay} disabled={p.busy || (!committing && !after.relay && !!stageBlock)}
          onChange={event => setAfter({ ...after, relay: event.target.checked })} />Relay</label>}
        <HelpTip label="When the follow-up runs" help={`Runs when ${name} finishes the instruction.${pair ? ' With Relay checked, Nothing uses Stage relay. Commit and Squash use Commit relay.' : ''} ${squashBlock || 'Squash replaces the last unpublished task commit after your confirmation.'}`} />
      </div>
      {!squash && git?.squashLast && hookMismatch && <p className="fine">{squashBlock}</p>}
      {pair && !committing && !after.relay && stageBlock && <p className="fine">{stageBlock}</p>}
      {(commitRelay || note) && <>
        <label htmlFor={`${ids}-note`}>Relay note for {peerName}{!commitRelay && ' · saved in this draft, excluded from this action'}</label>
        <textarea id={`${ids}-note`} rows={note.includes('\n') ? 3 : 1} value={note} disabled={inputOff} maxLength={1900} placeholder={`Relay note for ${peerName} (optional): what to look at when reviewing`} onChange={(e) => setNote(e.target.value)} />
      </>}
      {handoffOnly && !squash && commitRelay && <><RangePicker range={snapshot} recipientName={peerName} snapshot disabled={inputOff} inputDisabled={inputOff} />
        <p className="fine">{peerName} reviews all changes after the selected baseline through the new snapshot. Choose current HEAD to review only the current changes.</p></>}
    </>}
    {!canSend && <p className="fine">Reviewer: reviews without editing project files. Change roles in settings.</p>}
    {canSend && committing && <p className="run-facts">
      {s.solo ? 'Solo' : fixedRoles ? 'Worker + reviewer' : 'Peer'} · {branchLabel}
      {commitRelay && <> · {s.automatic ? `Automatic · ${s.limitText} turns` : 'Manual'} · {s.pauseOnObjection ? 'Objections pause' : 'Objections return to author'}</>}
      {s.logPath && <> · Journal {s.logPath}</>}
    </p>}
    {git && !git.clean && (committing || staging) && <ChangedPaths git={git} label={committing ? 'Paths included in this commit' : 'Uncommitted paths for Stage relay'} />}
    {canSend && showSendBlocker && <p className="notice" id={`${ids}-blocked`} role="status"><strong>{sendLabel} is disabled.</strong> {sendReason}</p>}
    {canSend && <p className="fine pane-line" id={`${ids}-line`}>{authorization} {!handoffOnly && commitRelay && ` ${peerName} checks the change against your original request.`} {commitRelay && handoffContinuation} {committing && !handoffOnly && after.relay && 'Review starts only after a new change.'}
      {!showSendBlocker && sendReason && <span> {sendReason}</span>}
      {/* A settings gap is fixed in the shared settings, so the reason opens them. */}
      {sendReason && sendReason === s.branchReason && <button type="button" className="quiet inline-link" onClick={p.onOpenSettings}>Run settings</button>}</p>}
    {readiness}
    {canSend && <div className="ready-row">
      <CommandButton ref={sendButton} type="button" className="primary" title={title(sendReason, sendHelp)} aria-describedby={`${showSendBlocker ? `${ids}-blocked ` : ''}${ids}-line`} disabled={!!sendReason} onClick={() => start(sendChoice)}>{sendLabel}</CommandButton>
    </div>}
    {staging && canReview && p.state.legacyEnabled && <p className="fine" id={`${ids}-stage-review`}>{name} reviews uncommitted changes on {git?.branch} at {git?.head.slice(0, 7)}. Accepted changes are staged for you to commit. {reasonFor('stage_review') && <strong>{reasonFor('stage_review')}</strong>}</p>}
    {staging && canReview && p.state.legacyEnabled && <CommandButton type="button" title={title(reasonFor('stage_review'), stageReviewHelp)} aria-describedby={`${ids}-stage-review`} disabled={!!reasonFor('stage_review')} onClick={() => start('stage_review')}>Stage-relay review by {name} ↗</CommandButton>}
    {startError && <p className="notice error" role="alert">{startError}</p>}
    {canReview && clean && !staging && <details className="pane-disclosure" open={fixedRoles || reviewOpen} onToggle={(e) => setReviewOpen(e.currentTarget.open)}>
      <summary>Committed review</summary>
      <p className="fine">{name} reviews every commit after the selected baseline through {git!.head.slice(0, 7)} on {git!.branch ?? 'detached HEAD'}; the range includes all authors. {fixedRoles && 'The reviewer reports without editing. '}Relay handoffs replace the recipient’s unsent prompt text. {handoffContinuation}</p>
      <label htmlFor={`${ids}-context`}>Review context for {name} (optional)</label>
      <textarea id={`${ids}-context`} rows={2} value={context} disabled={inputOff} maxLength={1900} onChange={(e) => setContext(e.target.value)} />
      <RangePicker range={review} recipientName={name} snapshot={false} disabled={inputOff} inputDisabled={inputOff} />
      {reasonFor('relay') && <p className="fine" role="status" id={`${ids}-review-block`}>{reasonFor('relay')}</p>}
      <div className="pane-buttons"><CommandButton type="button" title={title(reasonFor('relay'), relayHelp)} aria-describedby={reasonFor('relay') ? `${ids}-review-block` : undefined} disabled={!!reasonFor('relay')} onClick={() => start('relay')}>Relay {name}</CommandButton></div>
    </details>}
    <details className="pane-disclosure authorizes"><summary>What each action authorizes</summary>
      <p className="fine">Readiness means every selected and unselected agent sharing this checkout is settled: no background writers remain. Each relay handoff replaces unsent text in the next recipient’s terminal prompt. Send authorizes only its instruction; Stage relay adds a peer review of uncommitted changes on this branch, and Stage-relay review asks this agent to review them, with accepted changes staged and the final commit left to you. Commit authorizes one handoff commit on the displayed branch. Squash to last commit authorizes replacing the confirmed unpublished tip once. With Relay checked, Nothing requests Stage relay. Commit and Squash send the resulting commit and your note to the reviewer. With the instruction empty, Commit current changes authorizes one snapshot of all staged, unstaged and nonignored untracked changes as they stand, without completing pending requests; with a relay it also authorizes review from the selected baseline through that snapshot. Relay authorizes review of the displayed range and scoped handoff commits. A completed chain is not final task acceptance.</p>
    </details>
  </section>;
}
