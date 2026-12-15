import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import type { CommandRecord, TurnEvent } from '../contracts/api.ts';
import type { AnswerIdentity, DiscussionRun, BackgroundEvidence, Execution, HistoryExport, HookEvent, HookReceipt, ManagedSession, ProcessRecord, RelayRun, StageBinding, StartInput } from '../contracts/workflow.ts';
import type { BranchState } from '../contracts/implementation.ts';
export type AnswerCapture = { identity: AnswerIdentity; text: string } | { error: string };
/** The checkout's branch (null on detached HEAD) and HEAD, as read at a Stage relay completion. */
type StageObservation = Pick<BranchState, 'branch' | 'head'>;
import { AppError } from '../core/errors.ts';
import { promptText } from '../core/validation.ts';
import type { Store } from './store.ts';
import { join, resolve } from 'node:path';
import type { HandoffArchive, ImplementationAction, ImplementationRun, JournalRecord, PolicyChange, Publication, PublicationResult, StandaloneStart } from '../contracts/implementation.ts';
import type { FrozenPlan, PlanCapture, PlanDecision, PlanningRun } from '../contracts/planning.ts';
import { consumePlan, planAgreed } from './planning-state.ts';
import type { InteractionHold, InteractionInput } from '../contracts/interactions.ts';
import type { AttachmentDescriptor } from '../contracts/attachments.ts';
import { pinAttachments } from './attachments.ts';
import { noteRun, noting, ownedRunIds } from './attention/sources.ts';
import { backgroundAuthorization, decisionActor } from './background/action-context.ts';

const json = JSON.stringify;
export const DEFAULT_TURN_LIMIT = 20;
const now = () => new Date().toISOString();
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => [k, canonical(v)])) : value;
const hash = (value: unknown) => createHash('sha256').update(json(canonical(value))).digest('hex');
function eventIdentity(input: HookEvent) {
  const identity: unknown[] = [input.source, input.identity, input.sessionId, input.sourceTurnId, input.event];
  if (input.completionSequence !== undefined) identity.push(input.completionSequence);
  const { reporterPid: _reporterPid, ...semanticInput } = input;
  return { key: hash(identity), digest: hash(semanticInput) };
}
/** Codex steering reports the original start again at a new journal position. Compare against the
 * original position so existing receipts still match, keeping the stream and every native field exact. */
function sameEvent(input: HookEvent, digest: string, saved: { digest: string; value: string }) {
  if (saved.digest === digest) return true;
  if (input.source !== 'codex' || input.event !== 'turn_started' || !input.spool) return false;
  const original: HookEvent = JSON.parse(saved.value);
  return original.spool?.key === input.spool.key && eventIdentity({ ...input, spool: original.spool }).digest === saved.digest;
}
/** The hooks flatten control characters to spaces before echoing a prompt (protocol.mjs `plain`); compare in that form. */
const flat = (text: string | null | undefined) => (text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
const identityMatches = (a: ManagedSession['identity'], b?: HookEvent['identity']) => !!b &&
  (['paneId', 'panePid', 'serverPid', 'serverStarted', 'socketPath'] as const).every((k) => a[k] === b[k]);
export function stageReviewContext(brief?: string) {
  return brief ? `Check the incoming changes for defects and omitted requirements. Original request (review context only):\n${brief}` : undefined;
}
export function wireText(input: StartInput, session: ManagedSession): string {
  const text = input.kind === 'relay' ? `${session.relayPrompt}:${input.text ? ` ${input.text}` : ''}` : input.text!;
  const wire = `${text} [altcli-command:${input.requestId}]`;
  if (new TextEncoder().encode(wire).length > 2000) throw new AppError('INVALID_TEXT', 'The text plus its 54-byte correlation marker exceeds 2,000 UTF-8 bytes. Shorten the text.');
  return promptText(wire);
}
/** A plain Send with images names only its immutable input manifest, so no image path is typed where a CLI could turn it into a
 * native attachment token and change the exact prompt that lifecycle correlation compares. */
export function manifestWire(requestId: string, path: string): string {
  const wire = `Read the task input at ${JSON.stringify(path)}. Carry out its instruction; first inspect every image file it lists. [altcli-command:${requestId}]`;
  if (new TextEncoder().encode(wire).length > 2000) throw new AppError('INVALID_TEXT', 'The task input path is too long for the 2,000-byte prompt limit.');
  return promptText(wire);
}
/** A durable execution ledger, separate from transport receipts and the bounded history view. */
export class WorkflowStore {
  assertParticipantsAvailable?: (participants: ManagedSession[]) => void;
  readonly store: Store;
  readonly assignmentDirectory: string;
  /** Wakes deterministic attention after a run's semantic state changed. The marker itself is written in the run's own
   * transaction; this signal is only an after-commit optimization and never runs workflow code. */
  attentionSignal: (() => void) | null = null;
  constructor(store: Store, assignmentDirectory = '/tmp/altcli-test-assignments') {
    this.store = store;
    this.assignmentDirectory = assignmentDirectory;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_runs (id TEXT PRIMARY KEY, lock_key TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recovery_decisions (run_id TEXT NOT NULL, command_id TEXT NOT NULL, action TEXT NOT NULL, cause TEXT NOT NULL,
        evidence TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(run_id,command_id,action,evidence));
      CREATE TABLE IF NOT EXISTS workflow_owners (lock_key TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS workflow_turns (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workflow_turns_run ON workflow_turns(run_id);
      CREATE TABLE IF NOT EXISTS workflow_events (id TEXT PRIMARY KEY, command_id TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL, receipt TEXT);
      DROP TABLE IF EXISTS workflow_bindings; -- a CLI session was once pinned per registration; it is now recorded per execution
      CREATE TABLE IF NOT EXISTS handoff_journal (command_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, repository TEXT NOT NULL, agent_id TEXT NOT NULL, sha TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS handoff_journal_agent ON handoff_journal(agent_id, sha);
      CREATE INDEX IF NOT EXISTS handoff_journal_repository ON handoff_journal(repository);
    `);
    this.backfillJournal();
  }
  /** Publications recorded before the journal existed (in the turn ledger only) become journal records once; their commits are archived later, if still present. */
  private backfillJournal(): void {
    const rows = this.store.db.prepare(`SELECT t.value AS turn, r.value AS run FROM workflow_turns t JOIN workflow_runs r ON r.id = t.run_id
      WHERE json_extract(t.value, '$.implementation.published') IS NOT NULL AND t.id NOT IN (SELECT command_id FROM handoff_journal) ORDER BY t.rowid`).all() as { turn: string; run: string }[];
    if (!rows.length) return;
    this.store.db.transaction(() => {
      for (const row of rows) {
        const turn = JSON.parse(row.turn) as Execution; const run = JSON.parse(row.run) as RelayRun;
        this.saveJournal(run, turn, turn.implementation!.published!, null, run.updatedAt);
      }
    }).immediate();
  }
  private saveJournal(run: RelayRun, turn: Execution, publication: Publication, archive: HandoffArchive | null, recordedAt = now()): void {
    const identity = turn.implementation!.identity;
    const record: JournalRecord = { runId: run.id, commandId: turn.commandId, repository: run.repository, branch: run.implementation!.branch, agentId: turn.agentId,
      turn: identity.turn, action: identity.action, parent: identity.parent, sha: publication.sha, projectChanged: publication.projectChanged, entry: publication.entry, archive, recordedAt };
    this.store.db.prepare('INSERT INTO handoff_journal(command_id,run_id,repository,agent_id,sha,value) VALUES (?,?,?,?,?,?) ON CONFLICT(command_id) DO UPDATE SET value=excluded.value')
      .run(record.commandId, record.runId, record.repository, record.agentId, record.sha, json(record));
  }
  publicationRecord(id: string): JournalRecord | undefined {
    const row = this.store.db.prepare('SELECT value FROM handoff_journal WHERE command_id=?').get(id) as {value:string} | undefined;
    return row && JSON.parse(row.value);
  }
  /** The durable handoff journal, oldest first; optionally one worktree root only. */
  journal(repository?: string): JournalRecord[] {
    const rows = repository === undefined ? this.store.db.prepare('SELECT value FROM handoff_journal ORDER BY rowid').all()
      : this.store.db.prepare('SELECT value FROM handoff_journal WHERE repository=? ORDER BY rowid').all(repository);
    return (rows as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  /** Which of `shas` are commits at which `agentId` completed a turn (its handoff commit, or the unchanged tip of a report-only turn). */
  publishedBy(agentId: string, shas: string[]): Set<string> {
    if (!shas.length) return new Set();
    const rows = this.store.db.prepare(`SELECT sha FROM handoff_journal WHERE agent_id=? AND sha IN (${shas.map(() => '?').join(',')})`).all(agentId, ...shas) as { sha: string }[];
    return new Set(rows.map((row) => row.sha));
  }
  /** Journal records on one worktree whose handoff commit has not been archived yet. */
  unarchived(repository: string): JournalRecord[] {
    return this.journal(repository).filter((record) => record.sha !== record.parent && record.archive === null);
  }
  saveArchive(commandId: string, archive: HandoffArchive): void {
    const row = this.store.db.prepare('SELECT value FROM handoff_journal WHERE command_id=?').get(commandId) as { value: string } | undefined;
    if (!row) throw new AppError('NOT_FOUND', 'Journal record not found.', 404);
    this.store.db.prepare('UPDATE handoff_journal SET value=? WHERE command_id=?').run(json({ ...JSON.parse(row.value), archive }), commandId);
  }
  /** Every run and turn (not the bounded console view), plus the journal, for backup outside the repository. */
  exportHistory(repository?: string): HistoryExport {
    const scope = repository === undefined ? { where: '', args: [] as string[] } : { where: "WHERE json_extract(value, '$.repository')=?", args: [repository] };
    const runs = this.store.db.prepare(`SELECT value FROM workflow_runs ${scope.where} ORDER BY rowid`).all(...scope.args) as { value: string }[];
    const turns = this.store.db.prepare(`SELECT value FROM workflow_turns WHERE run_id IN (SELECT id FROM workflow_runs ${scope.where}) ORDER BY rowid`).all(...scope.args) as { value: string }[];
    return { schema: 1, exportedAt: now(), repository: repository ?? null, runs: runs.map((row) => JSON.parse(row.value)), turns: turns.map((row) => JSON.parse(row.value)), journal: this.journal(repository) };
  }
  run(id: string): RelayRun | undefined {
    const row = this.store.db.prepare('SELECT value FROM workflow_runs WHERE id=?').get(id) as {value: string} | undefined;
    return row ? JSON.parse(row.value) as RelayRun : undefined;
  }
  execution(id: string): Execution | undefined {
    const row = this.store.db.prepare('SELECT value FROM workflow_turns WHERE id=?').get(id) as {value: string} | undefined;
    return row ? JSON.parse(row.value) as Execution : undefined;
  }
  runs(): RelayRun[] {
    // Keep every owned run, even if many completed runs were created elsewhere.
    return (this.store.db.prepare(`SELECT value FROM workflow_runs WHERE id IN (SELECT run_id FROM workflow_owners)
      OR id IN (SELECT id FROM workflow_runs ORDER BY rowid DESC LIMIT 30) ORDER BY rowid DESC`).all() as {value:string}[]).map((r) => JSON.parse(r.value));
  }
  /** Run and pair for each listed command id, from the durable ledger, in one query. */
  runsOf(commandIds: string[]): Map<string, { runId: string; pairId: string | null; groupId: string | null; repository: string }> {
    if (!commandIds.length) return new Map();
    const rows = this.store.db.prepare(`SELECT t.id AS id, t.run_id AS runId, json_extract(r.value, '$.repository') AS repository, json_extract(r.value, '$.pairId') AS pairId,
      COALESCE(json_extract(r.value, '$.implementation.group.id'), json_extract(r.value, '$.planning.group.id'), json_extract(r.value, '$.standalone.groupId'), json_extract(r.value, '$.discussion.group.id'), json_extract(r.value, '$.pairId')) AS groupId
      FROM workflow_turns t JOIN workflow_runs r ON r.id = t.run_id WHERE t.id IN (${commandIds.map(() => '?').join(',')})`).all(...commandIds) as {id:string;runId:string;repository:string;pairId:string|null;groupId:string|null}[];
    return new Map(rows.map((row) => [row.id, { runId: row.runId, pairId: row.pairId, groupId: row.groupId, repository: row.repository }]));
  }
  turns(id: string): Execution[] {
    const rows = this.store.db.prepare('SELECT value FROM workflow_turns WHERE run_id=? ORDER BY rowid').all(id) as { value: string }[];
    return rows.map(row => JSON.parse(row.value));
  }
  private assignedIds(run: RelayRun): string[] {
    if (run.discussion?.turns) return run.discussion.turns.map(t => t.commandId);
    const plan = run.planning;
    if (plan?.step === 'drafts' && !plan.next) {
      return plan.required.map(id => plan.drafts[id]!).filter(d => d.status !== 'queued').map(d => d.commandId);
    }
    return [run.currentCommandId];
  }
  assigned(run: RelayRun, id: string): boolean {
    return this.assignedIds(run).includes(id);
  }
  executionsFor(run: RelayRun): Execution[] {
    return this.assignedIds(run).map(id => this.execution(id)!).filter(Boolean);
  }
  activeExecutions(): Execution[] {
    return this.runs().filter((r) => ['running','waiting','paused'].includes(r.status)).flatMap(r => this.executionsFor(r));
  }
  owner(lockKey: string): string | null {
    return (this.store.db.prepare('SELECT run_id FROM workflow_owners WHERE lock_key=?').get(lockKey) as {run_id:string} | undefined)?.run_id ?? null;
  }
  private saveRun(run: RelayRun): void {
    run.updatedAt = now();
    if (run.status !== 'paused') delete run.pauseCause;
    this.store.db.prepare('INSERT INTO workflow_runs(id,lock_key,value) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(run.id, run.lockKey, json(run));
    noting(() => noteRun(this.store.db, run), this.attentionSignal);
  }
  private saveExecution(turn: Execution): void {
    this.store.db.prepare('INSERT INTO workflow_turns(id,run_id,value) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(turn.commandId, turn.runId, json(turn));
  }
  /** `cause` types a pause that no other field shows. Pausing again while paused keeps the earlier cause; a new pause clears it. */
  private stop(run: RelayRun, reason: string, complete = false, cause?: RelayRun['pauseCause']): void {
    delete run.recovery;
    if (run.status === 'paused' && run.pauseCause === 'user' && !cause) { this.saveRun(run); return; }
    if (!complete && run.status === 'paused' && !cause && !run.blockedHandoff && !run.interaction?.disposition && !run.pauseRequested) {
      this.saveRun(run);
      return;
    }
    delete run.blockedHandoff;
    if (run.interaction?.active) {
      if (complete && !run.interaction.fault) { this.holdDisposition(run, 'complete'); return; }
      run.interaction.fault = true;
      complete = false;
    }
    if (cause) run.pauseCause = cause; else if (run.status !== 'paused') delete run.pauseCause;
    run.status = complete ? 'completed' : 'paused'; run.reason = reason; this.saveRun(run);
    if (complete) this.store.db.prepare('DELETE FROM workflow_owners WHERE run_id=?').run(run.id);
  }
  private holdDisposition(run: RelayRun, disposition: NonNullable<InteractionHold['disposition']>): void {
    run.interaction!.disposition = disposition;
    run.interaction!.priorReason = run.reason;
    run.status = 'paused'; run.reason = 'Original turn validated. Review the terminal input before continuing.';
    this.saveRun(run);
  }
  /** Called in the interaction reservation transaction, before any terminal side effect. */
  beginKeyboard(id: string, periodId?: string): void {
    const run = this.run(id)!;
    if (!run.implementation && !run.planning && !run.standalone && !run.stage && !run.discussion) throw new AppError('LEGACY_OWNED', `Settle or take over the pre-upgrade staging run on ${run.repository} before native input.`, 409);
    const pending = run.discussion || run.planning?.step === 'drafts' ? this.executionsFor(run).some(t => !['delivered', 'finished'].includes(t.status))
      : this.execution(run.currentCommandId)?.status !== 'delivered';
    if (run.status === 'running' && pending) throw new AppError('DELIVERY_PENDING', 'Wait for the current delivery before taking keyboard.', 409);
    const prior = run.interaction?.active ? run.interaction : undefined;
    const fault = !!run.stage || !!run.discussion || run.pauseRequested || prior?.fault === true ||
      (run.status === 'paused' && !prior?.disposition && !run.blockedHandoff);
    run.interaction = { ...prior, revision: (run.interaction?.revision ?? 0) + 1, active: true, fault, origin: 'keyboard',
      keyboardIds: [...(prior?.keyboardIds ?? []), ...(periodId ? [periodId] : [])],
      ...(run.status === 'waiting' ? { disposition: 'waiting' as const, priorReason: run.reason } : {}) };
    if (run.status === 'waiting') { run.status = 'paused'; run.reason = 'Manual keyboard input holds this validated checkpoint.'; }
    this.saveRun(run);
  }
  /** A later prompt in the same terminal never inherits the assignment or its completion authority. */
  canUpdateTerminal(run: RelayRun, turn: Execution): boolean {
    const publication = run.implementation?.latestPublication?.entry;
    return run.status === 'paused' && !run.pauseCause && !run.blockedHandoff && !run.stage && !run.discussion &&
      !!(run.standalone || run.planning || run.implementation) && run.interaction?.active === true && run.interaction.origin === 'keyboard' &&
      !(publication?.commandId === turn.commandId && publication.needsHuman) &&
      turn.runId === run.id && this.assigned(run, turn.commandId) && this.owner(run.lockKey) === run.id &&
      (turn.status === 'finished' || (turn.status === 'delivered' && !turn.completion)) && !!turn.sessionId && !!turn.sourceTurnId;
  }
  beginInteraction(input: InteractionInput): void {
    const run = this.run(input.runId); const turn = this.execution(input.commandId);
    if (!run || !turn || turn.runId !== run.id || this.owner(run.lockKey) !== run.id ||
      (run.stage || run.discussion ? input.purpose !== 'detail' : !run.implementation && !run.planning && !run.standalone) ||
      (run.discussion && !run.discussion.turns?.some(t => t.commandId === input.commandId && !t.error)) ||
      (input.terminalTurn ? input.purpose !== 'detail' || !this.canUpdateTerminal(run, turn) || input.terminalTurn.sourceTurnId === turn.sourceTurnId
        : run.status !== 'running' || run.pauseRequested || run.interaction?.fault || turn.status !== 'delivered' || turn.completion ||
          this.executionsFor(run).some(t => t.status === 'planned' || t.status === 'dispatching')) ||
      !this.assigned(run, input.commandId) || turn.agentId !== input.agentId ||
      turn.sessionId !== input.sessionId || turn.sourceTurnId !== input.sourceTurnId || (run.interaction?.revision ?? 0) !== input.expectedRevision ||
      run.participants.find((p) => p.id === input.agentId)?.registrationId !== input.registrationId) throw new AppError('INTERACTION_CHANGED', 'The current assignment or input revision changed. Refresh; nothing was sent.', 409);
    const prior = run.interaction?.active ? run.interaction : undefined;
    run.interaction = { ...prior, revision: input.expectedRevision + 1, active: true, fault: prior?.fault ?? false, requests: [...(prior?.requests ?? []), input.requestId] };
    this.saveRun(run);
  }
  rejectInteraction(id: string, prior: InteractionHold | undefined): void {
    const run = this.run(id)!;
    if (run.interaction?.fault) return;
    if (run.interaction?.disposition) return; // Recheck the validated result after the preflight refusal.
    run.interaction = prior ? { ...prior, revision: run.interaction!.revision } : { revision: run.interaction!.revision, active: false, fault: false };
    this.saveRun(run);
  }
  reconcileInput(id: string, commandId: string): void {
    const run = this.run(id)!; const hold = run.interaction;
    if (run.currentCommandId !== commandId || run.status !== 'paused' || run.pauseRequested || !hold?.active || hold.fault || !hold.disposition) throw new AppError('CHECKPOINT_CHANGED', 'Input is not at a validated checkpoint.', 409);
    const disposition = hold.disposition; hold.active = false; delete hold.disposition; run.status = 'running'; delete run.recovery;
    if (disposition === 'complete') { this.stop(run, 'Input reviewed; validated task finished.', true); return; }
    if (disposition === 'automatic') {
      if (run.automaticTurns >= run.turnLimit) { this.stop(run, 'Automatic turn budget reached.'); return; }
      this.scheduleCommit(run, true); return;
    }
    if (disposition === 'plan' && run.planning?.next && run.autoContinue) {
      if (run.automaticTurns >= run.turnLimit) { this.stop(run, 'Automatic turn budget reached.'); return; }
      this.schedulePlan(run, true); return;
    }
    run.status = 'waiting'; run.reason = hold.priorReason ?? 'The saved checkpoint is ready for its next decision.'; this.saveRun(run);
  }
  restoreCheckpoint(id: string, commandId: string): void {
    const run = this.run(id)!;
    if (run.currentCommandId !== commandId || run.status !== 'paused' || run.interaction?.active || this.execution(commandId)?.status !== 'finished') throw new AppError('CHECKPOINT_CHANGED', 'This settled checkpoint cannot be restored.', 409);
    run.pauseRequested = false; run.restoredCheckpoint = true; run.status = 'waiting';
    run.reason = 'Settled checkpoint restored. Choose Next turn or a plan decision explicitly; nothing was sent.'; this.saveRun(run);
  }
  /** Where a plain Send's input manifest lives: beside the assignments, outside every checkout. */
  manifestPath(commandId: string): string { return join(this.assignmentDirectory, `${commandId}.input.json`); }
  start(input: StartInput, participants: ManagedSession[], pairId: string | null, implementation?: ImplementationRun, planning?: PlanningRun, standalone?: StandaloneStart,
    attachments: AttachmentDescriptor[] = [], discussion?: DiscussionRun, stageFingerprint?: string): Execution {
    const first = participants.find((s) => s.id === input.agentId)!;
    // Validation before any durable write.
    const wire = discussion ? this.discussionWire(input.requestId) : implementation || planning ? '' : standalone && attachments.length ? manifestWire(input.requestId, this.manifestPath(input.requestId)) : wireText(input, first);
    return this.store.db.transaction(() => {
      const existing = this.execution(input.requestId);
      if (existing) {
        const existingRun = this.run(existing.runId)!;
        if (discussion || existingRun.discussion) {
          if (!discussion || !existingRun.discussion || hash(discussion.request) !== hash(existingRun.discussion.request)) throw new AppError('ID_CONFLICT', 'Request ID already used.', 409);
          return existing;
        }
        if (hash(existingRun.standalone ?? null) !== hash(standalone ?? null)) throw new AppError('ID_CONFLICT', 'This request ID is bound to another instruction.', 409);
        if (planning && existingRun.planning) {
          if (hash(existingRun.planning.request) !== hash(planning.request)) throw new AppError('ID_CONFLICT', 'This request ID is bound to another planning request.', 409);
          return existing;
        }
        if (implementation && existingRun.implementation) {
          if (hash(existingRun.implementation.request) !== hash(implementation.request)) throw new AppError('ID_CONFLICT', 'This request ID is bound to another implementation request.', 409);
          return existing;
        }
        const original = existing.input as StartInput;
        if (original.groupRevision !== input.groupRevision || (input.groupRevision !== undefined && !isDeepStrictEqual(original.registrations, input.registrations)) ||
          existing.runId !== input.requestId || existing.input.kind !== input.kind || existing.agentId !== input.agentId || existing.wireText !== wire || existingRun.pairId !== pairId || hash(existingRun.stage ?? null) !== hash(input.stage ?? null) ||
          existingRun.autoContinue !== (input.autoContinue === true) || existingRun.turnLimit !== (input.turnLimit ?? DEFAULT_TURN_LIMIT) || (existingRun.pauseOnObjection === true) !== (input.pauseOnObjection === true) || (existing.input.handoff === true) !== (input.handoff === true) || (existing.input.replaceDraft === true) !== (input.replaceDraft === true)) {
          throw new AppError('ID_CONFLICT', 'This request ID is already bound to different work or policy.', 409);
        }
        return existing;
      }
      this.assertParticipantsAvailable?.(participants);
      const lockKey = first.worktree?.indexPath ?? first.repository;
      if (this.owner(lockKey)) throw new AppError('RUN_ACTIVE', 'This worktree already has an execution owner. Pause or take over the existing run first.', 409);
      if (this.store.activeFor(first.repository)) throw new AppError('TURN_ACTIVE', 'Reconcile the older uncertain delivery before starting a run.', 409);
      if (this.store.worktreeChangeHeld(first.repository)) throw new AppError('WORKTREE_SETUP_BUSY', 'A worktree update or branch rename is applying or uncertain. Inspect its result in Projects before starting work.', 409);
      const timestamp = now();
      const run: RelayRun = { id: input.requestId, repository: first.repository, lockKey, pairId, participants,
        autoContinue: input.autoContinue === true, pauseOnObjection: input.pauseOnObjection === true, pauseRequested: false, status: 'running', reason: 'Waiting for this command to finish.',
        currentCommandId: input.requestId, automaticTurns: 0, turnLimit: input.turnLimit ?? DEFAULT_TURN_LIMIT, createdAt: timestamp, updatedAt: timestamp,
        ...(discussion ? { discussion } : {}), ...(implementation ? { implementation } : {}), ...(planning ? { planning } : {}), ...(standalone ? { standalone } : {}),
        ...(!implementation && !planning && !standalone && input.stage ? { stage: { branch: input.stage.branch, head: input.stage.head }, ...(input.text ? { stageBrief: input.text } : {}) } : {}),
        ...(attachments.length ? { attachments } : {}) };
      const turn: Execution = planning ? this.planTurn(run) : implementation ? this.commitTurn(run, first.id, implementation.request.kind !== 'review' ? 'work' : implementation.policy === 'peer' ? 'review_and_improve' : 'review', input.text ?? '', input.handoff === true, input.requestId) : { commandId: input.requestId, runId: run.id, agentId: first.id, input, wireText: wire,
        status: 'planned', sessionId: null, sourceTurnId: null, continuation: false, baselineProcesses: null, baselineWorktree: null };
      if (stageFingerprint) turn.stageFingerprint = stageFingerprint;
      if (input.replaceDraft !== undefined) turn.input.replaceDraft = input.replaceDraft;
      if (planning && planning.required.length === 2) {
        this.saveExecution(this.planTurn(run, { agentId: planning.required[1]!, action: 'draft' }));
        // Moving the second grant to Start must not increase the authorized automatic budget.
        if (run.autoContinue) run.automaticTurns++;
        run.reason = 'Waiting for both independent drafts.';
      }
      if (discussion) {
        // Freeze all independent assignments under the same owner before the first terminal write.
        discussion.turns = participants.map(({ id: agentId }) => {
          const commandId = agentId === first.id ? turn.commandId : randomUUID();
          if (commandId !== turn.commandId) this.saveExecution({ ...turn, commandId, agentId,
            input: { ...input, requestId: commandId, agentId }, wireText: this.discussionWire(commandId) });
          return { agentId, commandId };
        });
        run.reason = 'Waiting for independent answers.';
      }
      this.saveRun(run); this.saveExecution(turn);
      if(this.store.db.prepare('SELECT 1 FROM launch_reservations WHERE index_path=?').get(lockKey)) throw new AppError('LAUNCH_BUSY', 'An unresolved launch owns this checkout.', 409);
      this.store.db.prepare('INSERT INTO workflow_owners(lock_key,run_id) VALUES (?,?)').run(lockKey, run.id);
      // Pinned with admission: a concurrent deletion either won first (and this start fails) or now refuses.
      pinAttachments(this.store.db, attachments, 'run', run.id);
      return turn;
    }).immediate();
  }
  claim(id: string): Execution | null {
    return this.store.db.transaction(() => {
      const turn = this.execution(id); const run = turn && this.run(turn.runId);
      if (!turn || !run || run.pauseRequested || run.recovery || this.owner(run.lockKey) !== run.id ||
          this.store.get(id) || run.interaction?.active || run.status !== 'running' || !this.assigned(run, id) ||
          turn.status !== 'planned' || this.pendingEvents(id).length || (run.implementation && run.implementation.setup !== 'ready')) return null;
      if (this.store.db.prepare(`SELECT 1 FROM keyboard_sessions WHERE (json_extract(value,'$.live')=1 OR json_extract(value,'$.reconciliationRequired')=1) AND (json_extract(value,'$.scope.indexPath') IS NULL OR json_extract(value,'$.scope.indexPath')=?) LIMIT 1`).get(run.lockKey)) return null;
      turn.status = 'dispatching'; this.saveExecution(turn); return turn;
    }).immediate();
  }
  /** Persist before the transport's sending boundary so a surviving receipt retains its baseline. */
  beforeDelivery(id: string, baselineProcesses: ProcessRecord[] | null, baselineWorktree: string | null) {
    const turn = this.execution(id)!;
    const run = this.run(turn.runId)!;
    if (turn.status !== 'dispatching' || run.pauseRequested || run.status !== 'running' || this.owner(run.lockKey) !== run.id ||
        !this.assigned(run, id) || run.interaction?.active) throw new AppError('RUN_PAUSED', 'The assignment changed before delivery.', 409);
    this.saveExecution({ ...turn, baselineProcesses, baselineWorktree });
  }
  delivered(id: string, record: CommandRecord, baselineProcesses: ProcessRecord[] | null = null, baselineWorktree: string | null = null): void {
    this.store.db.transaction(() => {
      const turn = this.execution(id)!; const run = this.run(turn.runId)!;
      turn.status = record.status === 'delivered' ? 'delivered' : record.status === 'rejected' ? 'rejected' : 'uncertain';
      turn.baselineProcesses = baselineProcesses; turn.baselineWorktree = baselineWorktree; this.saveExecution(turn);
      // A refusal wrote nothing to the terminal, and a plain Send has no successor: nothing is left to reconcile, so release the checkout.
      if (turn.status === 'rejected' && run.standalone && !turn.continuation) this.stop(run, `${record.error ?? 'The server refused this instruction.'} Nothing was sent; the checkout was released.`, true);
      else if (turn.status !== 'delivered') this.failTurn(run, turn, record.error ?? 'Delivery requires human reconciliation.');
    }).immediate();
  }
  dispatchFailed(id: string): void {
    this.store.db.transaction(() => {
      const turn = this.execution(id)!; turn.status = 'uncertain'; this.saveExecution(turn);
      this.failTurn(this.run(turn.runId)!, turn, 'Delivery may have occurred. Inspect the terminal; it will not be replayed.');
    }).immediate();
  }
  private failTurn(run: RelayRun, turn: Execution, reason: string): void {
    const turns = run.discussion?.turns;
    if (!turns) {
      if (run.planning?.step === 'drafts' && this.assigned(run, turn.commandId)) run.currentCommandId = turn.commandId;
      return this.stop(run, reason);
    }
    if (run.status !== 'running' && run.status !== 'paused') return;
    const failed = turns.find(t => t.commandId === turn.commandId)!;
    failed.error ??= reason;
    // A failed initial transport cannot authorize further input. Already dispatched peers still report independently.
    if (['rejected', 'uncertain', 'planned'].includes(turn.status)) for (const peer of turns) {
      const other = this.execution(peer.commandId)!;
      if (other.status === 'planned') {
        peer.error = 'Skipped before delivery because another assignment failed.';
        other.status = 'rejected'; this.saveExecution(other);
      }
    }
    this.updateDiscussion(run);
  }
  private updateDiscussion(run: RelayRun): void {
    const { turns, answers } = run.discussion!;
    // A pause or keyboard hold cannot be lifted by late evidence.
    if (run.status === 'paused') return this.saveRun(run);
    if (!turns || run.pauseRequested || run.interaction?.fault || run.interaction?.origin === 'keyboard') return this.stop(run, 'Discussion paused. Inspect the answers and all writers before taking over.');
    const pending = turns.find(t => !t.error && !answers.some(a => a.commandId === t.commandId));
    const failed = turns.find(t => t.error);
    if (pending) {
      run.currentCommandId = pending.commandId;
      const label = run.participants.find(p => p.id === pending.agentId)!.label;
      run.reason = `Waiting for ${label}’s independent answer.${failed ? ' Inspection will be required.' : ''}`;
      this.saveRun(run);
    } else if (failed) {
      run.currentCommandId = failed.commandId;
      this.stop(run, `Discussion requires inspection. ${failed.error}`);
    } else this.stop(run, 'Independent answers collected. Choose what to include in a new request.', true);
  }
  /** `evidence` is the server's own background-work reading for this completion; it is consulted only when the hook reports unknown.
   * `worktree` is the worktree digest read at this completion for a handoff instruction; null when not gathered or unreadable.
   * `stage` is the checkout's branch and HEAD read at a Stage relay completion; null when not gathered or unreadable. */
  receive(input: HookEvent, evidence: BackgroundEvidence | null = null, worktree: string | null = null, publication: PublicationResult | null = null, planCapture: PlanCapture | null = null,
    stage: StageObservation | null = null, answer: AnswerCapture | null = null, recovering = false): HookReceipt {
    if (input.event === 'session_started') return { accepted: false, reason: 'Session startup is display evidence only.', event: null };
    if (!input.commandId || !input.sourceTurnId || !input.sessionId || !input.identity || input.event === 'outcome') {
      // Old hooks/follow-ups remain diagnostic only. They can never complete a newer command.
      return { accepted: false, reason: 'Uncorrelated lifecycle event; update hooks or reconcile manually.', event: null };
    }
    const { key, digest } = eventIdentity(input);
    return this.store.db.transaction(() => {
      const row = this.store.db.prepare('SELECT digest,receipt,value FROM workflow_events WHERE id=?').get(key) as {digest:string;receipt:string|null;value:string} | undefined;
      if (row && !sameEvent(input, digest, row)) {
        const turn = this.execution(input.commandId!);
        const run = turn && this.run(turn.runId);
        if (run && turn && this.owner(run.lockKey) === run.id) this.failTurn(run, turn, 'Conflicting payload for an existing lifecycle event.');
        return { accepted: false, reason: 'Lifecycle event identity conflict.', event: null };
      }
      if (row?.receipt) return JSON.parse(row.receipt) as HookReceipt;
      if (!row) this.store.db.prepare('INSERT INTO workflow_events(id,command_id,digest,value) VALUES (?,?,?,?)').run(key, input.commandId, digest, json(input));
      return this.apply(key, input, evidence, worktree, publication, planCapture, stage, answer, recovering);
    }).immediate();
  }
  /** An exact retry is not a new native turn or a new writer. The reporting process may still be different. */
  priorReceipt(input: HookEvent): HookReceipt | undefined {
    if (!input.commandId || !input.sourceTurnId || !input.sessionId || !input.identity) return;
    const { key, digest } = eventIdentity(input);
    const row = this.store.db.prepare('SELECT digest,receipt,value FROM workflow_events WHERE id=? AND command_id=?')
      .get(key, input.commandId) as {digest:string;receipt:string|null;value:string} | undefined;
    if (row?.receipt && sameEvent(input, digest, row)) return JSON.parse(row.receipt);
  }
  /** Lifecycle events that arrived before the terminal transport returned. The caller gathers evidence per event. */
  pendingEvents(id: string): HookEvent[] {
    return (this.store.db.prepare('SELECT value FROM workflow_events WHERE command_id=? AND receipt IS NULL ORDER BY rowid').all(id) as {value:string}[])
      .map((row) => JSON.parse(row.value) as HookEvent);
  }
  private apply(key: string, input: HookEvent, evidence: BackgroundEvidence | null, worktree: string | null, publication: PublicationResult | null, planCapture: PlanCapture | null, stage: StageObservation | null, answer: AnswerCapture | null, recovering: boolean): HookReceipt {
    const done = (reason: string, event: TurnEvent | null = null, completion?: HookReceipt['completion']): HookReceipt => {
      const state = completion ?? (event && input.event === 'turn_complete' ? this.execution(input.commandId!)?.status === 'finished' ? 'finished' : 'pending' : undefined);
      const receipt: HookReceipt = { accepted: event !== null, reason, event, ...(state ? { completion: state } : {}) };
      this.store.db.prepare('UPDATE workflow_events SET receipt=? WHERE id=?').run(json(receipt), key);
      return receipt;
    };
    const turn = this.execution(input.commandId!); const run = turn && this.run(turn.runId);
    if (!turn || !run || !this.assigned(run, turn.commandId) || !['running','paused'].includes(run.status)) return done('Late or unknown command; no workflow transition.');
    if (run.discussion?.turns?.some(t => t.commandId === turn.commandId && t.error)) return done('Discussion assignment already requires inspection.');
    const participant = run.participants.find((s) => s.id === turn.agentId)!;
    const current = this.store.sessions().find((s) => s.id === participant.id) as ManagedSession | undefined;
    if (input.event === 'turn_interrupted' && (input.source !== 'codex' || input.source !== participant.agentType || !input.cliPid || input.cliPid !== participant.cliPid || !input.startedAt ||
      current?.registrationId !== participant.registrationId || !identityMatches(participant.identity, input.identity) ||
      flat(input.prompt) !== flat(turn.wireText) || (turn.sessionId && (turn.sessionId !== input.sessionId || turn.sourceTurnId !== input.sourceTurnId)))) {
      return done('Stale or mismatched interruption; no workflow transition.');
    }
    if (current?.registrationId !== participant.registrationId || input.source !== participant.agentType || !identityMatches(participant.identity, input.identity)) {
      this.failTurn(run, turn, 'Worker instance changed. Reconcile and re-register before continuing.'); return done(run.reason);
    }
    if (turn.status === 'planned') {
      this.failTurn(run, turn, 'A native event named an unclaimed assignment. Inspect possible delivery before continuing.');
      return done(run.reason);
    }
    if (turn.status === 'uncertain' || turn.status === 'rejected') return done('Command was not confirmed delivered; manual reconciliation required.');
    if (turn.status === 'dispatching') return { accepted: false, reason: 'Buffered until delivery is established.', event: null };
    if (turn.status === 'finished') return done('This command already has a completion.');
    if (turn.status === 'interrupted') return done('This command was interrupted; completion cannot resume it.');
    if (recovering && (run.stage || run.discussion || run.standalone) && (!input.cliPid || !input.startedAt)) {
      this.failTurn(run, turn, 'Recovery paused. Missing CLI or source turn evidence requires inspection.');
      return done(run.reason);
    }
    if (input.cliPid && input.cliPid !== participant.cliPid) { this.failTurn(run, turn, 'The CLI process changed. Reconcile this worker.'); return done(run.reason); }
    if (flat(input.prompt) !== flat(turn.wireText)) {
      if (input.event === 'turn_complete' && flat(input.prompt).includes(flat(turn.wireText))) {
        // Codex also notifies for auxiliary turns (thread-title generation) whose prompt quotes the user prompt, marker
        // included. That is not this command's completion; keep waiting for the exact one. The same shape arises when
        // leftover input preceded the delivered text; a mismatched native start must pause instead of waiting.
        // Preserve an existing pause reason when its rejected completion arrives later.
        if (run.status !== 'paused') {
          run.reason = 'A turn quoting this command finished with a different prompt; still waiting for the exact completion. If the pane held leftover input before delivery, pause and take over.';
          this.saveRun(run);
        }
        return done('A prompt that only quotes the delivered command is not its completion.');
      }
      this.failTurn(run, turn, 'The CLI prompt differs from the delivered command. Check for leftover or queued input.'); return done(run.reason);
    }
    // The registration pins the physical worker (pane identity, CLI pid at dispatch); the CLI's logical session is pinned only
    // within a command, so a chat reset between commands (Codex /new, Claude /clear) needs no re-registration.
    if (turn.sessionId && (turn.sessionId !== input.sessionId || turn.sourceTurnId !== input.sourceTurnId)) { this.failTurn(run, turn, 'The completion did not match the acknowledged source turn.'); return done(run.reason); }
    if (input.source === 'claude' && input.event === 'turn_complete' && !turn.sourceTurnId) {
      this.failTurn(run, turn, 'No matching UserPromptSubmit acknowledgment. Update hooks and reconcile.'); return done(run.reason);
    }
    if (turn.nativeStart && input.startedAt && turn.nativeStart !== input.startedAt) {
      this.failTurn(run, turn, 'Native start time changed for the assigned command. Inspect the worker.'); return done(run.reason);
    }
    if (input.event === 'turn_started' && input.startedAt) turn.nativeStart = input.startedAt;
    turn.sessionId = input.sessionId!; turn.sourceTurnId = input.sourceTurnId!; this.saveExecution(turn);
    if (input.event === 'turn_started') return done('Source turn acknowledged.', this.asTurnEvent(input, participant.id, null));
    if (input.event === 'turn_interrupted') {
      turn.status = 'interrupted'; this.saveExecution(turn);
      if (!run.discussion) run.pauseRequested = true;
      this.failTurn(run, turn, 'The assigned CLI turn was interrupted. Inspect unfinished work and background writers before taking over; no handoff was accepted.');
      return done(run.reason);
    }
    if (turn.completion && (input.completionSequence ?? 0) <= (turn.completion.completionSequence ?? 0)) return done('Older completion observation; no workflow transition.');
    turn.completion = input; this.saveExecution(turn);
    const event = this.asTurnEvent(input, participant.id, input.commandId!);
    this.store.addEvent(event);
    const background = input.backgroundState === 'unknown' && evidence ? evidence : { state: input.backgroundState, detail: null };
    const recheckable = (run.implementation || (run.planning && turn.planning)) && !run.pauseRequested &&
      (run.status === 'running' || !!run.blockedHandoff);
    if (recheckable && (recovering || input.settled !== true || background.state !== 'clear' || run.blockedHandoff?.commandId === turn.commandId)) {
      const observed = publication?.publication ?? planCapture?.captured;
      if (observed) turn.pendingResult ??= hash(observed);
      this.saveExecution(turn);
      const gate = input.settled !== true ? 'Waiting for settled completion of the assigned turn.'
        : background.state === 'active' ? `Background work remains active${background.detail ? ` (${background.detail})` : ''}; ownership was not transferred.`
          : background.state !== 'clear' ? 'Completion or background-work state is unknown; waiting for current evidence.'
            : 'Clear completion recorded. Checking the handoff and all writers.';
      run.status = 'paused'; run.reason = gate; run.currentCommandId = turn.commandId;
      run.blockedHandoff = { commandId: turn.commandId, revision: randomUUID(), backgroundState: background.state ?? 'unknown',
        ...(input.backgroundSummary ? { backgroundSummary: input.backgroundSummary } : {}),
        publishedSha: publication?.publication?.sha ?? null, publicationError: publication?.error ?? planCapture?.error ?? null, gate };
      this.saveRun(run);
      return done(gate, event, input.settled === true && background.state === 'clear' ? 'finished' : 'pending');
    }
    if (input.settled !== true || background.state !== 'clear') {
      this.failTurn(run, turn, background.state === 'active' ? `Background work remains active${background.detail ? ` (${background.detail})` : ''}; ownership was not transferred.`
        : 'Completion or background-work state is unknown; inspect the workers.');
      return done(run.reason, event);
    }
    turn.status = 'finished'; this.saveExecution(turn);
    if (turn.planning || turn.implementation) {
      this.finishAssignment(run, turn, publication, planCapture);
      return done(run.reason, event);
    }
    if (run.discussion) {
      const { answers } = run.discussion;
      if (!answer || 'error' in answer) this.failTurn(run, turn, answer?.error ?? 'No validated discussion answer.');
      else if (answer.identity.commandId !== turn.commandId || answer.identity.agentId !== turn.agentId ||
        answer.identity.runId !== run.id || answer.identity.registrationId !== participant.registrationId)
        this.failTurn(run, turn, 'The answer does not match the expected participant and command.');
      else {
        answers.push({ ...answer.identity, text: answer.text, sessionId: turn.sessionId!, sourceTurnId: turn.sourceTurnId! });
        const order = run.participants.map(p => p.id);
        answers.sort((a, b) => order.indexOf(a.agentId) - order.indexOf(b.agentId));
        this.updateDiscussion(run);
      }
      return done(run.reason, event);
    }
    if (run.pauseRequested || run.status === 'paused') return done(run.reason, event);
    if (run.stage && run.interaction?.active) {
      this.stop(run, `Turn finished while ${run.interaction.origin === 'keyboard' ? 'keyboard input' : 'a live update'} held this Stage relay; nothing more was scheduled. Inspect the agents and take over.`);
      return done(run.reason, event);
    }
    // Stage relay stays on the branch and commit it was confirmed on: a moved or unreadable checkout schedules and releases nothing.
    if (!run.standalone && !run.stage) { this.stop(run, 'This staging run predates branch-scoped Stage relay: its completion is recorded, but nothing more is dispatched. Inspect the agents and take over.'); return done(run.reason, event); }
    if (run.stage && (stage?.branch !== run.stage.branch || stage.head !== run.stage.head)) {
      this.stop(run, stage ? `The checkout moved to ${stage.branch ?? 'detached HEAD'} at ${stage.head.slice(0, 12)} during the turn; Stage relay is bound to ${run.stage.branch} at ${run.stage.head.slice(0, 12)}. Nothing was scheduled; inspect the checkout and take over.`
        : run.planning ? 'The checkout or the approved plan documents could not be verified at completion, so Stage relay scheduled nothing. Inspect both and take over.'
        : 'The checkout could not be read at completion, so Stage relay scheduled nothing. Inspect the checkout and take over.');
      return done(run.reason, event);
    }
    const isInstruction = turn.input.kind === 'instruction';
    if (isInstruction && turn.input.handoff === true) {
      // A review needs something to review. Compare the worktree with its pre-delivery digest rather than reading the agent's
      // prose: an agent that only asked a question, declined, or reported without editing leaves the digest unchanged.
      if (!turn.baselineWorktree || !worktree) { this.stop(run, 'The worktree could not be read before delivery or at completion, so no review was scheduled. Inspect the worker and take over.'); return done(run.reason, event); }
      if (turn.baselineWorktree === worktree) { this.stop(run, 'The worker finished without changing the worktree (it may have asked for more information); no review was scheduled.', true); return done(run.reason, event); }
    }
    // Event validation refuses C0/C1 controls but not U+2028/U+2029, which promptText rejects; a reason that reached the
    // scheduled instruction unsanitized would throw inside this transaction and leave the run running without a completion.
    const objectionReason = !isInstruction && input.outcome === 'strong_objection' ? input.reason?.replace(/[\u2028\u2029]/gu, ' ').trim() : undefined;
    const shouldContinue = isInstruction ? turn.input.handoff === true
      : run.autoContinue && (input.outcome === 'accept_and_improve' || !!objectionReason);
    if (!shouldContinue) {
      const completed = isInstruction || input.outcome === 'accept_without_improvement' || input.outcome === 'no_incoming_handoff';
      this.stop(run, completed ? 'Chain ended. Final task-level checks are still a human responsibility.' : input.outcome === 'strong_objection' ? `Reviewer objected: ${objectionReason || 'inspect its output'}` : 'Review finished; automatic continuation is off or no outcome was reported.', completed);
      return done(run.reason, event);
    }
    if (run.automaticTurns >= run.turnLimit) { this.stop(run, 'Automatic turn budget reached.'); return done(run.reason, event); }
    const partner = run.participants.find((s) => s.id !== turn.agentId);
    if (!partner || !run.pairId) { this.stop(run, 'No explicit pair was bound to this run.'); return done(run.reason, event); }
    const nextId = randomUUID();
    // Objection remediation is authoring work, not a review of the author's own diff. Send a normal instruction whose
    // handoff returns a changed worktree to the reviewer; do not invoke the review-handoff skill on the author.
    // When Stage starts with a review, its first objection can be the peer's first assignment.
    const context = turn.commandId === run.id && run.stageBrief ? `\n\nOriginal request (context only):\n${run.stageBrief}` : '';
    const nextInput: StartInput = objectionReason
      ? { requestId: nextId, agentId: partner.id, kind: 'instruction',
          text: `Address objection: ${objectionReason}\n\nMake the required changes, leave them unstaged, and then return the work for relay review.${context}`,
          handoff: true, confirmReady: true }
      : { requestId: nextId, agentId: partner.id, kind: 'relay', text: stageReviewContext(run.stageBrief), confirmReady: true };
    if (run.planning?.frozen) nextInput.text = this.stagePlanText(nextId, nextInput.kind, objectionReason);
    let wire: string;
    try { wire = wireText(nextInput, partner); }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      this.stop(run, `Stage relay could not prepare the next turn. ${error.message}`);
      return done(run.reason, event);
    }
    const next: Execution = { commandId: nextId, previousCommandId: turn.commandId, ...(worktree ? { stageFingerprint: worktree } : {}), runId: run.id, agentId: partner.id, input: nextInput, wireText: wire,
      status: 'planned', sessionId: null, sourceTurnId: null, continuation: true, baselineProcesses: null, baselineWorktree: null };
    // Event receipt, new command, current-turn change, and budget are one SQLite transaction.
    run.currentCommandId = nextId; run.automaticTurns++;
    run.reason = objectionReason ? `Reviewer objected; correction scheduled for ${partner.label}.` : 'Next review scheduled by the server.';
    this.saveExecution(next); this.saveRun(run);
    return done('Exactly one continuation scheduled.', event);
  }
  private finishAssignment(run: RelayRun, turn: Execution, publication: PublicationResult | null, capture: PlanCapture | null) {
    if (run.implementation) {
      if (!publication?.publication) this.stop(run, publication?.error ?? 'No validated handoff result was found.');
      else this.consumePublication(run, turn, publication.publication, publication.archive);
      return;
    }
    if (!capture?.captured) return this.failTurn(run, turn, capture?.error ?? 'No validated planning result.');
    turn.planning!.captured = capture.captured; this.saveExecution(turn);
    const plan = run.planning!;
    consumePlan(plan, capture.captured);
    if (capture.captured.result.outcome === 'blocked') return this.failTurn(run, turn, `Planner blocked: ${capture.captured.result.reason}`);
    if (run.status === 'paused' || run.pauseRequested) { this.saveRun(run); return; }
    if (plan.step === 'drafts' && !plan.next) {
      const pending = Object.values(plan.drafts).find(d => d.status === 'running')!;
      run.currentCommandId = pending.commandId;
      run.reason = `Waiting for ${run.participants.find(p => p.id === pending.agentId)!.label}’s independent draft.`;
      this.saveRun(run);
      return;
    }
    run.reason = plan.next ? 'Plan: ready for the next manual assignment.' : !planAgreed(plan) ? 'Plan objection: request changes or explicitly override the recorded disagreement.'
      : `${plan.required.length === 1 ? 'Plan ready (solo; not independent consensus)' : 'Plan agreed by every required member'}. ${plan.request.requireApproval ? 'Awaiting your approval before Implementation.' : !plan.request.implementation.relay ? 'Choose Stage or Commit before implementation.' : !plan.request.implementation.branch ? 'Awaiting branch consent.' : run.autoContinue ? 'Checking the authorized Implementation transition.' : 'Awaiting manual continuation into Implementation.'}`;
    if (run.interaction?.active) this.holdDisposition(run, 'plan');
    else if (plan.next && run.autoContinue) {
      if (run.automaticTurns >= run.turnLimit) this.stop(run, 'Automatic turn budget reached during planning.');
      else this.schedulePlan(run, true);
    } else { run.status = 'waiting'; this.saveRun(run); }
  }
  private discussionWire(commandId: string) {
    const path = join(this.assignmentDirectory, `${commandId}.json`);
    return promptText(`Discuss only. Read your assignment at ${JSON.stringify(path)}. Answer independently. No project or Git writes, implementation or peer answers. Write only the assigned result file as JSON with identity copied verbatim and text containing your answer (up to 16 KiB). [altcli-command:${commandId}]`);
  }
  /** A fresh text snapshot for every delivery keeps the approved plan out of the terminal byte budget. */
  stagePlanText(commandId: string, kind: StartInput['kind'], objection?: string) {
    const path = join(this.assignmentDirectory, `${commandId}.json`);
    const action = kind === 'relay' ? 'Check incoming work for defects and omitted requirements against the approved brief and frozen plan. These are review context only.'
      : 'Implement the approved brief and frozen plan. Leave edits unstaged for review. Do not commit.';
    return `${action} Read the complete text at ${JSON.stringify(path)}.${objection ? `\nAddress objection: ${objection}` : ''}`;
  }
  private commitTurn(run: RelayRun, agentId: string, action: ImplementationAction, text: string, handoff: boolean, commandId: string = randomUUID()): Execution {
    const impl = run.implementation!;
    const participant = run.participants.find((p) => p.id === agentId)!;
    // Like runtime.ts, the host starts from web/. Keep a filesystem path: bundlers must not import this agent document.
    const skill = resolve(process.cwd(), '../skills/commit-handoff/SKILL.md');
    const wire = promptText(`Use the commit-handoff skill at ${JSON.stringify(skill)}. Read your assignment at ${JSON.stringify(join(this.assignmentDirectory, `${commandId}.json`))} and carry it out. [altcli-command:${commandId}]`);
    return { commandId, runId: run.id, agentId, input: { requestId: commandId, agentId, kind: 'instruction', text: text || 'Review the assigned committed candidate.', handoff, confirmReady: true },
      wireText: wire, status: 'planned', sessionId: null, sourceTurnId: null, continuation: commandId !== run.id, baselineProcesses: null, baselineWorktree: null,
      implementation: { resultPath: join(this.assignmentDirectory, `${commandId}.result.json`), identity: { schema: 1, phase: 'implementation', runId: run.id, commandId, turn: impl.turn, policyRevision: impl.revision, action, agentId,
        registrationId: participant.registrationId, parent: impl.expectedParentSha, base: impl.acceptedSha,
        reviewBase: action === 'work' ? null : impl.acceptedSha, reviewHead: action === 'work' ? null : impl.candidateSha } } };
  }
  private planTurn(run: RelayRun, next = run.planning!.next!): Execution {
    const plan = run.planning!; const participant = plan.participants.find((p) => p.id === next.agentId)!;
    const commandId = next.action === 'draft' ? plan.drafts[next.agentId]!.commandId : randomUUID();
    const outputPath = next.action === 'draft' ? plan.drafts[next.agentId]!.path : plan.planPath;
    if (next.action === 'draft') plan.drafts[next.agentId]!.status = 'running';
    const skill = resolve(process.cwd(), '../skills/plan-handoff/SKILL.md');
    const wire = promptText(`Use the plan-handoff skill at ${JSON.stringify(skill)}. Read your assignment at ${JSON.stringify(join(this.assignmentDirectory, `${commandId}.json`))}. Plan only; do not implement. [altcli-command:${commandId}]`);
    plan.next = null;
    return { commandId, runId: run.id, agentId: next.agentId, input: { requestId: commandId, agentId: next.agentId, kind: 'instruction', text: 'Perform the assigned planning action only.', confirmReady: true },
      wireText: wire, status: 'planned', sessionId: null, sourceTurnId: null, continuation: next.action !== 'draft', baselineProcesses: null, baselineWorktree: null,
      planning: { resultPath: join(this.assignmentDirectory, `${commandId}.result.json`), identity: { schema: 1, phase: 'plan', runId: run.id, commandId, epoch: plan.epoch, briefRevision: plan.briefRevision,
        rosterRevision: plan.group.revision, policyRevision: plan.policyRevision, agentId: next.agentId, registrationId: participant.registrationId, action: next.action,
        baseline: plan.request.baseline.head, outputPath, inputRevision: next.action === 'draft' ? null : plan.current?.revision ?? null, inputHash: next.action === 'draft' ? null : plan.current?.hash ?? null } } };
  }
  private schedulePlan(run: RelayRun, automatic: boolean): void {
    const turn = this.planTurn(run); turn.previousCommandId = run.currentCommandId; run.currentCommandId = turn.commandId; run.status = 'running'; run.reason = `Plan: ${turn.planning!.identity.action} assigned.`;
    if (automatic) run.automaticTurns++;
    this.saveExecution(turn); this.saveRun(run);
  }
  private planBoundary(input: PlanDecision): RelayRun {
    const run = this.run(input.runId); const plan = run?.planning;
    if (!run || run.recovery || run.pauseRequested || !plan?.current || run.implementation || run.stage || run.status !== 'waiting' || run.currentCommandId !== input.expectedCommandId || plan.current.revision !== input.expectedRevision || plan.current.hash !== input.expectedHash || plan.briefRevision !== input.expectedBriefRevision || plan.policyRevision !== input.expectedPolicyRevision) throw new AppError('PLAN_CHANGED', 'This plan or its approval boundary changed. Review the current captured version.', 409);
    return run;
  }
  requestPlanChanges(input: PlanDecision): void {
    this.store.db.transaction(() => {
      const run = this.planBoundary(input); const plan = run.planning!;
      if (!input.text?.trim() || !input.agentId || !plan.required.includes(input.agentId)) throw new AppError('INVALID_GUIDANCE', 'Choose a required planner and describe the requested changes.', 409);
      if (plan.brief.length + input.text.length > 32000) throw new AppError('BRIEF_LIMIT', 'The accumulated brief is full. Stop and begin a new scoped planning task.', 409);
      run.restoredCheckpoint = false;
      plan.brief += `\n\n${decisionActor()} changes (brief revision ${plan.briefRevision + 1}):\n${input.text}`;
      plan.briefRevision++; plan.endorsements = {}; plan.step = 'refinement'; plan.next = { agentId: input.agentId, action: 'revise' };
      this.schedulePlan(run, false);
    }).immediate();
  }
  /** Atomic phase transition: ownership/budgets survive and a frozen plan precedes any branch write. */
  beginImplementation(input: PlanDecision, target: ImplementationRun | { stage: StageBinding; commandId: string }, authority: FrozenPlan['authority']): Execution {
    const delegated = backgroundAuthorization();
    if (delegated?.decision === 'policy') authority = 'background';
    return this.store.db.transaction(() => {
      const run = this.planBoundary(input); const plan = run.planning!;
      if (authority === 'automatic' && (run.restoredCheckpoint || !run.autoContinue || plan.request.requireApproval || !planAgreed(plan))) throw new AppError('APPROVAL_REQUIRED', 'This transition is not preauthorized.', 409);
      if (!planAgreed(plan) && !input.overrideReason?.trim()) throw new AppError('PLAN_DISAGREEMENT', 'Explicitly acknowledge the missing endorsements or objections before overriding plan judgment.', 409);
      if (authority !== 'human' && run.automaticTurns >= run.turnLimit) throw new AppError('TURN_LIMIT', 'Automatic turn budget reached before Implementation.', 409);
      const relay = 'stage' in target ? 'stage' : 'commit';
      const choice = plan.request.implementation.relay;
      if ((choice && input.relay && input.relay !== choice) || (choice ?? input.relay) !== relay || (authority === 'automatic' && !choice))
        throw new AppError('RELAY_REQUIRED', 'Confirm the exact handoff before implementation.', 409);
      plan.frozen = { transitionId: 'stage' in target ? target.commandId : target.request.requestId, checkpointCommandId: input.expectedCommandId, authorizedAt: now(), authority, overrideReason: input.overrideReason ?? null,
        ...(delegated ? { backgroundAuthorization: delegated } : {}),
        epoch: plan.epoch, briefRevision: plan.briefRevision, policyRevision: plan.policyRevision, rosterRevision: plan.group.revision, baseline: plan.request.baseline.head,
        brief: plan.brief, planningGroup: plan.group, planners: plan.participants,
        automaticPolicy: { autoContinue: run.autoContinue, requireApproval: plan.request.requireApproval, turnLimit: run.turnLimit, pauseOnObjection: run.pauseOnObjection === true, automaticTurnsBeforeTransition: run.automaticTurns },
        plan: plan.current!, endorsements: { ...plan.endorsements }, objections: { ...plan.objections }, implementation: { ...plan.request.implementation, relay, branch: 'stage' in target ? target.stage : target.consent },
        ...(run.attachments ? { attachments: run.attachments } : {}) };
      plan.step = 'implemented'; plan.next = null;
      run.participants = plan.implementationParticipants;
      let turn: Execution;
      if ('stage' in target) {
        run.stage = target.stage;
        run.pairId = plan.request.implementation.groupId;
        const agentId = plan.request.implementation.agentId;
        const commandId = target.commandId;
        const work: StartInput = { requestId: commandId, agentId, kind: 'instruction', text: this.stagePlanText(commandId, 'instruction'), handoff: true, confirmReady: true };
        turn = { commandId, runId: run.id, agentId, input: work, wireText: wireText(work, run.participants.find(p => p.id === agentId)!),
          status: 'planned', sessionId: null, sourceTurnId: null, continuation: true, baselineProcesses: null, baselineWorktree: null };
        run.reason = 'Plan frozen and authorized for Stage relay.';
      } else {
        run.implementation = target; run.autoContinue = target.request.autoContinue;
        turn = this.commitTurn(run, target.request.agentId, 'work', 'Implement the frozen plan within the recorded task scope.', target.request.handoff, target.request.requestId);
        run.reason = 'Plan frozen and authorized; Implementation branch setup pending.';
      }
      turn.previousCommandId = run.currentCommandId;
      run.currentCommandId = turn.commandId; run.status = 'running';
      if (authority !== 'human') run.automaticTurns++;
      this.saveExecution(turn); this.saveRun(run); return turn;
    }).immediate();
  }
  setupResult(id: string, ready: boolean, reason?: string): void {
    const run = this.run(id)!; run.implementation!.setup = ready ? 'ready' : 'uncertain';
    if (ready) this.saveRun(run); else this.stop(run, reason ?? 'Branch setup is uncertain. Inspect the checkout; nothing will be replayed.');
  }
  claimSetup(id: string): boolean {
    return this.store.db.transaction(() => {
      const run = this.run(id)!;
      if (run.status !== 'running' || run.implementation?.setup !== 'pending') return false;
      run.implementation.setup = 'applying'; this.saveRun(run); return true;
    }).immediate();
  }
  private consumePublication(run: RelayRun, turn: Execution, publication: Publication, archive: HandoffArchive | null): void {
    const priorReason = run.reason;
    const impl = run.implementation!;
    turn.implementation!.published = publication; this.saveExecution(turn);
    this.saveJournal(run, turn, publication, archive);
    impl.latestPublication = publication;
    impl.expectedParentSha = publication.sha;
    const { entry, projectChanged } = publication;
    const peer = run.participants.find((p) => p.id !== turn.agentId);
    impl.next = null;
    if (entry.action === 'work') {
      if (projectChanged) {
        impl.candidateSha = publication.sha; impl.candidateAuthor = turn.agentId;
        if (turn.input.handoff && peer) impl.next = { agentId: peer.id, action: impl.policy === 'peer' ? 'review_and_improve' : 'review', text: 'Review the complete candidate against the accepted baseline.', handoff: true };
      }
      run.reason = projectChanged ? 'Proposal published. Final task-level verification remains required.' : `Worker report: ${entry.summary}`;
    } else if (entry.decision === 'accept') {
      impl.acceptedSha = entry.reviewHead!; impl.findings = null;
      if (projectChanged) {
        impl.candidateSha = publication.sha; impl.candidateAuthor = turn.agentId;
        if (peer) impl.next = { agentId: peer.id, action: 'review_and_improve', text: 'Review the new improvements against the accepted candidate.', handoff: true };
      } else impl.candidateSha = null;
      run.reason = 'Review chain completed. Final task-level verification remains required.';
    } else {
      impl.findings = entry.reason;
      const author = impl.policy === 'worker_reviewer' ? impl.workerId : impl.candidateAuthor;
      if (author && author !== turn.agentId) impl.next = { agentId: author, action: 'work', text: 'Address the outstanding reviewer findings within the original task scope. Publish a revised proposal or a log-only report explaining what needs human direction.', handoff: true };
      run.reason = `Reviewer objected: ${entry.reason}`;
    }
    if (run.pauseRequested || run.status === 'paused') { run.reason = priorReason; this.saveRun(run); return; }
    if (entry.needsHuman) { impl.next = null; this.stop(run, `Human direction required: ${entry.reason ?? entry.summary}`); return; }
    if (!impl.next) { this.stop(run, run.reason, true); return; }
    // An explicit handoff requests its initial review even with subsequent automatic collaboration off.
    const automatic = entry.action === 'work' ? turn.input.handoff === true && (turn.implementation!.identity.turn === 1 || run.autoContinue) : run.autoContinue;
    // An objection routes back to the author like any other turn unless the agreement says it pauses for the human.
    if (!automatic || (entry.decision === 'object' && run.pauseOnObjection === true)) {
      if (run.interaction?.active) { this.holdDisposition(run, 'waiting'); return; }
      run.status = 'waiting'; run.reason = entry.decision === 'object' ? `${run.reason} Next turn sends these findings to the author.` : 'Publication validated. Ready for the next manual handoff.';
      this.saveRun(run); return;
    }
    if (run.automaticTurns >= run.turnLimit) { this.stop(run, 'Automatic turn budget reached.'); return; }
    if (run.interaction?.active) { this.holdDisposition(run, 'automatic'); return; }
    this.scheduleCommit(run, true);
  }
  private scheduleCommit(run: RelayRun, automatic: boolean): void {
    const impl = run.implementation!; const next = impl.next!;
    impl.turn++; impl.next = null;
    const turn = this.commitTurn(run, next.agentId, next.action, next.text, next.handoff);
    turn.previousCommandId = run.currentCommandId;
    run.currentCommandId = turn.commandId; run.status = 'running'; run.reason = 'Next implementation turn scheduled.';
    if (automatic) run.automaticTurns++;
    this.saveExecution(turn); this.saveRun(run);
  }
  continue(id: string, expectedCommandId: string): void {
    this.store.db.transaction(() => {
      const run = this.run(id);
      if (run?.recovery || run?.pauseRequested) throw new AppError('HANDOFF_CHANGED', 'Inspect the recovery hold first.', 409);
      if (run?.planning && !run.implementation && !run.stage && run.status === 'waiting' && run.currentCommandId === expectedCommandId && run.planning.next) { run.restoredCheckpoint = false; this.schedulePlan(run, false); return; }
      if (!run?.implementation || run.status !== 'waiting' || run.currentCommandId !== expectedCommandId || !run.implementation.next) throw new AppError('HANDOFF_CHANGED', 'This manual handoff is no longer current. Refresh the run.', 409);
      run.restoredCheckpoint = false; this.scheduleCommit(run, false);
    }).immediate();
  }
  /** The same retained, correlated completion is consumed at most once, regardless of what woke the check. */
  recheck(id: string, commandId: string, revision: string, publication: PublicationResult | null, evidence: BackgroundEvidence | null, capture: PlanCapture | null = null): void {
    this.store.db.transaction(() => {
      const run = this.run(id); const turn = this.execution(commandId);
      const completion = turn?.completion;
      const background = completion?.source === 'codex' && completion.backgroundState === 'unknown' ? evidence?.state : completion?.backgroundState;
      const result = publication?.publication ?? capture?.captured;
      if (!run || this.owner(run.lockKey) !== id || run.status !== 'paused' || run.pauseRequested || run.interaction?.fault ||
        completion?.settled !== true || background !== 'clear' || run.blockedHandoff?.commandId !== commandId || run.blockedHandoff.revision !== revision ||
        turn?.status !== 'delivered' || !result || turn.pendingResult !== hash(result)) {
        throw new AppError('HANDOFF_CHANGED', 'This blocked handoff or its result changed. Refresh and inspect the run.', 409);
      }
      delete run.blockedHandoff; delete run.recovery; run.status = 'running'; run.currentCommandId = commandId;
      turn.status = 'finished'; delete turn.pendingResult; this.saveExecution(turn);
      this.finishAssignment(run, turn, publication, capture);
      const other = this.executionsFor(run).find(t => t.status === 'delivered' && t.completion);
      if (other && run.status === 'running') {
        run.blockedHandoff = { commandId: other.commandId, revision: randomUUID(), backgroundState: other.completion!.backgroundState ?? 'unknown',
          gate: 'Waiting for the other planner’s exact completion.', publishedSha: null, publicationError: null };
        run.status = 'paused'; run.reason = run.blockedHandoff.gate; this.saveRun(run);
      }
    }).immediate();
  }
  changePolicy(input: PolicyChange): void {
    this.store.db.transaction(() => {
      const run = this.run(input.runId); const impl = run?.implementation;
      if (!run || run.recovery || !impl || run.status !== 'waiting' || run.currentCommandId !== input.expectedCommandId || impl.revision !== input.expectedRevision || !impl.next || run.participants.length !== 2) throw new AppError('POLICY_BOUNDARY', 'Policy changes require the current settled manual handoff. Refresh the run.', 409);
      if (input.policy === 'worker_reviewer' && !run.participants.some((p) => p.id === input.workerId)) throw new AppError('INVALID_ROLE', 'Choose one group member as the worker.', 409);
      const reviewer = input.policy === 'worker_reviewer' ? run.participants.find((p) => p.id !== input.workerId)!.id : run.participants.find((p) => p.id !== impl.candidateAuthor)!.id;
      if (impl.next.action !== 'work' && reviewer === impl.candidateAuthor) throw new AppError('SELF_REVIEW', 'The candidate author cannot become its independent reviewer. Keep that member as worker until this candidate is reviewed.', 409);
      impl.policy = input.policy; impl.workerId = input.policy === 'worker_reviewer' ? input.workerId! : null; impl.revision++;
      impl.next.agentId = impl.next.action === 'work' ? impl.workerId ?? impl.candidateAuthor! : reviewer;
      if (impl.next.action !== 'work') impl.next.action = input.policy === 'peer' ? 'review_and_improve' : 'review';
      run.autoContinue = input.autoContinue; if (input.pauseOnObjection !== undefined) run.pauseOnObjection = input.pauseOnObjection;
      run.reason = 'Collaboration policy updated at the settled boundary. Confirm readiness for Next turn.'; this.saveRun(run);
    }).immediate();
  }
  private asTurnEvent(input: HookEvent, agentId: string, commandId: string | null): TurnEvent {
    return { agentId, paneId: input.paneId, source: input.source, sessionId: input.sessionId ?? null, commandId,
      prompt: input.prompt ?? null, outcome: input.outcome ?? null, reason: input.reason ?? null,
      outcomeState: input.outcome ? 'reported' : 'none', receivedAt: now() };
  }
  /** Without a reason this is the owner's own Pause, recorded with that typed cause; every controller pause names its reason. */
  pause(id: string, reason?: string): void {
    this.store.db.transaction(() => { const run = this.run(id); if (!run) throw new AppError('NOT_FOUND', 'Run not found.', 404);
      if (!['running','waiting','paused'].includes(run.status)) return;
      if (run.pauseCause === 'user' && reason) return;
      run.pauseRequested = true;
      const actor = backgroundAuthorization()?.decision === 'policy' ? decisionActor() : 'the user';
      this.stop(run, reason ?? `Paused by ${actor}. This does not interrupt an agent or release ownership.`, false, reason === undefined ? 'user' : undefined);
    }).immediate();
  }
  takeover(id: string): void {
    this.store.db.transaction(() => {
      const run = this.run(id); if (!run) throw new AppError('NOT_FOUND', 'Run not found.', 404);
      if (!['running','waiting','paused'].includes(run.status)) return;
      if (run.implementation?.setup === 'applying') throw new AppError('SETUP_PENDING', 'Wait for the in-flight branch setup before taking over.', 409);
      if (this.executionsFor(run).some(t => t.status === 'dispatching')) throw new AppError('DELIVERY_PENDING', 'Wait for the in-flight terminal delivery before taking over.', 409);
      const delivery = this.store.activeFor(run.repository);
      if (delivery) this.store.release(delivery);
      this.audit(run, 'takeover', this.cause(run), hash(run)); delete run.recovery;
      run.status = 'stopped'; run.reason = `${decisionActor()} takeover acknowledged. No command was replayed or process interrupted.`; this.saveRun(run);
      this.store.db.prepare('DELETE FROM workflow_owners WHERE run_id=?').run(id);
    }).immediate();
  }
  private deliveredTo(turn: Execution, actor: ManagedSession) {
    const receipt = this.store.get(turn.commandId);
    const text = turn.input.kind === 'relay' ? actor.relayPrompt + (turn.input.text ? `: ${turn.input.text}` : '') : turn.input.text;
    return receipt?.status === 'delivered' && receipt.id === turn.commandId && receipt.agentId === turn.agentId &&
      actor.id === turn.agentId && receipt.kind === turn.input.kind && receipt.text === text?.replace(/\r\n?/g, '\n') &&
      receipt.handoff === (turn.input.kind === 'relay' || !!turn.input.handoff);
  }
  isCorrelated(turn: Execution) {
    const run = this.run(turn.runId);
    const actor = (turn.planning ? run?.planning?.participants : run?.participants)?.find(p => p.id === turn.agentId);
    if (!actor || !this.deliveredTo(turn, actor)) return false;
    const rows = this.store.db.prepare('SELECT value,receipt FROM workflow_events WHERE command_id=? AND receipt IS NOT NULL').all(turn.commandId) as {value:string;receipt:string}[];
    const matches = rows.filter(row => JSON.parse(row.receipt).accepted).map(row => JSON.parse(row.value) as HookEvent);
    const c = turn.completion;
    return !!c && matches.some(e => hash(e) === hash(c)) && (c.source !== 'claude' || matches.some(e => e.event === 'turn_started' &&
      e.sessionId === c.sessionId && e.sourceTurnId === c.sourceTurnId && e.cliPid === c.cliPid && e.startedAt === c.startedAt));
  }
  private cause(run: RelayRun) {
    return run.pauseCause ?? (run.blockedHandoff ? 'completion' : run.interaction?.active ? run.interaction.origin ?? 'interaction' : run.recovery?.state ?? run.status);
  }
  private audit(run: RelayRun, action: string, cause: string, evidence: string) {
    this.store.db.prepare('INSERT OR IGNORE INTO recovery_decisions VALUES (?,?,?,?,?,?)').run(run.id, run.currentCommandId, action, cause, evidence, now());
  }
  /** The activity and input observations are local to this backend. Compare them again *inside* the owner transaction. */
  decideRecovery<T>(snapshot: RelayRun, evidence: string, current: () => string, action: string, cause: string, apply: (run: RelayRun) => T): T {
    return this.store.db.transaction(() => {
      const run = this.run(snapshot.id);
      if (!run || run.pauseRequested || this.owner(run.lockKey) !== run.id || json(run) !== json(snapshot) || current() !== evidence)
        throw new AppError('HANDOFF_CHANGED', 'New input, activity or a changed assignment invalidated this handoff. Inspect it again.', 409);
      this.audit(run, action, cause, evidence);
      delete run.recovery;
      this.saveRun(run);
      return apply(run);
    }).immediate();
  }
  reportRecovery(snapshot: RelayRun, report: Omit<NonNullable<RelayRun['recovery']>, 'revision'>): void {
    this.store.db.transaction(() => {
      const run = this.run(snapshot.id);
      if (!run || run.pauseRequested || this.owner(run.lockKey) !== run.id || json(run) !== json(snapshot)) return;
      if (run.recovery && hash({ ...run.recovery, revision: undefined }) === hash(report)) return;
      if (report.state === 'confirm') this.audit(run, 'prompt', this.cause(run), hash([report.result, report.next, run.interaction?.requests, run.interaction?.keyboardIds]));
      run.recovery = { ...report, revision: randomUUID() };
      this.saveRun(run);
    }).immediate();
  }
  releaseUnusedInput(id: string) {
    const run = this.run(id)!;
    if (!run.interaction?.active || run.interaction.fault || run.pauseRequested || run.interaction.disposition) return;
    run.interaction = { revision: run.interaction.revision, active: false, fault: false };
    this.saveRun(run);
  }
  /** Classify all durable owners before any asynchronous recovery. Only a transport receipt can resolve a claim. */
  recover(): string[] {
    const ids = ownedRunIds(this.store.db);
    for (const id of ids) this.store.db.transaction(() => {
      const run = this.run(id);
      if (!run || this.owner(run.lockKey) !== id) return;
      let issue: string | undefined;
      if (!this.execution(run.currentCommandId) || this.assignedIds(run).some(command => !this.execution(command)))
        issue = 'A saved assignment is missing. Inspect the checkout before taking control.';
      if (run.implementation?.setup === 'applying') {
        run.implementation.setup = 'uncertain';
        issue = 'Branch setup was interrupted. Inspect the checkout before proceeding.';
      }
      for (const turn of this.executionsFor(run)) {
        if (turn.status === 'dispatching' || turn.status === 'delivered') {
          const actor = run.participants.find(p => p.id === turn.agentId);
          if (actor && this.deliveredTo(turn, actor)) {
            if (turn.status === 'delivered') continue;
            turn.status = 'delivered';
          } else { turn.status = 'uncertain'; issue = 'Delivery may have occurred before restart. Inspect the terminal. The command will not be replayed.'; }
          this.saveExecution(turn);
        }
      }
      if (run.status === 'waiting' && run.autoContinue && run.planning && !run.planning.request.requireApproval &&
          planAgreed(run.planning) && run.planning.request.implementation.relay && run.planning.request.implementation.branch &&
          !this.execution(run.currentCommandId)?.completion?.cliPid)
        issue ??= 'Missing native process evidence at the automatic Plan transition. Inspect the assignments.';
      if (run.stage && run.status === 'running' && run.participants.some(p => !p.cliPid))
        issue ??= 'Stage relay paused on restart. Missing CLI generation evidence requires inspection.';
      if (issue && !run.pauseRequested && run.status !== 'paused') this.stop(run, issue, false, 'restart');
      else if (issue) this.saveRun(run);
      if (run.blockedHandoff) { run.blockedHandoff.revision = randomUUID(); this.saveRun(run); }
    }).immediate();
    return ids;
  }
}
