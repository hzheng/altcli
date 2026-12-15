import { AppError } from './errors.ts';
import { object, parseCommand, parseEvent, promptText, requestId, agentId } from './validation.ts';
import type { ActivityReset, DiscussionStart, HookEvent, RunAction, StageBinding, StartInput, WorkspaceReset } from '../contracts/workflow.ts';
import { sha } from './implementation-validation.ts';

export function parseDiscussion(value: unknown): DiscussionStart {
  const b = object(value);
  if (Object.keys(b).some(k => !['requestId','groupId','groupRevision','registrations','text','baseline','confirmReady'].includes(k)) ||
    !Number.isSafeInteger(b.groupRevision) || Number(b.groupRevision) < 1 || b.confirmReady !== true)
    throw new AppError('INVALID_DISCUSSION', 'Confirm the current group and readiness. Discuss accepts only text.');
  const baseline = object(b.baseline);
  if (Object.keys(baseline).sort().join(',') !== 'branch,head' || (baseline.branch !== null && (typeof baseline.branch !== 'string' || !baseline.branch)))
    throw new AppError('INVALID_DISCUSSION', 'Confirm the displayed branch and commit.');
  const registrations = Object.fromEntries(Object.entries(object(b.registrations)).map(([id, generation]) => [agentId(id), requestId(generation)]));
  if (![1, 2].includes(Object.keys(registrations).length)) throw new AppError('INVALID_DISCUSSION', 'Choose one or two agents.');
  return { requestId: requestId(b.requestId), groupId: agentId(b.groupId), groupRevision: Number(b.groupRevision), registrations,
    text: promptText(b.text), baseline: { branch: baseline.branch, head: sha(baseline.head) }, confirmReady: true };
}

export function parseStart(value: unknown): StartInput {
  const { pairId, groupRevision, autoContinue, turnLimit, stage, registrations, ...command } = object(value);
  if (groupRevision !== undefined && (!pairId || !registrations || !Number.isSafeInteger(groupRevision) || Number(groupRevision) < 1)) throw new AppError('INVALID_BODY', 'Confirm the selected group revision and registrations.');
  if (autoContinue !== undefined && typeof autoContinue !== 'boolean') throw new AppError('INVALID_BODY', 'autoContinue must be a boolean.');
  if (turnLimit !== undefined && (!Number.isInteger(turnLimit) || (turnLimit as number) < 1 || (turnLimit as number) > 200)) throw new AppError('INVALID_BODY', 'turnLimit must be an integer from 1 to 200.');
  const confirmed = registrations === undefined ? undefined : Object.fromEntries(Object.entries(object(registrations)).map(([id, generation]) => [agentId(id), requestId(generation)]));
  if (confirmed && (Object.keys(confirmed).length < 1 || Object.keys(confirmed).length > 2)) throw new AppError('INVALID_BODY', 'Confirm the exact selected registrations.');
  return { ...parseCommand(command), ...(pairId !== undefined ? { pairId: agentId(pairId) } : {}),
    ...(autoContinue !== undefined ? { autoContinue } : {}), ...(turnLimit !== undefined ? { turnLimit: turnLimit as number } : {}),
    ...(groupRevision !== undefined ? { groupRevision: Number(groupRevision) } : {}), ...(stage !== undefined ? { stage: parseStage(stage) } : {}), ...(confirmed ? { registrations: confirmed } : {}) };
}
/** The branch and full commit a Stage relay start was confirmed on. */
function parseStage(value: unknown): StageBinding {
  const stage = object(value);
  if (Object.keys(stage).sort().join(',') !== 'branch,head' || typeof stage.branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,150}$/.test(stage.branch)) {
    throw new AppError('INVALID_BODY', 'stage must name the displayed branch and its full commit.');
  }
  return { branch: stage.branch, head: sha(stage.head) };
}
export function parseHook(value: unknown): HookEvent {
  const { commandId, sourceTurnId, identity, backgroundState, backgroundSummary, completionSequence, reporterPid, cliPid, startedAt, event, startSource, endReason, spool, ...rest } = object(value);
  if (!['session_started', 'session_ended', 'turn_started', 'turn_complete', 'turn_interrupted', 'outcome'].includes(String(event))) throw new AppError('INVALID_EVENT', 'Unknown lifecycle event.');
  if ((event === 'session_started'||event==='session_ended') && (commandId !== undefined || sourceTurnId !== undefined)) throw new AppError('INVALID_EVENT', 'Session startup cannot certify a command or turn.');
  if(endReason!==undefined && (event!=='session_ended'||!['clear','resume','logout','prompt_input_exit','other','unknown'].includes(String(endReason))))throw new AppError('INVALID_EVENT','Invalid session end reason.');
  if (startSource !== undefined && (event !== 'session_started' || !['startup','resume','clear','compact','fork'].includes(String(startSource)))) throw new AppError('INVALID_EVENT','Invalid session start source.');
  if (spool !== undefined) {
    const ref=object(spool);
    if(Object.keys(ref).sort().join(',')!=='key,seq' || typeof ref.key!=='string' || !/^[0-9a-f]{64}$/.test(ref.key) || !Number.isSafeInteger(ref.seq) || Number(ref.seq)<1) throw new AppError('INVALID_EVENT','Invalid observation cursor.');
  }
  const legacy = parseEvent({ ...rest, event: event === 'session_started' || event==='session_ended' || event === 'turn_started' || event === 'turn_interrupted' ? 'turn_complete' : event });
  if (event === 'turn_interrupted' && (legacy.source !== 'codex' || !sourceTurnId || !identity || !cliPid || !startedAt || !legacy.sessionId || legacy.settled === true || legacy.outcome)) throw new AppError('INVALID_EVENT', 'Interruption requires exact Codex turn evidence and cannot certify completion.');
  if (sourceTurnId !== undefined && (typeof sourceTurnId !== 'string' || !/^[A-Za-z0-9:_-]{1,200}$/.test(sourceTurnId))) throw new AppError('INVALID_EVENT', 'Invalid source turn identity.');
  if (backgroundState !== undefined && !['clear', 'active', 'unknown'].includes(String(backgroundState))) throw new AppError('INVALID_EVENT', 'Invalid background state.');
  if (completionSequence !== undefined && (event !== 'turn_complete' || legacy.source !== 'claude' || !Number.isSafeInteger(completionSequence) || (completionSequence as number) < 1)) throw new AppError('INVALID_EVENT', 'Invalid completion sequence.');
  if (backgroundSummary !== undefined) {
    const summary = object(backgroundSummary);
    if (Object.keys(summary).sort().join(',') !== 'crons,taskTypes,tasks' ||
      [summary.tasks, summary.crons].some(n => n !== null && (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 100000)) ||
      !Array.isArray(summary.taskTypes) || summary.taskTypes.length > 5 || new Set(summary.taskTypes).size !== summary.taskTypes.length ||
      summary.taskTypes.some(t => !['local_bash', 'local_agent', 'remote_agent', 'in_process_teammate', 'unknown'].includes(t))) throw new AppError('INVALID_EVENT', 'Invalid background summary.');
  }
  if (reporterPid !== undefined && (typeof reporterPid !== 'string' || !/^\d{1,10}$/.test(reporterPid))) throw new AppError('INVALID_EVENT', 'Invalid reporter process id.');
  if (cliPid !== undefined && (typeof cliPid !== 'string' || !/^\d{1,10}$/.test(cliPid))) throw new AppError('INVALID_EVENT', 'Invalid CLI process id.');
  if (startedAt !== undefined && (typeof startedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(startedAt) || !Number.isFinite(Date.parse(startedAt)))) throw new AppError('INVALID_EVENT', 'Invalid activity start time.');
  let pane;
  if (identity !== undefined) {
    const fields = object(identity);
    if (Object.keys(fields).sort().join(',') !== 'paneId,panePid,serverPid,serverStarted,socketPath') throw new AppError('INVALID_EVENT', 'Invalid pane identity fields.');
    for (const key of ['panePid', 'serverPid', 'serverStarted']) if (typeof fields[key] !== 'string' || !/^\d+$/.test(fields[key])) throw new AppError('INVALID_EVENT', 'Invalid process identity.');
    if (fields.paneId !== legacy.paneId || fields.socketPath !== legacy.socketPath) throw new AppError('INVALID_EVENT', 'Pane identity does not match the event envelope.');
    pane = fields as unknown as NonNullable<HookEvent['identity']>;
  }
  return { ...legacy, ...(endReason?{endReason:endReason as HookEvent['endReason']}:{}), ...(spool ? {spool:spool as HookEvent['spool']} : {}), ...(startSource ? {startSource:startSource as HookEvent['startSource']} : {}), event: event as HookEvent['event'],
    ...(commandId !== undefined ? { commandId: requestId(commandId) } : {}),
    ...(sourceTurnId !== undefined ? { sourceTurnId: sourceTurnId as string } : {}),
    ...(pane ? { identity: pane } : {}), ...(backgroundState !== undefined ? { backgroundState: backgroundState as HookEvent['backgroundState'] } : {}),
    ...(backgroundSummary !== undefined ? { backgroundSummary: backgroundSummary as HookEvent['backgroundSummary'] } : {}),
    ...(completionSequence !== undefined ? { completionSequence: completionSequence as number } : {}),
    ...(reporterPid !== undefined ? { reporterPid: reporterPid as string } : {}), ...(cliPid !== undefined ? { cliPid: cliPid as string } : {}), ...(startedAt !== undefined ? { startedAt: startedAt as string } : {}) };
}
export function parseRunAction(value: unknown): RunAction {
  const body = object(value);
  if (Object.keys(body).some((k) => !['runId', 'action', 'confirmReady', 'expectedCommandId', 'expectedRevision'].includes(k))) throw new AppError('UNKNOWN_FIELD', 'Unknown field.');
  if (typeof body.action !== 'string' || !['pause','takeover','continue','recheck','resume','inspect'].includes(body.action)) throw new AppError('INVALID_ACTION', 'Unknown run action.');
  if (body.action !== 'pause' && body.confirmReady !== true) throw new AppError('READINESS_REQUIRED', 'Inspect every participant and stop all writers before changing ownership.');
  return { runId: requestId(body.runId), action: body.action as RunAction['action'], ...(body.confirmReady === true ? { confirmReady: true } : {}),
    ...(['continue', 'recheck', 'resume', 'inspect'].includes(body.action) || (body.action === 'takeover' && body.expectedCommandId !== undefined) ? { expectedCommandId: requestId(body.expectedCommandId) } : {}),
    ...(['recheck','resume','inspect'].includes(body.action) ? { expectedRevision: requestId(body.expectedRevision) } : {}) };
}
export function parseWorkspaceReset(value: unknown): WorkspaceReset {
  const body = object(value);
  if (Object.keys(body).some((k) => !['repository', 'confirmReady'].includes(k))) throw new AppError('UNKNOWN_FIELD', 'Unknown field.');
  if (typeof body.repository !== 'string' || !body.repository.startsWith('/')) throw new AppError('INVALID_REPOSITORY', 'Repository must be an absolute path.');
  if (body.confirmReady !== true) throw new AppError('READINESS_REQUIRED', 'Confirm that this workspace has no run in progress before forgetting its agents and groups.');
  return { repository: body.repository, confirmReady: true };
}
export function parseActivityReset(value: unknown): ActivityReset {
  const body = object(value);
  if (Object.keys(body).some((k) => !['agentId', 'registrationId', 'expectedUpdatedAt', 'confirmReady'].includes(k))) throw new AppError('UNKNOWN_FIELD', 'Unknown field.');
  if (body.confirmReady !== true) throw new AppError('READINESS_REQUIRED', 'Inspect the terminal and confirm an empty prompt with no background writers.');
  if (body.expectedUpdatedAt !== null && (typeof body.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(body.expectedUpdatedAt)))) throw new AppError('INVALID_BODY', 'Expected activity timestamp is required.');
  return { agentId: agentId(body.agentId), registrationId: requestId(body.registrationId), expectedUpdatedAt: body.expectedUpdatedAt as string | null, confirmReady: true };
}
