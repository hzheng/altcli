import { AttentionService } from '../src/server/attention/service.ts';
import { NoticeService } from '../src/server/notices.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextKey } from '../../hooks/protocol.mjs';
import { Store, STORE_SCHEMA } from '../src/server/store.ts';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { importAgentJournal, newAgent, saveAgent } from '../src/server/agent-records.ts';
import { finish, reserve, streamKey } from '../src/server/observation-spool.mjs';
import { MockAdapter, mockSessions } from '../src/server/adapters/mock.ts';
import { loadConfig } from '../src/server/config.ts';
import { resolveWorktree } from '../src/server/worktree.ts';
import { paneProcesses } from '../src/server/processes.ts';
import { planHash, validatePlanPaths } from '../src/server/planning-documents.ts';
import { assertIdentity } from '../src/core/policy.ts';
import type { SessionRegistration } from '../src/contracts/api.ts';
import { consumePlan, newPlanning, planAgreed } from '../src/server/planning-state.ts';
import { parseDiscussion } from '../src/core/workflow-validation.ts';
import { parsePlan, parsePlanDecision } from '../src/core/planning-validation.ts';
import type { CommitAssignment, Group } from '../src/contracts/implementation.ts';
import type { LaunchBatch } from '../src/contracts/launches.ts';
import type { PlanDecision, PlanResult, PlanStart, PlanningAssignment } from '../src/contracts/planning.ts';
import type { HookEvent, ManagedSession } from '../src/contracts/workflow.ts';
import { acquireKeyboard } from './lib/keyboard.ts';
import { recordManagedPanes } from './lib/managed-launch.ts';
import { png, upload } from './lib/images.ts';

// Real disposable Git/SQLite/files, fake terminal delivery and correlated lifecycle evidence.
let directory: string; let root: string; let store: Store; let adapter: MockAdapter; let plane: ControlPlane; let group: Group; let sent: string[];
const config = () => loadConfig({ ALTCLI_ADAPTER: 'mock', ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'metadata') });
function git(...args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
beforeEach(async () => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'altcli-planning-'))); root = join(directory, 'repo'); mkdirSync(root);
  git('init', '-b', 'main'); writeFileSync(join(root, 'app.txt'), 'baseline\n'); git('add', 'app.txt'); git('commit', '-m', 'baseline'); // no ignore rule: plans stay out of the checkout
  git('switch', '-c', 'task/fixture'); // main is the integration branch: a starting point, never the implementation branch
  store = new Store(join(directory, 'metadata')); adapter = new MockAdapter(); sent = [];
  const inspect = adapter.inspect.bind(adapter); adapter.inspect = async (id) => ({ ...await inspect(id), cwd: root });
  const listPanes = adapter.listPanes.bind(adapter); adapter.listPanes = async () => Promise.all((await listPanes()).map(async (pane) => ({ ...pane, ...await adapter.inspect(pane.identity.paneId) })));
  adapter.send = async (_session, text) => { sent.push(text); };
  const worktree = await resolveWorktree(root);
  for (const [i, session] of mockSessions().entries()) {
    const cliPid = String(100 + i); adapter.foregrounds.set(session.id, cliPid);
    store.saveSession({ ...session, repository: root, cwd: root, worktree, cliPid, registrationId: randomUUID() } as ManagedSession);
  }
  plane = new ControlPlane(new Controller(config(), store, adapter)); group = await plane.createGroup({ name: 'Planners', members: ['codex', 'claude'] });
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
const run = (id: string) => plane.workflow.run(id)!;
const registrations = (selected: Group) => Object.fromEntries(selected.members.map((id) => [id, (store.sessions().find((s) => s.id === id) as ManagedSession).registrationId]));
function request(more: Partial<PlanStart> = {}): PlanStart {
  const selected = store.groups().find((g) => g.id === (more.groupId ?? group.id))!;
  const baseline = { branch: git('branch', '--show-current') || null, head: git('rev-parse', 'HEAD') };
  return { requestId: randomUUID(), groupId: selected.id, groupRevision: selected.revision, registrations: registrations(selected), text: 'Plan the requested feature', baseline,
    autoContinue: true, requireApproval: true, turnLimit: 20, implementation: { relay: 'commit', groupId: selected.id, groupRevision: selected.revision, registrations: registrations(selected), agentId: selected.members[0]!,
      policy: selected.members.length === 1 ? 'solo' : 'peer', handoff: selected.members.length > 1, branch: baseline }, confirmReady: true, ...more };
}
test('a CLI upgrade and a new Plan cannot own the same participant in either order', async () => {
  plane.config.launchEnabled = true;
  const cli = plane.cliInstallations;
  const preview = cli.preview('codex');
  const consent = {requestId:preview.requestId,digest:preview.digest,confirm:true};
  const first = await plane.submitPlan(request());
  assert.equal(first.status,'delivered');
  await assert.rejects(cli.confirm('codex',consent),/changed/i);
  await plane.action({action:'takeover',runId:first.id,confirmReady:true});
  const op = await cli.confirm('codex',consent);
  store.db.prepare("UPDATE cli_upgrades SET status='uncertain',value=? WHERE id=?").run(JSON.stringify({...op,status:'uncertain'}),preview.requestId);
  const next = request(), before = sent.length;
  await assert.rejects(plane.submitPlan(next),{code:'CLI_UPGRADE_ACTIVE'});
  await assert.rejects(plane.submitStandalone({requestId:randomUUID(),groupId:group.id,groupRevision:group.revision,registrations:registrations(group),
    policy:'peer',agentId:group.members[0]!,text:'Fixture',confirmReady:true}),{code:'CLI_UPGRADE_ACTIVE'});
  assert.equal(plane.workflow.run(next.requestId),undefined);
  assert.equal(sent.length,before);
});
function assignment(commandId: string): PlanningAssignment { return JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${commandId}.json`), 'utf8')); }
function publish(commandId: string, text = '# Plan\nImplement and verify the task.\n', fields: Partial<PlanResult> = {}) {
  const turn = plane.workflow.execution(commandId)!.planning!;
  const path = turn.identity.outputPath; mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text);
  const result: PlanResult = { identity: turn.identity, outcome: turn.identity.action === 'review' ? 'accept' : 'complete', outputHash: planHash(text), model: 'unknown', summary: 'Fixture planning result', reason: null, ...fields };
  writeFileSync(turn.resultPath, JSON.stringify(result)); return result;
}
function event(commandId: string, more: Partial<HookEvent> = {}): HookEvent {
  const turn = plane.workflow.execution(commandId)!; const member = run(turn.runId).participants.find((p) => p.id === turn.agentId)!;
  return { commandId, event: 'turn_complete', source: member.agentType, sourceTurnId: `turn-${commandId}`, sessionId: `session-${member.id}`, paneId: member.identity.paneId,
    socketPath: member.identity.socketPath, identity: member.identity, prompt: turn.wireText, backgroundState: 'clear', settled: true, ...more };
}
async function complete(commandId: string, more: Partial<HookEvent> = {}) {
  const input = event(commandId, more); if (input.source === 'claude') await plane.recordEvent({ ...input, event: 'turn_started' }); return plane.recordEvent(input);
}
function decision(id: string, more: Partial<PlanDecision> = {}): PlanDecision {
  const r = run(id); const p = r.planning!;
  return { runId: id, expectedCommandId: r.currentCommandId, expectedRevision: p.current!.revision, expectedHash: p.current!.hash,
    expectedBriefRevision: p.briefRevision, expectedPolicyRevision: p.policyRevision, action: 'approve', confirmReady: true, ...more };
}
async function finishPlan(id: string) {
  while (run(id).status === 'running' && !run(id).planning?.frozen) { const command = run(id).currentCommandId; publish(command); await complete(command); }
}
async function waitFor(check: () => boolean, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < deadline, 'timed out waiting for the controller'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
for (const autoContinue of [false, true]) for (const requireApproval of [false, true]) {
  test(`Plan → Stage preserves the captured text, first actor and budget (auto=${autoContinue}, approval=${requireApproval})`, async () => {
    plane.config.legacyEnabled = true;
    git('switch', 'main');
    const input = request({ autoContinue, requireApproval });
    input.implementation.relay = 'stage'; input.implementation.agentId = 'claude';
    const id = input.requestId;
    await plane.submitPlan(parsePlan(input));
    for (let i = 0; i < 4; i++) {
      const commandId = run(id).currentCommandId;
      publish(commandId, 'Verify every requirement.\n'.repeat(180)); await complete(commandId);
      if (!autoContinue && i > 0 && i < 3) await plane.action({ runId: id, action: 'continue', expectedCommandId: commandId, confirmReady: true });
    }
    if (!autoContinue || requireApproval) {
      assert.equal(run(id).status, 'waiting'); assert.equal(sent.length, 4);
      await plane.decidePlan(decision(id));
    }
    const work = run(id); const frozen = work.planning!.frozen!;
    assert.deepEqual(work.stage, input.baseline); assert.equal(work.implementation, undefined);
    assert.equal(frozen.implementation.relay, 'stage'); assert.equal(frozen.implementation.agentId, 'claude');
    assert.equal(frozen.authority, autoContinue && !requireApproval ? 'automatic' : 'human');
    assert.equal(work.automaticTurns, autoContinue ? requireApproval ? 3 : 4 : 0);
    const worker = work.currentCommandId; assert.equal(plane.workflow.execution(worker)!.agentId, 'claude');
    assert.equal(assignment(worker).brief, frozen.brief); assert.deepEqual(assignment(worker).plan, frozen.plan);
    appendFileSync(join(root, 'app.txt'), 'proposed change\n'); await complete(worker);
    const reviewer = run(id).currentCommandId;
    assert.equal(plane.workflow.execution(reviewer)!.agentId, 'codex'); assert.match(sent.at(-1)!, /^relay: /);
    assert.deepEqual(assignment(reviewer).plan, frozen.plan); assert.equal(assignment(reviewer).brief, input.text);
    await complete(reviewer, { outcome: 'accept_without_improvement' });
    assert.equal(run(id).status, 'completed'); assert.equal(git('rev-parse', 'HEAD'), input.baseline.head);
  });
}
test('a deferred handoff waits and competing Stage and Commit decisions freeze exactly one choice', async () => {
  plane.config.legacyEnabled = true;
  const input = request({ requireApproval: false }); input.implementation.relay = null;
  const id = input.requestId; await plane.submitPlan(input); await finishPlan(id);
  assert.equal(run(id).status, 'waiting'); await assert.rejects(plane.decidePlan(decision(id)), /Confirm Stage or Commit/);
  const choices = [decision(id, { relay: 'stage' }), decision(id, { relay: 'commit' })];
  const results = await Promise.allSettled(choices.map(choice => plane.decidePlan(parsePlanDecision(choice))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = choices[results.findIndex(r => r.status === 'fulfilled')]!;
  assert.equal(run(id).planning!.frozen!.implementation.relay, winner.relay);
  await plane.decidePlan(winner); assert.equal(sent.length, 5);
});
test('Plan → Stage refuses images, new branch setup, changed host settings and relay substitution', async () => {
  plane.config.legacyEnabled = true;
  const input = request(); input.implementation.relay = 'stage';
  assert.throws(() => parsePlan({ ...input, attachments: [randomUUID()] }), /text-only/);
  input.implementation.branch = { ...input.baseline, newBranch: 'task/no-switch' };
  await assert.rejects(plane.submitPlan(input), /without branch setup/);
  input.implementation.branch = input.baseline; await plane.submitPlan(input); await finishPlan(input.requestId);
  plane.config.legacyEnabled = false;
  await assert.rejects(plane.decidePlan(decision(input.requestId)), /disabled/);
  await assert.rejects(plane.decidePlan(decision(input.requestId, { relay: 'commit' })), /cannot be replaced/);
  assert.equal(run(input.requestId).planning!.frozen, null); assert.equal(sent.length, 4);
});
test('Plan → Stage checks HEAD before approval and preserves ownership if the captured plan changes during work', async () => {
  plane.config.legacyEnabled = true;
  const input = request(); input.implementation.relay = 'stage';
  const id = input.requestId;
  await plane.submitPlan(input); await finishPlan(id);
  git('switch', 'main');
  await assert.rejects(plane.decidePlan(decision(id)), /branch|baseline/i);
  assert.equal(run(id).planning!.frozen, null); assert.equal(sent.length, 4);
  git('switch', input.baseline.branch!);
  await plane.decidePlan(decision(id));
  appendFileSync(run(id).planning!.planPath, 'Unapproved change.');
  appendFileSync(join(root, 'app.txt'), 'Proposed change.');
  await complete(run(id).currentCommandId);
  assert.equal(run(id).status, 'paused'); assert.equal(plane.workflow.owner(run(id).lockKey), id);
  assert.match(run(id).reason, /approved plan documents could not be verified/);
  assert.equal(sent.length, 5);
});
test('Panel order starts the requested planner without changing the group or first implementer', async () => {
  const input = parsePlan(request({ firstPlannerId: 'claude' }));
  await assert.rejects(plane.submitPlan({ ...input, firstPlannerId: 'other' }), /first planner/);
  await plane.submitPlan(input);
  const plan = run(input.requestId).planning!;
  assert.equal(plane.workflow.execution(input.requestId)!.agentId, 'claude');
  assert.deepEqual(plan.required, ['claude', 'codex']);
  assert.deepEqual(plan.group.members, group.members);
  assert.equal(plan.request.implementation.agentId, 'codex');
});
function discussion() {
  const { requestId, groupId, groupRevision, registrations, baseline, confirmReady } = request();
  return parseDiscussion({ requestId, groupId, groupRevision, registrations, baseline, confirmReady, text: 'Which approach?' });
}
function answer(commandId: string, text: string) {
  const a = assignment(commandId);
  writeFileSync(a.resultPath, JSON.stringify({ identity: a.identity, text }));
}
for (const phase of ['Discuss', 'Plan'] as const) test(`${phase} updates address only live independent turns, preserve both results and hold continuation`, async () => {
  recoveryPanes();
  const id = phase === 'Discuss' ? (await plane.submitDiscussion(discussion())).id : (await plane.submitPlan(request())).id;
  const [first, second] = plane.workflow.activeExecutions();
  const update = (commandId: string, expectedRevision: number) => {
    const t = plane.workflow.execution(commandId)!;
    return { requestId: randomUUID(), runId: id, commandId, agentId: t.agentId, registrationId: registrations(group)[t.agentId]!,
      sessionId: `session-${t.agentId}`, sourceTurnId: `turn-${commandId}`, expectedRevision, purpose: 'detail', text: 'Compare memory usage.', confirmPresent: true } as const;
  };
  const a = first!.commandId, b = second!.commandId;
  const input = { ...update(b, 0), text: '1\tCompare memory usage.\r\n2\tCompare speed.' };
  await assert.rejects(plane.submitInteraction(input), /assignment or input revision/);
  for (const commandId of [a, b]) await plane.recordEvent(event(commandId, { ...nativeTurn(commandId), event: 'turn_started' }));
  await assert.rejects(plane.submitInteraction({ ...input, sourceTurnId: `turn-${a}` }), /assignment or input revision/);
  await assert.rejects(plane.submitInteraction({ ...input, text: 'unsafe\u001b[2J' }), /control characters/);
  await assert.rejects(plane.submitInteraction({ ...input, text: 'a\t' + 'b'.repeat(1999) }), /2,000/);
  assert.equal((await plane.submitInteraction(input)).status, 'delivered');
  assert.equal((await plane.submitInteraction(input)).status, 'delivered');
  await assert.rejects(plane.submitInteraction(update(a, 0)), /assignment or input revision/);
  assert.equal((await plane.submitInteraction(update(a, 1))).status, 'delivered');
  const finish = async (commandId: string) => {
    if (phase === 'Discuss') answer(commandId, 'Independent answer'); else publish(commandId);
    await complete(commandId, nativeTurn(commandId));
  };
  await finish(b);
  assert.equal(run(id).status, 'running');
  await assert.rejects(plane.submitInteraction(update(b, 2)), /assignment or input revision/);
  assert.equal((await plane.submitInteraction(update(a, 2))).status, 'delivered');
  await finish(a);
  assert.equal(run(id).status, 'paused'); assert.equal(plane.workflow.owner(run(id).lockKey), id);
  assert.deepEqual(sent.slice(2), ['1 Compare memory usage.\n2 Compare speed.', 'Compare memory usage.', 'Compare memory usage.']);
  if (phase === 'Discuss') {
    assert.equal(run(id).discussion!.answers.length, 2);
    assert.equal(run(id).interaction?.disposition, 'complete');
    assert.equal(run(id).recovery?.state, 'confirm', run(id).recovery?.detail);
    await plane.action({ runId: id, action: 'resume', confirmReady: true, expectedCommandId: a, expectedRevision: run(id).recovery!.revision });
    assert.equal(run(id).status, 'completed');
    assert.equal(plane.workflow.owner(run(id).lockKey), null);
  } else {
    assert.equal(run(id).planning!.next?.action, 'synthesize');
    assert.equal(run(id).interaction?.disposition, 'plan');
  }
});
test('Discuss accepts one agent on a detached checkout and rejects a conflicting request ID', async () => {
  git('switch', '--detach', 'HEAD');
  plane.removeGroup(group.id);
  group = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  const input = discussion();
  await plane.submitDiscussion(input);
  await assert.rejects(plane.submitDiscussion({ ...input, text: 'Different question' }), /another command/);
  answer(input.requestId, 'One answer'); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 1);
  assert.equal(run(input.requestId).discussion!.answers[0]!.text, 'One answer');
});
test('Discuss can ask only the second member without changing the group or accepting stale selections', async () => {
  const input = discussion();
  await assert.rejects(plane.submitDiscussion({ ...input, registrations: { other: randomUUID() } }), /current .*group/);
  await assert.rejects(plane.submitDiscussion({ ...input, registrations: { claude: randomUUID() } }), /registered instance/);
  await assert.rejects(plane.submitDiscussion({ ...input, groupRevision: input.groupRevision + 1 }), /group changed/);
  await plane.submitDiscussion({ ...input, registrations: { claude: input.registrations.claude! } });
  assert.deepEqual(run(input.requestId).participants.map(p => p.id), ['claude']);
  assert.deepEqual(run(input.requestId).discussion!.group.members, group.members);
  answer(input.requestId, 'Only me'); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 1);
});
test('Discuss reserves one checkout, withholds peer answers, deduplicates completion and stops without a successor', async () => {
  const input = discussion(); const id = input.requestId;
  await plane.submitDiscussion(input); await plane.submitDiscussion(input);
  assert.throws(() => parseDiscussion({ ...input, attachments: [] }));
  await assert.rejects(plane.submitDiscussion(discussion()), /owner/);
  assert.equal(sent.length, 2, 'both agents receive the brief before either answers');
  assert.deepEqual(plane.workflow.activeExecutions().map(t => [t.agentId, t.status, t.continuation]), [
    ['codex', 'delivered', false], ['claude', 'delivered', false]]);
  assert.equal(assignment(id).brief, input.text); answer(id, 'private first answer');
  await Promise.all([complete(id), complete(id)]);
  const other = run(id).currentCommandId; assert.notEqual(other, id);
  assert.equal(assignment(other).brief, input.text); assert.ok(!JSON.stringify(assignment(other)).includes('private first answer'));
  assert.equal(run(id).discussion!.answers.length, 1); answer(other, 'second answer');
  await complete(other); await complete(id);
  const result = run(id);
  assert.equal(result.status, 'completed'); assert.equal(sent.length, 2);
  assert.deepEqual(result.discussion!.answers.map(a => [a.agentId, a.sourceTurnId, a.text]), [
    ['codex', `turn-${id}`, 'private first answer'], ['claude', `turn-${other}`, 'second answer']]);
  assert.equal(plane.workflow.owner(result.lockKey), null);
});
test('Ctrl+C refused at its final check leaves Discuss unheld, so both answers still complete it', async () => {
  const input = discussion(); const id = input.requestId;
  await plane.submitDiscussion(input);
  const state = await plane.state(), session = state.sessions.find(s => s.id === 'codex')!;
  const inspect = adapter.inspect.bind(adapter), frame = plane.authority.frame.bind(plane.authority);
  let admitted = false, presses = 0;
  adapter.inspect = async pane => { const p = await inspect(pane); return admitted && pane === '%0' ? { ...p, inMode: true } : p; };
  plane.authority.frame = (...args) => { if (args[4] === 'admitted') admitted = true; return frame(...args); };
  adapter.press = async () => { presses++; };
  await assert.rejects(plane.interrupt({ requestId: randomUUID(), agentId: 'codex', registrationId: session.registrationId, expectedCommandId: id,
    expectedActivityUpdatedAt: state.activities?.find(a => a.agentId === 'codex')?.updatedAt ?? null, clientInstanceId: randomUUID(), confirmInterrupt: true }), /copy mode/);
  adapter.inspect = inspect; plane.authority.frame = frame;
  assert.equal(presses, 0); assert.equal(run(id).status, 'running'); assert.equal(run(id).interaction?.fault ?? false, false);
  await waitFor(() => plane.authority.pending().length === 0);
  answer(id, 'first answer'); await complete(id);
  const other = run(id).currentCommandId; answer(other, 'second answer'); await complete(other);
  assert.equal(run(id).status, 'completed'); assert.equal(run(id).discussion!.answers.length, 2);
});
test('Discuss correlates reversed and overlapping completions, including duplicate Claude acknowledgments', async () => {
  for (const overlap of [false, true]) {
    const input = discussion(); const id = input.requestId;
    await plane.submitDiscussion(input);
    const other = run(id).discussion!.turns![1]!.commandId;
    await plane.recordEvent(event(other, { event: 'turn_started' }));
    assert.equal(run(id).status, 'running');
    answer(other, 'Claude result'); answer(id, 'Codex result');
    if (overlap) await Promise.all([complete(other), complete(id), complete(other)]);
    else {
      await complete(other);
      assert.equal(run(id).currentCommandId, id);
      assert.deepEqual(run(id).discussion!.answers.map(a => a.text), ['Claude result']);
      assert.equal(plane.workflow.owner(run(id).lockKey), id);
      await complete(id);
    }
    assert.equal(run(id).status, 'completed');
    assert.deepEqual(run(id).discussion!.answers.map(a => [a.commandId, a.text]), [[id, 'Codex result'], [other, 'Claude result']]);
  }
  assert.equal(sent.length, 4);
});
test('Discuss retains a failed early answer buffered during delivery and waits for the other agent', async () => {
  const input = discussion(); const id = input.requestId;
  const replacements: boolean[] = [];
  adapter.send = async (session, text, options) => {
    sent.push(text); replacements.push(options?.replaceDraft === true);
    if (session.id === 'codex') await complete(id);
  };
  await plane.submitDiscussion(input);
  assert.deepEqual(replacements, [false, false]); assert.equal(run(id).status, 'running');
  const other = run(id).discussion!.turns![1]!.commandId;
  answer(other, 'Other result'); await complete(other);
  assert.equal(run(id).status, 'paused'); assert.equal(plane.workflow.owner(run(id).lockKey), id);
  assert.deepEqual(run(id).discussion!.answers.map(a => a.text), ['Other result']);
});
test('Discuss tracks a peer delivery in flight and retains uncertainty after the first agent answers', async () => {
  const input = discussion(); const id = input.requestId;
  let held = false;
  adapter.send = async (session, text) => {
    sent.push(text);
    if (session.id === 'claude') {
      try { plane.workflow.takeover(id); } catch (error) { held = /in-flight/.test(String(error)); }
      throw Error('delivery lost');
    }
  };
  await plane.submitDiscussion(input);
  const other = run(id).discussion!.turns![1]!.commandId;
  assert.ok(held); assert.equal(plane.workflow.execution(other)!.status, 'uncertain');
  assert.equal(run(id).status, 'running');
  answer(id, 'First result'); await complete(id); await plane.submitDiscussion(input);
  assert.equal(run(id).status, 'paused'); assert.equal(plane.workflow.owner(run(id).lockKey), id);
  assert.equal(run(id).discussion!.answers.length, 1); assert.equal(sent.length, 2);
});
for (const fault of ['same-commit branch switch','missing answer','dirty checkout','unknown activity','restart','wrong identity']) {
  test(`Discuss retains ownership without replay on ${fault}`, async () => {
    const input = discussion(); const id = input.requestId;
    await plane.submitDiscussion(input);
    const other = run(id).discussion!.turns![1]!.commandId;
    answer(other, 'peer answer');
    if (fault !== 'missing answer') answer(id, 'first answer');
    if (fault === 'wrong identity') writeFileSync(assignment(id).resultPath, JSON.stringify({ identity: { commandId: randomUUID() }, text: 'other' }));
    if (fault === 'same-commit branch switch') git('switch', 'main');
    if (fault === 'dirty checkout') appendFileSync(join(root, 'app.txt'), 'unexpected edit');
    if (fault === 'restart') {
      plane = new ControlPlane(new Controller(config(), store, adapter)); await plane.recovered;
      assert.equal(run(id).status, 'running'); assert.equal(run(id).discussion!.answers.length, 0);
      await complete(id, { cliPid: '100', startedAt: '2026-12-13T10:00:00.000Z' });
      assert.equal(plane.workflow.owner(run(id).lockKey), id);
      await complete(other, { cliPid: '101', startedAt: '2026-12-13T10:00:01.000Z' });
      assert.equal(run(id).status, 'completed'); assert.equal(sent.length, 2);
      assert.equal(plane.workflow.owner(run(id).lockKey), null);
      assert.deepEqual(run(id).discussion!.answers.map(a => a.text), ['first answer', 'peer answer']);
      return;
    }
    if (fault === 'unknown activity') adapter.processes = async () => { throw Error('unavailable'); };
    await complete(id, fault === 'unknown activity' ? { backgroundState: 'unknown' } : {});
    assert.equal(run(id).status, 'running'); assert.ok(run(id).discussion!.turns![0]!.error);
    assert.equal(run(id).discussion!.answers.length, 0);
    assert.equal(plane.workflow.owner(run(id).lockKey), id);
    await complete(other); await plane.submitDiscussion(input);
    assert.equal(run(id).status, 'paused'); assert.equal(sent.length, 2);
    assert.equal(plane.workflow.owner(run(id).lockKey), id);
    assert.deepEqual(run(id).discussion!.answers.map(a => a.text),
      fault === 'same-commit branch switch' || fault === 'dirty checkout' ? [] : ['peer answer']);
  });
}

test('both initial planners need empty prompts and only synthesis can replace an unsent prompt', async () => {
  const replacements: boolean[] = [];
  adapter.send = async (_session, _text, options) => { replacements.push(options?.replaceDraft === true); };
  const input = request();
  await plane.submitPlan(input);
  assert.deepEqual(replacements, [false, false]);
  publish(input.requestId); await complete(input.requestId);
  const peer = run(input.requestId).currentCommandId;
  publish(peer); await complete(peer);
  assert.deepEqual(replacements, [false, false, true]);
});

test('Claude Plan-to-Implementation acknowledges Stop before dispatch and waits for every reporting hook to exit', async () => {
  const input = request({ requireApproval: false }); input.implementation.agentId = 'claude';
  await plane.submitPlan(input);
  for (let i = 0; i < 3; i++) { const id = run(input.requestId).currentCommandId; publish(id); await complete(id); }
  const final = run(input.requestId).currentCommandId;
  assert.equal(plane.workflow.execution(final)!.agentId, 'claude');
  publish(final); await plane.recordEvent(event(final, { event: 'turn_started' }));
  let hookRunning = true;
  adapter.trees.set('claude', [{ pid: '900', command: 'node' }, { pid: '901', command: 'node' }]);
  adapter.send = async (_session, text) => {
    sent.push(text);
    // Claude can reuse the prior prompt_id if the next prompt arrives while its synchronous Stop is still running.
    const next = run(input.requestId).currentCommandId;
    await plane.recordEvent(event(next, { event: 'turn_started', ...(hookRunning ? { sourceTurnId: `turn-${final}` } : {}) }));
  };
  const stop = event(final, { reporterPid: '900', completionSequence: 1 });
  const receipt = await plane.recordEvent(stop);
  assert.equal(receipt.completion, 'finished');
  assert.equal(sent.length, 4, 'the Stop response must not wait for delivery back into the same CLI');
  await plane.recordEvent({ ...stop, reporterPid: '901' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(sent.length, 4, 'a live reporting hook must hold continuation');
  adapter.trees.set('claude', [{ pid: '901', command: 'node' }]);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(sent.length, 4, 'a second identical Stop reporter must also exit');
  hookRunning = false; adapter.trees.set('claude', []);
  await waitFor(() => sent.length === 5 && plane.workflow.execution(run(input.requestId).currentCommandId)!.status === 'delivered');
  assert.equal(run(input.requestId).status, 'running');
  assert.equal(run(input.requestId).implementation!.turn, 1);
  assert.equal(plane.workflow.execution(run(input.requestId).currentCommandId)!.sourceTurnId, `turn-${run(input.requestId).currentCommandId}`);
  await plane.recordEvent(stop); assert.equal(sent.length, 5, 'late duplicate does not send again');
});
test('a Claude completion buffered during delivery also waits for the reporting hook before a solo implementation', async () => {
  plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo Claude', members: ['claude'] });
  const input = request({ requireApproval: false });
  adapter.trees.set('claude', [{ pid: '900', command: 'node' }]);
  adapter.send = async (_session, text) => {
    sent.push(text);
    if (sent.length !== 1) return;
    publish(input.requestId);
    await plane.recordEvent(event(input.requestId, { event: 'turn_started' }));
    const receipt = await plane.recordEvent(event(input.requestId, { reporterPid: '900', completionSequence: 1 }));
    assert.match(receipt.reason, /Buffered/);
  };
  await plane.submitPlan(input);
  assert.equal(sent.length, 1); assert.equal(run(input.requestId).implementation, undefined);
  adapter.trees.set('claude', []);
  await waitFor(() => sent.length === 2 && plane.workflow.execution(run(input.requestId).currentCommandId)!.status === 'delivered');
  assert.equal(run(input.requestId).status, 'running'); assert.equal(run(input.requestId).implementation!.policy, 'solo');
});
test('a duplicate Claude Stop arriving during process inspection invalidates that snapshot', async () => {
  plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo Claude', members: ['claude'] });
  const input = request({ requireApproval: false }); await plane.submitPlan(input); publish(input.requestId);
  await plane.recordEvent(event(input.requestId, { event: 'turn_started' }));
  const stop = event(input.requestId, { reporterPid: '900', completionSequence: 1 });
  await plane.recordEvent(stop);
  const processes = adapter.processes.bind(adapter); let duplicated = false;
  adapter.processes = async session => {
    const snapshot = await processes(session);
    if (!duplicated) {
      duplicated = true; adapter.trees.set('claude', [{ pid: '901', command: 'node' }]);
      await plane.recordEvent({ ...stop, reporterPid: '901' });
    }
    return snapshot;
  };
  await waitFor(() => duplicated); await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(sent.length, 1, 'a snapshot taken before the new reporter cannot establish its exit');
  adapter.trees.set('claude', []);
  await waitFor(() => sent.length === 2 && plane.workflow.execution(run(input.requestId).currentCommandId)!.status === 'delivered');
  assert.equal(run(input.requestId).status, 'running');
});
for (const fault of ['pause', 'takeover', 'restart', 'keyboard', 'external prompt', 'changed CLI', 'unreadable processes', 'stuck hook'] as const) {
  test(`Claude hook exit cannot dispatch after ${fault}`, async () => {
    plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo Claude', members: ['claude'] });
    const input = request({ requireApproval: false }); await plane.submitPlan(input); publish(input.requestId);
    await plane.recordEvent(event(input.requestId, { event: 'turn_started' }));
    adapter.trees.set('claude', [{ pid: '900', command: 'node' }]);
    await plane.recordEvent(event(input.requestId, { reporterPid: '900', completionSequence: 1 }));
    assert.equal(sent.length, 1);
    if (fault === 'pause' || fault === 'takeover') await plane.action({ runId: input.requestId, action: 'pause' });
    if (fault === 'takeover') await plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true });
    if (fault === 'restart') plane = new ControlPlane(new Controller(config(), store, adapter));
    if (fault === 'keyboard') plane.workflow.beginKeyboard(input.requestId);
    if (fault === 'external prompt') await plane.recordEvent(event(input.requestId, { event: 'turn_started', commandId: undefined, sourceTurnId: 'external', prompt: 'desktop work' }));
    if (fault === 'changed CLI') adapter.foregrounds.set('claude', '999');
    if (fault === 'unreadable processes') adapter.processes = async () => { throw new Error('Process inspection unavailable.'); };
    if (fault !== 'stuck hook') adapter.trees.set('claude', []);
    await waitFor(() => ['paused', 'stopped'].includes(run(input.requestId).status), fault === 'stuck hook' ? 7000 : 3000);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(sent.length, 1); assert.equal(run(input.requestId).implementation, undefined);
    if (fault !== 'takeover') assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
    if (fault === 'changed CLI' || fault === 'unreadable processes' || fault === 'stuck hook') assert.match(run(input.requestId).reason, /hook exit could not be verified/);
  });
}
test('a Claude pane in copy mode does not stop the hook-exit barrier', async () => {
  plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo Claude', members: ['claude'] });
  const input = request({ requireApproval: false }); await plane.submitPlan(input); publish(input.requestId);
  await plane.recordEvent(event(input.requestId, { event: 'turn_started' }));
  // Scrolling the pane's history only observes it; exit evidence does not need the delivery-only mode gates.
  const paneId = run(input.requestId).participants[0]!.identity.paneId, inspect = adapter.inspect.bind(adapter); let copyMode = true;
  adapter.inspect = async (id) => ({ ...await inspect(id), inMode: copyMode && id === paneId });
  adapter.trees.set('claude', [{ pid: '900', command: 'node' }]);
  await plane.recordEvent(event(input.requestId, { reporterPid: '900', completionSequence: 1 }));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(['running', 'waiting'].includes(run(input.requestId).status)); assert.equal(sent.length, 1);
  copyMode = false; adapter.trees.set('claude', []);
  await waitFor(() => sent.length === 2 && plane.workflow.execution(run(input.requestId).currentCommandId)!.status === 'delivered');
  assert.equal(run(input.requestId).status, 'running');
});
test('real Claude hook HTTP acknowledgement and process exit precede the next assignment', async () => {
  plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo Claude', members: ['claude'] });
  const input = request({ requireApproval: false }); await plane.submitPlan(input); publish(input.requestId);
  const member = run(input.requestId).participants[0]!;
  const home = join(directory, 'hook-home'), bin = join(home, 'bin'); mkdirSync(bin, { recursive: true });
  // Only tmux identity and foreground inspection are simulated; hooks, slot files, HTTP, SQLite and process exit are real.
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' '${Object.values(member.identity).join('\t')}'\n`, { mode: 0o700 });
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\nprintf '${member.cliPid}\\n'\n`, { mode: 0o700 });
  const envFile = join(home, 'hook.env'); writeFileSync(envFile, `ALTCLI_TOKEN=${'a'.repeat(64)}\n`, { mode: 0o600 });
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    try {
      const receipt = await plane.recordEvent(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(receipt));
    } catch { response.writeHead(500); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}`, TMUX_PANE: member.identity.paneId,
    TMUX: `${member.identity.socketPath},${member.identity.serverPid},0`, ALTCLI_ENV: envFile, ALTCLI_URL: `http://127.0.0.1:${address.port}` };
  const hook = fileURLToPath(new URL('../../hooks/altcli-turn-complete.mjs', import.meta.url));
  const invoke = (payload: object) => new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [hook, 'claude'], { env, timeout: 5000 }, (error, stdout, stderr) => {
      if (error) reject(error); else { try { assert.equal(stdout, ''); assert.equal(stderr, ''); resolve(); } catch (failure) { reject(failure); } }
    });
    child.stdin!.on('error', reject); child.stdin!.end(JSON.stringify({ session_id: 'hook-session', ...payload }));
    adapter.trees.set('claude', [{ pid: String(child.pid), command: process.execPath }]);
    child.once('exit', () => adapter.trees.set('claude', []));
  });
  try {
    await invoke({ hook_event_name: 'UserPromptSubmit', prompt_id: 'planning-prompt', prompt: plane.workflow.execution(input.requestId)!.wireText });
    const slot = join(home, '.local/share/altcli/hook-turns', `${contextKey(member.identity, 'hook-session')}.json`);
    let finishedBeforeDelivery = false;
    adapter.send = async (_session, text) => {
      finishedBeforeDelivery = JSON.parse(readFileSync(slot, 'utf8')).phase === 'finished';
      assert.deepEqual(adapter.trees.get('claude'), [], 'Stop subprocess must exit before delivery');
      sent.push(text);
      await invoke({ hook_event_name: 'UserPromptSubmit', prompt_id: 'implementation-prompt', prompt: text });
    };
    await invoke({ hook_event_name: 'Stop', prompt_id: 'planning-prompt', last_assistant_message: 'Plan published.', background_tasks: [], session_crons: [] });
    await waitFor(() => sent.length === 2 && plane.workflow.execution(run(input.requestId).currentCommandId)!.status === 'delivered');
    assert.equal(finishedBeforeDelivery, true); assert.equal(run(input.requestId).status, 'running');
    assert.equal(plane.workflow.execution(run(input.requestId).currentCommandId)!.sourceTurnId, 'implementation-prompt');
    assert.equal(JSON.parse(readFileSync(slot, 'utf8')).context.commandId, run(input.requestId).currentCommandId);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
test('Plan binds discovered solo identity at Start and keeps the frozen binding into Implementation', async () => {
  const template = request(); plane.removeGroup(group.id); plane.remove('codex'); plane.remove('claude');
  const list = adapter.listPanes.bind(adapter); adapter.listPanes = async () => (await list()).filter((pane) => pane.identity.paneId === '%0');
  adapter.foreground = async () => '500';
  const view = await plane.state(); const solo = view.groups[0]!; const member = view.sessions[0]!;
  assert.deepEqual(store.sessions(), []); assert.deepEqual(sent, []);
  const selection = { groupId: solo.id, groupRevision: solo.revision, registrations: { [member.id]: member.registrationId } };
  const input = parsePlan({ ...template, ...selection, implementation: { ...template.implementation, ...selection, agentId: member.id, policy: 'solo', handoff: false } });
  assert.equal((await plane.submitPlan(input)).status, 'delivered');
  assert.equal((store.sessions()[0] as ManagedSession).registrationId, member.registrationId);
  await finishPlan(input.requestId); assert.equal(run(input.requestId).status, 'waiting');
  await plane.decidePlan(decision(input.requestId));
  assert.equal(run(input.requestId).implementation!.policy, 'solo');
  assert.equal(run(input.requestId).participants[0]!.registrationId, member.registrationId);
});
for (const field of ['serverPid', 'serverStarted'] as const) test(`Plan can bind a recreated launch reusing a retired pane number with a different ${field}`, async () => {
  const template = request(); plane.removeGroup(group.id);
  const historical = store.sessions() as ManagedSession[];
  const batch: LaunchBatch = { requestId: randomUUID(), previewDigest: 'fixture', createdAt: historical[0]!.registeredAt,
    items: historical.map(session => ({ id: randomUUID(), projectId: 'fixture', worktreeId: 'fixture', worktree: session.worktree!,
      commonDir: session.worktree!.gitDir, branch: template.baseline.branch, head: template.baseline.head,
      profile: { id: randomUUID(), revision: 1, label: session.label, executable: session.expectedCommand, args: [], adapterHint: session.agentType === 'codex' ? 'codex' : 'claude', enabled: true },
      executable: session.expectedCommand, sessionName: session.label, environmentDigest: 'fixture', status: 'running', phase: 'observed',
      message: 'Retired by confirmed recreation.', identity: session.identity, placeholder: null, sessionId: '$1', windowId: '@1',
      updatedAt: session.registeredAt, closed: { recoveryId: randomUUID(), at: session.registeredAt } })) };
  store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?)').run(batch.requestId, JSON.stringify(batch));
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async id => { const pane = await inspect(id); return { ...pane, identity: { ...pane.identity, [field]: '999' } }; };
  const list = adapter.listPanes.bind(adapter); adapter.listPanes = async () => (await list()).filter(pane => pane.identity.paneId === '%0');
  adapter.foreground = async () => '500';
  const view = await plane.state(), solo = view.groups[0]!, member = view.sessions[0]!;
  assert.deepEqual(store.sessions(), historical, 'discovery keeps historical registrations unchanged');
  assert.equal(member.identity.paneId, historical[0]!.identity.paneId);
  assert.notEqual(member.id, historical[0]!.id);
  const selection = { groupId: solo.id, groupRevision: solo.revision, registrations: { [member.id]: member.registrationId } };
  const input = parsePlan({ ...template, ...selection, implementation: { ...template.implementation, ...selection, agentId: member.id, policy: 'solo', handoff: false } });
  assert.equal((await plane.submitPlan(input)).status, 'delivered');
  assert.equal(sent.length, 1);
  assert.deepEqual(store.sessions().filter(session => historical.some(old => old.id === session.id)), historical);
  assert.equal(run(input.requestId).participants[0]!.registrationId, member.registrationId);
  assert.equal((await plane.submitPlan(input)).id, input.requestId);
  assert.equal(sent.length, 1, 'duplicate Start does not redeliver');
  const native = event(input.requestId, { event: 'turn_started', cliPid: '500', startedAt: '2026-10-06T00:00:00.000Z' });
  await plane.recordEvent(native);
  await plane.recordEvent({ ...native, event: 'turn_interrupted', settled: false, backgroundState: 'unknown' });
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'interrupted', 'the recreated pane, not its retired registration, observes the turn');
  assert.throws(() => plane.resetWorkspace({ repository: root, confirmReady: true }), /run owns/i);
});
test('larger saved groups cannot bypass the Plan execution limit', async () => {
  plane.removeGroup(group.id); await plane.register({ paneId: '%3', label: 'Third' });
  group = await plane.createGroup({ name: 'Larger', members: ['codex', 'claude', 'third'] });
  await assert.rejects(plane.submitPlan(request()), /two distinct planners/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []); assert.equal(git('status', '--porcelain'), '');
});
test('Plan and its implementation freeze exactly two selected members of a larger saved group', async () => {
  plane.removeGroup(group.id); await plane.register({ paneId: '%3', label: 'Third' });
  group = await plane.createGroup({ name: 'Larger', members: ['codex', 'claude', 'third'] });
  const input = request({ firstPlannerId: 'third', requireApproval: false });
  delete input.registrations.codex;
  await assert.rejects(plane.submitPlan({ ...input, registrations: { third: input.registrations.third! } }), /two distinct planners/);
  await assert.rejects(plane.submitPlan(input), /both phases/);
  input.implementation.registrations = input.registrations; input.implementation.agentId = 'claude';
  await plane.submitPlan(parsePlan(input));
  assert.deepEqual(run(input.requestId).planning!.required, ['third', 'claude']);
  assert.deepEqual(run(input.requestId).planning!.implementationParticipants.map(p => p.id), ['claude', 'third']);
  assert.deepEqual(store.groups()[0], group); assert.equal(sent.length, 2);
});
for (const kind of ['unstaged', 'staged', 'mixed', 'untracked'] as const) test(`Plan refuses ${kind} changes without adopting user work or creating its implementation branch`, async () => {
  const input = request(); input.implementation.branch!.newBranch = 'task/after-dirty-plan';
  if (kind === 'untracked') writeFileSync(join(root, 'new.txt'), 'untracked\n');
  else { appendFileSync(join(root, 'app.txt'), 'changed\n'); if (kind !== 'unstaged') git('add', 'app.txt'); if (kind === 'mixed') appendFileSync(join(root, 'app.txt'), 'unstaged\n'); }
  const before = git('status', '--porcelain=v1'); const index = readFileSync(join(root, '.git', 'index'));
  await assert.rejects(plane.submitPlan(input), /clean/);
  assert.equal(git('status', '--porcelain=v1'), before); assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.equal(git('branch', '--show-current'), 'task/fixture'); assert.equal(git('branch', '--list', 'task/after-dirty-plan'), ''); assert.equal(sent.length, 0);
  assert.equal(plane.workflow.run(input.requestId), undefined);
});
test('both drafts start together, then synthesis and exact-version review wait for the complete roster', async () => {
  const input = parsePlan(request()); await plane.submitPlan(input); await plane.submitPlan(input); assert.equal(sent.length, 2);
  assert.deepEqual(plane.workflow.activeExecutions().map(t => [t.agentId, t.status, t.continuation]), [
    ['codex', 'delivered', false], ['claude', 'delivered', false]]);
  const peer = run(input.requestId).planning!.drafts.claude!;
  assert.equal(assignment(peer.commandId).brief, input.text);
  assert.equal(assignment(peer.commandId).drafts, undefined);
  const first = assignment(input.requestId); assert.equal(first.drafts, undefined); assert.equal(first.plan, undefined);
  publish(peer.commandId, 'Draft still in progress');
  publish(input.requestId, '\uFEFF# Codex draft\n'); await Promise.all([complete(input.requestId), complete(input.requestId)]);
  assert.equal(run(input.requestId).planning!.drafts.codex!.document!.text, '\uFEFF# Codex draft\n');
  assert.equal(sent.length, 2); const second = run(input.requestId).currentCommandId;
  assert.equal(second, peer.commandId);
  assert.equal(run(input.requestId).planning!.next, null);
  assert.equal(assignment(second).drafts, undefined); assert.doesNotMatch(JSON.stringify(assignment(second)), /Codex draft/);
  assert.equal(run(input.requestId).planning!.drafts.claude!.status, 'running');
  publish(second, '# Claude draft\n'); await complete(second);
  assert.equal(sent.length, 3); const synthesis = run(input.requestId).currentCommandId;
  assert.equal(assignment(synthesis).drafts!.length, 2); assert.equal(assignment(synthesis).identity.action, 'synthesize');
  publish(synthesis); await complete(synthesis); const review = run(input.requestId).currentCommandId;
  assert.equal(assignment(review).identity.inputRevision, 1); assert.equal(run(input.requestId).planning!.endorsements.codex, 1);
  publish(review); await complete(review);
  assert.equal(run(input.requestId).status, 'waiting'); assert.ok(planAgreed(run(input.requestId).planning!)); assert.equal(sent.length, 4);
  assert.equal(git('status', '--porcelain'), ''); assert.equal(git('rev-parse', 'HEAD'), input.baseline.head);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  const approval = decision(input.requestId); await Promise.allSettled([plane.decidePlan(approval), plane.decidePlan(approval)]);
  assert.equal(sent.length, 5); assert.equal(run(input.requestId).implementation!.turn, 1);
  await plane.decidePlan(approval); assert.equal(sent.length, 5);
  const frozen = run(input.requestId).planning!.frozen!; assert.equal(frozen.authority, 'human'); assert.equal(frozen.plan.text, '# Plan\nImplement and verify the task.\n');
  const implementation = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${run(input.requestId).currentCommandId}.json`), 'utf8'));
  assert.deepEqual(implementation.frozenPlan, frozen); assert.equal(run(input.requestId).automaticTurns, 3);
});
test('overlapping draft completions open synthesis once in panel order, including duplicate hooks', async () => {
  const input = request({ firstPlannerId: 'claude' }); const id = input.requestId;
  await plane.submitPlan(input);
  const other = run(id).planning!.drafts.codex!.commandId;
  publish(id, 'Claude outline'); publish(other, 'Codex outline');
  await Promise.all([complete(other), complete(id), complete(other)]);
  assert.equal(sent.length, 3);
  const synthesis = assignment(run(id).currentCommandId);
  assert.equal(synthesis.identity.action, 'synthesize');
  assert.equal(synthesis.identity.agentId, 'claude');
  assert.deepEqual(synthesis.drafts!.map(d => d.document.text), ['Claude outline', 'Codex outline']);
  assert.equal(plane.workflow.activeExecutions().length, 1);
});
test('a draft cannot exist before its own delivery even when the other planner is already writing', async () => {
  const input = request(); const id = input.requestId;
  adapter.send = async (_session, text) => {
    sent.push(text);
    publish(id);
    writeFileSync(run(id).planning!.drafts.claude!.path, 'unassigned');
  };
  await plane.submitPlan(input);
  assert.equal(sent.length, 1); assert.equal(run(id).status, 'paused');
  assert.match(run(id).reason, /Protected planning artifact/);
  assert.equal(plane.workflow.owner(run(id).lockKey), id);
});
test('two Claude drafts hold synthesis until both reporting hooks exit', async () => {
  const first = store.sessions().find(s => s.id === 'codex') as ManagedSession;
  store.saveSession({ ...first, agentType: 'claude', expectedCommand: '2.1.272' });
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async id => ({ ...await inspect(id), ...(id === first.identity.paneId ? { command: '2.1.272' } : {}) });
  const input = request(); const id = input.requestId;
  await plane.submitPlan(input);
  const other = run(id).planning!.drafts.claude!.commandId;
  adapter.trees.set('codex', [{ pid: '900', command: 'node' }]);
  adapter.trees.set('claude', [{ pid: '901', command: 'node' }]);
  publish(id); publish(other);
  await complete(id, { reporterPid: '900' }); await complete(other, { reporterPid: '901' });
  adapter.trees.set('codex', []);
  await waitFor(() => !plane['completingHooks'].get(id)?.has(id));
  assert.equal(sent.length, 2);
  assert.ok(plane['completingHooks'].get(id)?.has(other));
  adapter.trees.set('claude', []);
  await waitFor(() => sent.length === 3 && plane.workflow.execution(run(id).currentCommandId)!.status === 'delivered');
  assert.equal(assignment(run(id).currentCommandId).identity.action, 'synthesize');
});
test('an uncertain second draft retains ownership and the first captured draft without replay', async () => {
  const input = request(); const id = input.requestId;
  let held = false;
  adapter.send = async (member, text) => {
    sent.push(text);
    if (member.id === 'codex') { publish(id); return; }
    try { plane.workflow.takeover(id); } catch (error) { held = /in-flight/.test(String(error)); }
    throw Error('delivery lost');
  };
  await plane.submitPlan(input); assert.ok(held);
  const peer = run(id).planning!.drafts.claude!;
  assert.equal(plane.workflow.execution(peer.commandId)!.status, 'uncertain');
  await complete(id); await plane.submitPlan(input);
  assert.equal(run(id).currentCommandId, peer.commandId);
  assert.equal(run(id).planning!.drafts.codex!.status, 'finalized');
  assert.equal(run(id).status, 'paused'); assert.equal(plane.workflow.owner(run(id).lockKey), id);
  assert.equal(run(id).planning!.next, null); assert.equal(sent.length, 2);
});
test('edited plan invalidates every old endorsement and reviews the captured new version', async () => {
  const input = request(); await plane.submitPlan(input);
  for (let i = 0; i < 3; i++) { const id = run(input.requestId).currentCommandId; publish(id); await complete(id); }
  const reviewer = run(input.requestId).currentCommandId; publish(reviewer, '# Improved plan\n'); await complete(reviewer);
  const p = run(input.requestId).planning!; assert.equal(p.current!.revision, 2); assert.deepEqual(p.endorsements, { claude: 2 });
  assert.equal(p.endorsementHistory[0]!.revision, 1); assert.equal(assignment(run(input.requestId).currentCommandId).identity.inputHash, planHash('# Improved plan\n'));
  const final = run(input.requestId).currentCommandId; publish(final, '# Improved plan\n'); await complete(final);
  assert.ok(planAgreed(run(input.requestId).planning!)); assert.equal(run(input.requestId).status, 'waiting');
});
for (const snapshot of ['zombie only', 'zombie and live worker', 'missing pane', 'missing process state'] as const) {
  test(`final Codex Plan review with ${snapshot}`, async () => {
    plane.removeGroup(group.id);
    group = await plane.createGroup({ name: 'Planners', members: ['claude', 'codex'] });
    const input = request({ requireApproval: false });
    await plane.submitPlan(input);
    for (let i = 0; i < 3; i++) {
      const id = run(input.requestId).currentCommandId;
      publish(id); await complete(id);
    }
    const final = run(input.requestId).currentCommandId;
    const result = publish(final);
    assert.equal(result.identity.agentId, 'codex');
    assert.equal(result.outcome, 'accept');
    assert.equal(result.outputHash, result.identity.inputHash);

    const rows = ['Z+ 200 10 fixture worker'];
    if (snapshot !== 'missing pane') rows.unshift('S 10 1 fixture codex');
    if (snapshot === 'zombie and live worker') rows.push('S 201 10 fixture <defunct>');
    if (snapshot === 'missing process state') rows.push('  201 10 fixture worker');
    writeFileSync(join(directory, 'ps'), `#!/bin/sh
case "$2" in
  stat=,pid=,ppid=,tty=,comm=) printf '%s\\n' '${rows.join('\n')}' ;;
  pid=,args=) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    adapter.processes = session => paneProcesses(session.identity.panePid);
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${directory}:${originalPath}`;
      await complete(final, { backgroundState: 'unknown' });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    const current = run(input.requestId);
    if (snapshot === 'zombie only') {
      assert.deepEqual(current.planning!.endorsements, { claude: 1, codex: 1 });
      assert.equal(current.implementation!.turn, 1);
      assert.equal(sent.length, 5);
    } else {
      assert.equal(current.status, 'paused');
      assert.match(current.reason, snapshot === 'zombie and live worker' ? /remains active \(<defunct> pid 201\)/ : /background-work state is unknown/);
      assert.deepEqual(current.planning!.endorsements, { claude: 1 });
      assert.equal(plane.workflow.owner(`${root}/.git/index`), current.id);
      assert.equal(sent.length, 4);
    }
  });
}
for (const automatic of [false, true]) for (const requireApproval of [false, true]) test(`solo Plan honors automatic=${automatic}, approval=${requireApproval} without fake consensus`, async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  const input = request({ groupId: solo.id, autoContinue: automatic, requireApproval }); await plane.submitPlan(input); publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).planning!.required.length, 1); assert.equal(run(input.requestId).planning!.current!.revision, 1);
  if (automatic && !requireApproval) { assert.equal(sent.length, 2); assert.equal(run(input.requestId).planning!.frozen!.authority, 'automatic'); assert.equal(run(input.requestId).automaticTurns, 1); }
  else { assert.equal(sent.length, 1); assert.match(run(input.requestId).reason, /Plan ready \(solo/); await plane.decidePlan(decision(input.requestId)); assert.equal(sent.length, 2); }
  assert.equal(run(input.requestId).implementation!.policy, 'solo'); assert.equal(run(input.requestId).autoContinue, false);
});
test('manual Plan starts both drafts and schedules each later turn once per explicit Next', async () => {
  const input = request({ autoContinue: false }); await plane.submitPlan(input);
  assert.equal(sent.length, 2);
  const second = run(input.requestId).planning!.drafts.claude!.commandId;
  publish(second); await complete(second);
  assert.equal(run(input.requestId).currentCommandId, input.requestId);
  assert.equal(run(input.requestId).status, 'running');
  assert.throws(() => plane.action({ runId: input.requestId, action: 'continue', expectedCommandId: input.requestId, confirmReady: true }), { code: 'HANDOFF_CHANGED' });
  assert.equal(sent.length, 2);
  for (let i = 1; i < 4; i++) {
    const id = run(input.requestId).currentCommandId; publish(id); await complete(id); assert.equal(run(input.requestId).status, 'waiting');
    if (i < 3) { const results = await Promise.allSettled([1,2].map(async () => plane.action({ runId: input.requestId, action: 'continue', expectedCommandId: id, confirmReady: true })));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1); }
  }
  assert.equal(sent.length, 4); assert.equal(run(input.requestId).automaticTurns, 0); assert.ok(planAgreed(run(input.requestId).planning!));
});
test('Plan may run on the integration branch, but its checkpoint consent must leave it', async () => {
  git('switch', 'main'); plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  // Up-front consent to stay on main is refused at Start, before any document work.
  const upfront = request({ groupId: solo.id, requireApproval: false }); upfront.implementation.branch = { ...upfront.baseline };
  await assert.rejects(plane.submitPlan(upfront), /main is an integration branch/); assert.equal(sent.length, 0);
  const input = request({ groupId: solo.id, requireApproval: false }); input.implementation.branch = null;
  await plane.submitPlan(input); publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(git('branch', '--show-current'), 'main');
  await assert.rejects(plane.decidePlan(decision(input.requestId, { branch: { ...input.baseline } })), /main is an integration branch/);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(run(input.requestId).implementation, undefined);
  await plane.decidePlan(decision(input.requestId, { branch: { ...input.baseline, newBranch: 'task/planned-from-main' } }));
  assert.equal(git('branch', '--show-current'), 'task/planned-from-main'); assert.equal(run(input.requestId).implementation!.taskBaseSha, input.baseline.head);
});
test('branch creation is deferred until planning approval; independent branch consent can wait until checkpoint', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id, requireApproval: false });
  input.implementation.branch = null; await plane.submitPlan(input); publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, 1); assert.equal(git('branch', '--show-current'), 'task/fixture');
  await assert.rejects(plane.decidePlan(decision(input.requestId)), /Confirm the Implementation branch/);
  await plane.decidePlan(decision(input.requestId, { branch: { ...input.baseline, newBranch: 'task/planned' } }));
  assert.equal(git('branch', '--show-current'), 'task/planned'); assert.equal(run(input.requestId).planning!.frozen!.implementation.branch!.newBranch, 'task/planned');
});
test('upfront new-branch consent applies only after all planners settle', async () => {
  const input = request({ requireApproval: false }); input.implementation.branch = { ...input.baseline, newBranch: 'task/automatic' };
  await plane.submitPlan(input); assert.equal(git('branch', '--show-current'), 'task/fixture'); await finishPlan(input.requestId);
  assert.equal(git('branch', '--show-current'), 'task/automatic'); assert.equal(sent.length, 5); assert.equal(run(input.requestId).automaticTurns, 4);
});
test('request changes creates a shared brief revision; stale approval is refused and solo does not loop', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id }); await plane.submitPlan(input); await finishPlan(input.requestId);
  const old = decision(input.requestId); await plane.decidePlan({ ...old, action: 'changes', agentId: 'codex', text: 'Include failure recovery.' });
  assert.equal(run(input.requestId).planning!.briefRevision, 2); assert.deepEqual(run(input.requestId).planning!.endorsements, {});
  await assert.rejects(plane.decidePlan(old), /settled/); const revise = run(input.requestId).currentCommandId;
  assert.equal(assignment(revise).identity.action, 'revise'); assert.match(assignment(revise).brief, /failure recovery/);
  publish(revise, '# Plan v2\nRecovery included.\n'); await complete(revise);
  await assert.rejects(plane.decidePlan(old), /changed/); assert.equal(run(input.requestId).planning!.current!.revision, 2); assert.equal(sent.length, 2);
  await plane.decidePlan(decision(input.requestId)); assert.equal(sent.length, 3);
});
const commitAssignment = (id: string) => JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${id}.json`), 'utf8')) as CommitAssignment;
test('every implementation turn of a Plan-entered run receives the frozen revised brief as its task', async () => {
  const input = request(); await plane.submitPlan(input); await finishPlan(input.requestId);
  // Longer than one composer message: the accumulated brief reaches assignments through the frozen record, not a start request.
  const change = `Include failure recovery for every import path. ${'Keep this recovery requirement verbatim. '.repeat(60)}`;
  await plane.decidePlan({ ...decision(input.requestId), action: 'changes', agentId: 'codex', text: change });
  await finishPlan(input.requestId); assert.equal(run(input.requestId).status, 'waiting');
  await plane.decidePlan(decision(input.requestId));
  const frozen = run(input.requestId).planning!.frozen!; assert.ok(frozen.brief.includes(change)); assert.equal(frozen.briefRevision, 2);
  const worker = run(input.requestId).currentCommandId;
  assert.equal(commitAssignment(worker).task, frozen.brief); assert.equal(run(input.requestId).implementation!.request.text, input.text);
  const { identity, resultPath } = plane.workflow.execution(worker)!.implementation!;
  appendFileSync(join(root, 'app.txt'), 'implementation\n');
  writeFileSync(resultPath, JSON.stringify({ ...identity, model: 'unknown', decision: null, reason: null, needsHuman: false, summary: 'Code proposal', checks: [] }));
  git('add', 'app.txt'); git('commit', '-m', 'implementation proposal'); await complete(worker);
  const reviewer = run(input.requestId).currentCommandId; assert.notEqual(reviewer, worker);
  assert.equal(plane.workflow.execution(reviewer)!.implementation!.identity.action, 'review_and_improve');
  assert.equal(commitAssignment(reviewer).task, frozen.brief); assert.deepEqual(commitAssignment(reviewer).frozenPlan, frozen);
  assert.equal(run(input.requestId).implementation!.request.text, input.text);
});
test('a repeated approval is acknowledged only for the exact decision that won', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id });
  input.implementation.branch = null; await plane.submitPlan(input); await finishPlan(input.requestId);
  const approve = decision(input.requestId, { branch: { ...input.baseline, newBranch: 'task/winner' } });
  await plane.decidePlan(approve);
  const frozen = run(input.requestId).planning!.frozen!; const delivered = sent.length; const turns = run(input.requestId).automaticTurns;
  assert.equal(frozen.checkpointCommandId, approve.expectedCommandId); assert.equal(frozen.authority, 'human');
  // The exact decision repeats, including an empty override reason; nothing is set up or dispatched again.
  await plane.decidePlan(approve); await plane.decidePlan({ ...approve, overrideReason: '   ' });
  for (const changed of [{ branch: { ...input.baseline, newBranch: 'task/loser' } }, { overrideReason: 'Accept the risk.' }, { expectedCommandId: randomUUID() }, { branch: undefined }])
    await assert.rejects(plane.decidePlan({ ...approve, ...changed }), /different or unverifiable decision/);
  await assert.rejects(plane.decidePlan(approve, 'automatic'), /different or unverifiable decision/);
  assert.deepEqual(run(input.requestId).planning!.frozen, frozen); assert.equal(sent.length, delivered); assert.equal(run(input.requestId).automaticTurns, turns);
  assert.equal(git('branch', '--list', 'task/loser'), '');
  // A record frozen before the checkpoint was kept cannot prove a repeat.
  const stored = run(input.requestId); delete stored.planning!.frozen!.checkpointCommandId;
  store.db.prepare('UPDATE workflow_runs SET value=? WHERE id=?').run(JSON.stringify(stored), input.requestId);
  await assert.rejects(plane.decidePlan(approve), /different or unverifiable decision/); assert.equal(sent.length, delivered);
});
test('concurrent identical approvals freeze one transition and both callers see it', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id });
  input.implementation.branch = null; await plane.submitPlan(input); await finishPlan(input.requestId); const delivered = sent.length;
  const same = decision(input.requestId, { branch: { ...input.baseline, newBranch: 'task/same' } });
  const results = await Promise.allSettled([plane.decidePlan(same), plane.decidePlan(same)]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled']);
  assert.equal(sent.length, delivered + 1); assert.equal(git('branch', '--show-current'), 'task/same'); assert.equal(run(input.requestId).automaticTurns, 0);
  assert.equal(run(input.requestId).planning!.frozen!.checkpointCommandId, same.expectedCommandId);
});
test('concurrent approvals with different branches: one wins, the other conflicts and creates nothing', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id });
  input.implementation.branch = null; await plane.submitPlan(input); await finishPlan(input.requestId); const delivered = sent.length;
  const names = ['task/first', 'task/second'] as const;
  const results = await Promise.allSettled(names.map((newBranch) => plane.decidePlan(decision(input.requestId, { branch: { ...input.baseline, newBranch } }))));
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const won = names[results.findIndex((r) => r.status === 'fulfilled')]!, lost = names.find((name) => name !== won)!;
  assert.equal(run(input.requestId).planning!.frozen!.implementation.branch!.newBranch, won);
  assert.equal(git('branch', '--show-current'), won); assert.equal(git('branch', '--list', lost), ''); assert.equal(sent.length, delivered + 1);
});
for (const retry of ['identical', 'different'] as const) test(`an approval whose preflight overlaps the winning transition: ${retry === 'identical' ? 'an exact retry is acknowledged' : 'a different decision is refused'}`, async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id });
  input.implementation.branch = null; await plane.submitPlan(input); await finishPlan(input.requestId); const delivered = sent.length;
  const winner = decision(input.requestId, { branch: { ...input.baseline, newBranch: 'task/raced' } });
  const retried = retry === 'identical' ? winner : { ...winner, branch: { ...input.baseline, newBranch: 'task/other' } };
  // The first caller pauses inside its preflight while the winner freezes the plan, creates its branch and dispatches; the paused
  // caller's own baseline checks then see the new branch.
  const target = plane as unknown as { validateMembers: (...args: unknown[]) => Promise<unknown> }; const validate = target.validateMembers.bind(plane);
  let entered!: () => void, release!: () => void; const paused = new Promise<void>((resolve) => { entered = resolve; }), held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  target.validateMembers = async (...args) => { if (first) { first = false; entered(); await held; } return validate(...args); };
  const late = plane.decidePlan(retried); await paused;
  await plane.decidePlan(winner); assert.equal(git('branch', '--show-current'), 'task/raced'); release();
  if (retry === 'identical') await late; else await assert.rejects(late);
  assert.equal(sent.length, delivered + 1); assert.equal(run(input.requestId).planning!.frozen!.implementation.branch!.newBranch, 'task/raced');
  assert.equal(git('branch', '--list', 'task/other'), '');
});
test('an approval cannot replace branch consent recorded at Start', async () => {
  const input = request(); await plane.submitPlan(input); await finishPlan(input.requestId); const delivered = sent.length;
  await assert.rejects(plane.decidePlan(decision(input.requestId, { branch: { ...input.baseline, newBranch: 'task/replaced' } })), /recorded at Start/);
  assert.equal(run(input.requestId).implementation, undefined); assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, delivered);
  assert.equal(git('branch', '--list', 'task/replaced'), '');
  await plane.decidePlan(decision(input.requestId, { branch: { ...input.baseline } })); // restating the recorded consent is accepted
  assert.ok(run(input.requestId).implementation); assert.equal(sent.length, delivered + 1);
});
test('a human approval after an automatic transition conflicts and leaves the automatic record', async () => {
  const input = request({ requireApproval: false }); await plane.submitPlan(input); await finishPlan(input.requestId);
  const frozen = run(input.requestId).planning!.frozen!; assert.equal(frozen.authority, 'automatic'); assert.ok(frozen.checkpointCommandId);
  const delivered = sent.length;
  const human: PlanDecision = { runId: input.requestId, expectedCommandId: frozen.checkpointCommandId!, expectedRevision: frozen.plan.revision, expectedHash: frozen.plan.hash,
    expectedBriefRevision: frozen.briefRevision, expectedPolicyRevision: frozen.policyRevision, action: 'approve', confirmReady: true };
  await assert.rejects(plane.decidePlan(human), /different or unverifiable decision/);
  await plane.decidePlan(human, 'automatic'); // the automatic decision itself is the exact repeat
  assert.deepEqual(run(input.requestId).planning!.frozen, frozen); assert.equal(sent.length, delivered);
});
test('objection waits for human direction; explicit override records risk, not agreement', async () => {
  const input = request({ requireApproval: false }); await plane.submitPlan(input);
  for (let i = 0; i < 3; i++) { const id = run(input.requestId).currentCommandId; publish(id); await complete(id); }
  const id = run(input.requestId).currentCommandId; publish(id, run(input.requestId).planning!.current!.text, { outcome: 'object', reason: 'Needs a scope decision.' }); await complete(id);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, 4);
  await assert.rejects(plane.decidePlan(decision(input.requestId)), /acknowledge/);
  await plane.decidePlan(decision(input.requestId, { overrideReason: 'Proceed with the limited scope; follow up separately.' }));
  assert.equal(run(input.requestId).planning!.frozen!.objections.claude, 'Needs a scope decision.'); assert.ok(run(input.requestId).planning!.frozen!.overrideReason);
});
test('one workspace group is frozen across planning and implementation; a second group is refused', async () => {
  await assert.rejects(plane.createGroup({ name: 'Solo', members: ['codex'] }), /already has a group/);
  const input = request();
  await plane.submitPlan(input); await finishPlan(input.requestId); await plane.decidePlan(decision(input.requestId));
  assert.equal(run(input.requestId).planning!.participants.length, 2); assert.equal(run(input.requestId).participants.length, 2);
  assert.deepEqual(run(input.requestId).implementation!.group, run(input.requestId).planning!.group);
});
for (const fault of ['missing result','wrong identity','wrong hash','project edit','staged file','commit','new file','premature synthesis','extra document','symlink','oversize','legacy outcome']) test(`invalid Plan result retains ownership: ${fault}`, async () => {
  const input = request(); await plane.submitPlan(input); const result = publish(input.requestId); const turn = plane.workflow.execution(input.requestId)!.planning!;
  if (fault === 'missing result') rmSync(turn.resultPath);
  if (fault === 'wrong identity') { result.identity.epoch++; writeFileSync(turn.resultPath, JSON.stringify(result)); }
  if (fault === 'wrong hash') { result.outputHash = '0'.repeat(64); writeFileSync(turn.resultPath, JSON.stringify(result)); }
  if (fault === 'project edit') appendFileSync(join(root, 'app.txt'), 'unauthorized');
  if (fault === 'staged file') { appendFileSync(join(root, 'app.txt'), 'unauthorized'); git('add', 'app.txt'); }
  if (fault === 'commit') { appendFileSync(join(root, 'app.txt'), 'unauthorized'); git('add', 'app.txt'); git('commit', '-m', 'not a plan'); }
  if (fault === 'new file') writeFileSync(join(root, 'unexpected.txt'), 'not planning');
  if (fault === 'premature synthesis') writeFileSync(run(input.requestId).planning!.planPath, 'too soon');
  if (fault === 'extra document') writeFileSync(join(run(input.requestId).planning!.directory, 'report.md'), 'unexpected');
  if (fault === 'symlink') { rmSync(turn.identity.outputPath); symlinkSync(join(root, 'app.txt'), turn.identity.outputPath); }
  if (fault === 'oversize') writeFileSync(turn.identity.outputPath, 'x'.repeat(128 * 1024 + 1));
  await complete(input.requestId, fault === 'legacy outcome' ? { outcome: 'accept_without_improvement' } : {});
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 2); assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'running');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
});
test('plan documents live in the data directory, not the checkout; collisions and the old in-checkout layout are refused', async () => {
  const input = request(); const path = join(config().dataDir, 'plans', input.requestId, 'draft-codex.md'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'existing');
  await assert.rejects(plane.submitPlan(input), /Protected planning artifact/); assert.equal(sent.length, 0);
  const fresh = request(); await plane.submitPlan(fresh); const plan = run(fresh.requestId).planning!;
  assert.equal(plan.directory, join(config().dataDir, 'plans', fresh.requestId)); assert.equal(plan.drafts.codex!.path, join(plan.directory, 'draft-codex.md'));
  publish(fresh.requestId); assert.equal(git('status', '--porcelain=v1', '--untracked-files=all', '--ignored'), ''); // nothing, not even an ignored file
  await complete(fresh.requestId); assert.equal(run(fresh.requestId).planning!.drafts.codex!.status, 'finalized');
  // A run stored before the move kept checkout-relative paths; it is refused instead of being resolved against a guess.
  const legacy = `.altcli/plans/${fresh.requestId}`;
  await assert.rejects(validatePlanPaths({ ...plan, directory: legacy, planPath: `${legacy}/plan.md` }), /earlier layout/);
});
test('a plans root that is a link or lies inside the checkout is refused before delivery and at capture', async () => {
  // An ignored in-checkout directory keeps the clean-baseline check passing, so only the plan-root check can stop it.
  const plans = join(config().dataDir, 'plans'); const inside = join(root, '.plans');
  appendFileSync(join(root, '.git', 'info', 'exclude'), '.plans/\n'); mkdirSync(inside); mkdirSync(config().dataDir, { recursive: true }); symlinkSync(inside, plans);
  await assert.rejects(plane.submitPlan(request()), /Unsafe plan directory/); assert.equal(sent.length, 0); assert.equal(plane.workflow.runs().length, 0);
  // A link swapped in after Start redirects the draft into the checkout; capture refuses it and keeps ownership.
  unlinkSync(plans); const input = request(); await plane.submitPlan(input); assert.equal(sent.length, 2);
  const planning = run(input.requestId).planning!; renameSync(plans, join(directory, 'moved-plans')); symlinkSync(inside, plans);
  publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /Unsafe plan directory/); assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'running');
  // An ordinary directory inside the checkout is refused too, whatever its path.
  const nested = join(inside, 'real'); mkdirSync(nested);
  await assert.rejects(validatePlanPaths({ ...planning, directory: join(nested, input.requestId) }), /inside the checkout/);
});
/** Recovery fixtures supply the current native generations, and no unaccounted shell in the checkout. */
function recoveryPanes() {
  const list = adapter.listPanes.bind(adapter);
  adapter.listPanes = async () => (await list()).filter(p => ['%0', '%1'].includes(p.identity.paneId));
}
function nativeTurn(id: string) {
  const t = plane.workflow.execution(id)!;
  return { cliPid: t.agentId === 'codex' ? '100' : '101', startedAt: '2026-12-13T10:00:00.000Z' };
}
async function restarted(mode: 'mock' | 'tmux' = 'mock') {
  await plane.terminals.shutdown();
  store.close(); store = new Store(join(directory, 'metadata'));
  plane = new ControlPlane(new Controller({ ...config(), mode }, store, adapter));
  await plane.recovered;
}
for (const reply of ['answer', 'overlap', 'peer finishing', 'detail', 'keyboard'] as const) test(`recovery grants exactly one synthesis after a clarification via ${reply}`, async () => {
  recoveryPanes();
  const input = request(), id = input.requestId;
  await plane.submitPlan(input);
  const last = run(id).planning!.drafts.claude!.commandId;
  await plane.recordEvent(event(last, { ...nativeTurn(last), event: 'turn_started' }));
  publish(id, 'Original Codex draft');
  if (reply !== 'peer finishing') await complete(id, nativeTurn(id));
  const done = event(last, nativeTurn(last));
  const original = publish(last, 'Original Claude draft');
  const automatic = reply === 'answer' || reply === 'peer finishing';
  if (reply === 'keyboard') {
    const keyboard = await acquireKeyboard(plane, 'claude');
    await plane.terminals.input(keyboard.opened.connectionId, { generation: keyboard.result.generation, seq: 1, encoding: 'utf8', data: 'yes' });
  } else {
    const send = adapter.send;
    let finishing: ReturnType<ControlPlane['recordEvent']> | undefined;
    if (reply === 'overlap' || reply === 'peer finishing') adapter.send = async (session, text) => {
      await send(session, text);
      // The hook arrives before the write receipt, but draft capture finishes afterwards.
      finishing = plane.recordEvent(reply === 'overlap' ? done : event(id, nativeTurn(id)));
    };
    const receipt = await plane.submitInteraction({ requestId: randomUUID(), runId: id, commandId: last, agentId: 'claude',
      registrationId: input.registrations.claude!, sessionId: 'session-claude', sourceTurnId: `turn-${last}`,
      expectedRevision: 0, purpose: reply === 'detail' ? 'detail' : 'answer', text: 'Keep the first choice.', confirmPresent: true });
    adapter.send = send;
    assert.equal(plane.workflow.execution(last)!.completion, undefined);
    await finishing;
    assert.equal(receipt.overlappedCompletion, reply === 'overlap' ? true : undefined);
  }
  if (reply !== 'overlap') await plane.recordEvent(done);
  if (!automatic) {
    assert.equal(run(id).recovery?.state, 'confirm', run(id).recovery?.detail);
    assert.equal(plane.workflow.turns(id).length, 2);
    const stale = run(id).recovery!.revision;
    store.db.prepare('DELETE FROM checkpoints WHERE run_id=?').run(id);
    await restarted();
    const held = run(id);
    assert.equal(held.recovery?.state, 'confirm', held.recovery?.detail);
    assert.equal(plane.interactions.checkpoint(id), undefined);
    const confirm = { action: 'resume' as const, runId: id, expectedCommandId: last, expectedRevision: held.recovery!.revision, confirmReady: true as const };
    await assert.rejects(async () => plane.action({ ...confirm, expectedRevision: stale }), /revision/);
    const decisions = await Promise.allSettled([plane.action(confirm), plane.action(confirm)]);
    assert.equal(decisions.filter(d => d.status === 'fulfilled').length, 1, JSON.stringify(decisions));
  }
  const result = run(id);
  assert.equal(result.status, 'running', result.recovery?.detail);
  assert.equal(result.automaticTurns, 2);
  assert.equal(assignment(result.currentCommandId).identity.action, 'synthesize');
  assert.deepEqual(assignment(result.currentCommandId).drafts!.map(d => d.document.hash), [planHash('Original Codex draft'), original.outputHash]);
  await plane.recordEvent(done);
  await restarted(); await restarted();
  assert.equal(run(id).currentCommandId, result.currentCommandId);
  assert.equal(sent.length, reply === 'keyboard' ? 3 : 4); // Raw typing bypasses the command transport.
  assert.equal(plane.authority.pending().length, 0);
  assert.equal(plane.workflow.turns(id).length, 3);
  assert.equal((store.db.prepare("SELECT count(*) n FROM recovery_decisions WHERE action='prompt'").get() as {n:number}).n, automatic ? 0 : 1);
});
test('Discuss keeps the saved answer while the other original worker finishes after restart', async () => {
  recoveryPanes();
  const input = discussion(), id = input.requestId;
  await plane.submitDiscussion(input);
  answer(id, 'Saved'); await complete(id, nativeTurn(id));
  const other = run(id).currentCommandId;
  await restarted('tmux');
  assert.equal(plane.workflow.owner(run(id).lockKey), id);
  answer(other, 'Survived'); await complete(other, nativeTurn(other));
  await plane.recordEvent(event(other, nativeTurn(other)));
  assert.equal(run(id).status, 'completed');
  assert.deepEqual(run(id).discussion!.answers.map(a => a.text), ['Saved', 'Survived']);
  assert.equal(plane.workflow.owner(run(id).lockKey), null);
  assert.equal(sent.length, 2);
});
for (const mode of ['mock', 'tmux'] as const) test(`recovery observes both surviving planners and drains one completion per draft (${mode})`, async () => {
  recoveryPanes();
  const input = request(), id = input.requestId; await plane.submitPlan(input);
  const other = run(id).planning!.drafts.claude!.commandId;
  const started = (command: string) => plane.recordEvent(event(command, { ...nativeTurn(command), event: 'turn_started' }));
  if (mode === 'mock') await started(other);
  await restarted(mode);
  // In tmux mode both original workers report their own starts and finishes after restart.
  if (mode === 'tmux') { await started(id); await started(other); }
  publish(id); publish(other);
  await Promise.all([id, other, other].map(command => plane.recordEvent(event(command, nativeTurn(command)))));
  await waitFor(() => sent.length === 3);
  const saved = run(id);
  assert.equal(assignment(saved.currentCommandId).identity.action, 'synthesize');
  assert.equal(saved.automaticTurns, 2);
  await restarted(mode);
  assert.equal(sent.length, 3); assert.equal(run(id).currentCommandId, saved.currentCommandId);
});
for (const change of ['new turn', 'new turn without hint', 'unfinished hook', 'no activity', 'no journal'] as const) test(`restart rechecks the writer journal inside the handoff decision (${change})`, async t => {
  recoveryPanes();
  const codex = store.sessions().find(s => s.id === 'codex') as ManagedSession;
  const cliPid = codex.identity.panePid;
  adapter.foregrounds.set(codex.id, cliPid); store.saveSession({ ...codex, cliPid } as ManagedSession);
  const input = request(), id = input.requestId; await plane.submitPlan(input);
  const other = run(id).planning!.drafts.claude!.commandId;
  await restarted('tmux');
  recordManagedPanes(store, codex.worktree!, (await adapter.listPanes()).filter(p => p.identity.paneId === codex.identity.paneId));
  const item = plane.launches.batches()[0]!.items[0]!;
  item.generation = 1;
  // Simulate process inspection. The second connection imports real journal files.
  plane.launches.verifyRestartWriter = async member => member.id === codex.id ? item : undefined;
  const origin = { pid: cliPid, start: 'Sun Dec 13 09:00:00 2026' }, sessionId = randomUUID();
  const at = nativeTurn(id).startedAt, journalRoot = join(directory, 'hook-events');
  saveAgent(store.db, { ...newAgent(item, at)!, cliStart: origin.start, journalRoot });
  const key = streamKey(item.id, item.identity, item.sessionId, item.windowId)!;
  const observation = { provider: 'codex', origin, session: sessionId, turn: `turn-${id}`, at, startedAt: at };
  const peer = new Store(join(directory, 'metadata'));
  t.after(() => peer.close());
  await plane.recordEvent(event(other, { ...nativeTurn(other), event: 'turn_started' }));
  publish(id); publish(other);
  for (const kind of ['turn_started', 'turn_complete'] as const) {
    let spool: HookEvent['spool'];
    if (change !== 'no journal') {
      const position = finish(reserve(journalRoot, key), { ...observation, event: kind, settled: kind === 'turn_complete', background: 'clear' });
      importAgentJournal(peer.db, item);
      if (change !== 'new turn without hint') spool = position;
    }
    await plane.recordEvent(event(id, { event: kind, sessionId, cliPid, startedAt: at, spool }));
  }
  const decide = plane.workflow.decideRecovery.bind(plane.workflow);
  let changed = false;
  t.mock.method(plane.workflow, 'decideRecovery', (...args: Parameters<typeof decide>) => {
    if (!changed && args[4] === 'completion' && change !== 'no journal') {
      changed = true;
      const slot = reserve(journalRoot, key);
      if (change !== 'unfinished hook') {
        finish(slot, { ...observation, event: change === 'no activity' ? 'none' : 'turn_started',
          turn: 'external', startedAt: '2026-12-13T10:01:00.000Z' });
        importAgentJournal(peer.db, item);
      }
    }
    return decide(...args);
  });
  const done = event(other, nativeTurn(other));
  await plane.recordEvent(done); await plane.recordEvent(done);
  await waitFor(() => sent.length === 3 || run(id).recovery?.state === 'inspect');
  assert.equal(changed, change !== 'no journal');
  if (change === 'no activity' || change === 'no journal') {
    assert.equal(sent.length, 3);
    assert.equal(assignment(run(id).currentCommandId).identity.action, 'synthesize');
  } else {
    assert.match(run(id).recovery!.detail, /Codex.*hook journal/);
    assert.equal(plane.workflow.owner(run(id).lockKey), id);
    assert.equal(run(id).automaticTurns, 1);
    assert.equal(plane.workflow.turns(id).length, 2);
    assert.equal(sent.length, 2);
  }
});
test('a delayed startup from an unselected writer in a subdirectory cannot authorize synthesis after restart', async () => {
  const sub = join(root, 'sub'); mkdirSync(sub);
  const messages:string[]=[];
  const sender=()=>{
    const attention=new AttentionService(store.db);
    const service=new NoticeService(attention,config(),Date.now,async(_server,body)=>{
      messages.push(JSON.parse(body).title);return {status:'sent',messageId:'fixture',code:'accepted'};
    });
    return {attention,service};
  };
  sender().service.save({expectedRevision:0,server:'https://notice.test',topic:'fixture',consoleOrigin:config().allowedOrigins[0],enabled:true,details:false,credential:'keep'});
  const inspect = adapter.inspect.bind(adapter), list = adapter.listPanes.bind(adapter);
  adapter.inspect = async id => ({ ...await inspect(id), cwd: id === '%3' ? sub : root });
  adapter.listPanes = async () => (await list()).filter(p => p.identity.paneId !== '%2');
  const extra = { ...store.sessions().find(s => s.id === 'codex') as ManagedSession, id: 'extra', label: 'Side writer',
    registrationId: randomUUID(), cliPid: '103', cwd: sub, identity: (await adapter.inspect('%3')).identity };
  adapter.foregrounds.set(extra.id, extra.cliPid); store.saveSession(extra);
  const input = request(), id = input.requestId; await plane.submitPlan(input);
  const other = run(id).planning!.drafts.claude!.commandId;
  await restarted('tmux');
  await plane.recordEvent({ event: 'session_started', source: 'codex', startSource: 'startup', sessionId: 'session-extra',
    identity: extra.identity, paneId: extra.identity.paneId, socketPath: extra.identity.socketPath,
    cliPid: extra.cliPid, startedAt: '2026-12-13T10:05:00.000Z' });
  assert.equal(plane['activity'].read(extra).state, 'ready');
  for (const command of [id, other]) {
    await plane.recordEvent(event(command, { ...nativeTurn(command), event: 'turn_started' }));
    publish(command); await plane.recordEvent(event(command, nativeTurn(command)));
  }
  await waitFor(() => run(id).recovery?.state === 'inspect');
  assert.match(run(id).recovery!.detail, /Side writer.*offline/);
  const budget=run(id).automaticTurns;
  for (let round=0;round<3;round++) {
    if (round) await restarted('tmux');
    const {attention,service}=sender();
    attention.reconcile(true); await service.drain();
    assert.deepEqual(messages,['Inspect the handoff']);
    assert.equal(run(id).automaticTurns,budget);
    assert.equal(plane.workflow.owner(run(id).lockKey),id);
    assert.equal(sent.length,2);
  }
  adapter.foregrounds.set(extra.id, '104');
  await assert.rejects(async () => plane.action({ action: 'inspect', runId: id, expectedCommandId: run(id).currentCommandId,
    expectedRevision: run(id).recovery!.revision, confirmReady: true }), /Side writer.*foreground process changed/);
  adapter.foregrounds.set(extra.id, extra.cliPid);
  const original = await adapter.inspect('%0');
  adapter.inspect = async id => id === '%0' ? { ...original, identity: { ...original.identity, panePid: '12' } } : inspect(id);
  await assert.rejects(async () => plane.action({ action: 'inspect', runId: id, expectedCommandId: run(id).currentCommandId,
    expectedRevision: run(id).recovery!.revision, confirmReady: true }), /Codex.*tmux identity changed/);
  assert.equal(plane.workflow.owner(run(id).lockKey), id);
  assert.equal(sent.length, 2);
});
for (const changed of [false, true]) test(`recovery of a saved synthesis checks every draft receipt (changed=${changed})`, async () => {
  recoveryPanes();
  const id = request().requestId;
  await plane.submitPlan(request({requestId:id}));
  const other = run(id).planning!.drafts.claude!.commandId;
  publish(id); await complete(id, nativeTurn(id));
  publish(other);
  const claim = plane.workflow.claim.bind(plane.workflow);
  plane.workflow.claim = () => null; // Shutdown between the grant transaction and dispatcher claim.
  await complete(other, nativeTurn(other));
  plane.workflow.claim = claim;
  const saved = run(id);
  assert.equal(plane.workflow.execution(saved.currentCommandId)!.status, 'planned');
  if (changed) writeFileSync(plane.workflow.execution(id)!.planning!.resultPath, '{}');
  await restarted(); await restarted();
  assert.equal(sent.length, changed ? 2 : 3, run(id).recovery?.detail);
  assert.equal(run(id).currentCommandId, saved.currentCommandId);
  assert.equal(run(id).automaticTurns, saved.automaticTurns);
  assert.equal(plane.workflow.owner(saved.lockKey), id);
  if (changed) assert.match(run(id).recovery!.detail, /draft receipt/);
});
function simulatedProof(command: string, turn = `turn-${command}`) {
  const { cliPid, startedAt, sessionId, completionSequence } = plane.workflow.execution(command)!.completion!;
  return { origin: { pid: cliPid!, start: 'Sun Dec 13 09:00:00 2026' }, session: sessionId!, turn,
    startedAt: startedAt!, state: 'idle' as const, resumeId: null, seq: 2, at: startedAt!, completionSequence: completionSequence ?? 0, detail: 'Simulated provider proof.' };
}
test('tmux recovery keeps a saved synthesis under inspection until both quiet agents have current evidence', async () => {
  recoveryPanes();
  const input = request(), id = input.requestId;
  await plane.submitPlan(input);
  const other = run(id).planning!.drafts.claude!.commandId;
  publish(id); await complete(id, nativeTurn(id));
  plane.workflow.claim = () => null;
  publish(other); await complete(other, nativeTurn(other));
  const saved = run(id);
  // Real recovery checks and disposable Git checkout, with simulated foreground processes.
  for (let i = 0; i < 2; i++) {
    await restarted('tmux');
    const held = run(id).recovery!;
    assert.equal(held.state, 'inspect', held.detail);
    assert.match(held.detail, /Claude Code.*offline/);
    assert.match(held.next, /Recheck.*ends this run/);
    assert.equal(plane.workflow.execution(saved.currentCommandId)!.status, 'planned');
    assert.equal(plane.workflow.owner(saved.lockKey), id);
    assert.equal(sent.length, 2);
    await assert.rejects(async () => plane.action({ action: 'resume', runId: id, expectedCommandId: saved.currentCommandId,
      expectedRevision: held.revision, confirmReady: true }));
    await plane.recordEvent(event(other, nativeTurn(other))); // A duplicate receipt cannot prove present activity.
  }
  const inspect = () => plane.action({ action: 'inspect', runId: id, expectedCommandId: saved.currentCommandId,
    expectedRevision: run(id).recovery!.revision, confirmReady: true });
  const revision = run(id).recovery!.revision;
  await assert.rejects(async () => inspect(), /offline/);
  assert.equal(run(id).recovery!.revision, revision);
  assert.equal(sent.length, 2);
  // A session startup can make the badge read Ready but cannot verify the saved draft turn.
  const claude = saved.participants.find(member => member.id === 'claude')!;
  await plane.recordEvent({ event: 'session_started', source: 'claude', startSource: 'resume', sessionId: 'session-claude',
    identity: claude.identity, paneId: claude.identity.paneId, socketPath: claude.identity.socketPath,
    cliPid: claude.cliPid!, startedAt: '2026-12-13T10:05:00.000Z' });
  await waitFor(() => run(id).recovery?.revision !== revision);
  assert.equal(run(id).recovery?.state, 'inspect', run(id).recovery?.detail);
  assert.match(run(id).recovery!.detail, /cannot verify the finished turn/);
  assert.equal(plane.workflow.owner(saved.lockKey), id);
  assert.equal(sent.length, 2);
  // Simulate an adapter that can verify the full interval for the exact source turns.
  let codexTurn: string | null = null;
  plane.launches.recoveryActivity = async member => {
    const turn = member.id === 'codex' ? codexTurn : `turn-${other}`;
    if (!turn) return null;
    return simulatedProof(member.id === 'codex' ? id : other, turn);
  };
  await assert.rejects(async () => inspect(), /Codex.*offline/);
  assert.equal(sent.length, 2);
  codexTurn = 'another-turn';
  await assert.rejects(async () => inspect(), /Codex.*does not match/);
  assert.equal(run(id).recovery?.state, 'inspect');
  assert.equal(sent.length, 2);
  codexTurn = `turn-${id}`;
  await inspect();
  assert.equal(sent.length, 3);
  assert.equal(run(id).currentCommandId, saved.currentCommandId);
  assert.equal(run(id).automaticTurns, saved.automaticTurns);
  assert.equal(plane.workflow.execution(saved.currentCommandId)!.status, 'delivered');
});
test('quiet writers block Plan approval until verification restores the same owner decision', async () => {
  recoveryPanes();
  const input = request(), id = input.requestId; await plane.submitPlan(input);
  plane.config.mode = 'tmux'; // Capture the real branch in the waiting checkpoint.
  for (let n = 0; n < 4; n++) {
    const command = run(id).currentCommandId;
    const native = { ...nativeTurn(command), startedAt: `2026-12-13T10:0${n}:00.000Z` };
    await plane.recordEvent(event(command, { ...native, event: 'turn_started' }));
    publish(command); await plane.recordEvent(event(command, native));
  }
  const saved = run(id);
  await restarted('tmux');
  assert.equal(run(id).recovery?.state, 'inspect');
  assert.match(run(id).recovery!.detail, /offline/);
  await assert.rejects(plane.decidePlan(decision(id)), /settled planning boundary/);
  plane.launches.recoveryActivity = async (_, completion) => simulatedProof(completion!.commandId!);
  await plane.action({ action: 'inspect', runId: id, expectedCommandId: saved.currentCommandId,
    expectedRevision: run(id).recovery!.revision, confirmReady: true });
  assert.equal(run(id).recovery, undefined);
  assert.equal(run(id).status, 'waiting');
  assert.deepEqual(run(id).planning, saved.planning);
  assert.equal(run(id).planning!.frozen, null);
  assert.equal(plane.workflow.owner(saved.lockKey), id);
  assert.equal(sent.length, 4);
});
for (const relay of ['commit','stage'] as const) test(`recovery waits for the explicit relay choice then preserves the unsent ${relay} grant`, async () => {
  recoveryPanes(); plane.config.legacyEnabled = true;
  const input = request({ requireApproval: false }); input.implementation.relay = null;
  const id = input.requestId; await plane.submitPlan(input);
  for (let n = 0; n < 4; n++) {
    const command = run(id).currentCommandId; publish(command); await complete(command, nativeTurn(command));
  }
  await restarted(); await restarted();
  assert.equal(run(id).status, 'waiting'); assert.equal(run(id).planning!.frozen, null); assert.equal(sent.length, 4);
  plane.config.legacyEnabled = true;
  plane.workflow.claim = () => null;
  await plane.decidePlan(decision(id, {relay}));
  const saved = run(id).planning!.frozen!;
  assert.equal(saved.implementation.relay, relay);
  await restarted(); await restarted();
  assert.equal(sent.length, 5, run(id).recovery?.detail);
  assert.equal(run(id).currentCommandId, saved.transitionId);
  assert.deepEqual(run(id).planning!.frozen, saved);
  assert.equal(plane.workflow.execution(saved.transitionId)?.agentId, input.implementation.agentId);
});
test('unknown background and restart never fill a draft slot or replay assignments', async () => {
  const input = request(); await plane.submitPlan(input); publish(input.requestId); await complete(input.requestId, { backgroundState: 'unknown', settled: false });
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'running');
  const saved = run(input.requestId).planning!; plane = new ControlPlane(new Controller(config(), store, adapter));
  assert.deepEqual(run(input.requestId).planning, saved); assert.equal(sent.length, 2); assert.equal(run(input.requestId).status, 'paused');
});
test('automatic budget spans both phases and cannot be reset at agreement', async () => {
  const input = request({ requireApproval: false, turnLimit: 3 }); await plane.submitPlan(input); await finishPlan(input.requestId);
  assert.equal(run(input.requestId).automaticTurns, 3); assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).implementation, undefined); assert.equal(sent.length, 4);
});
test('manual checkpoint rechecks plan text and code baseline before granting Implementation writes', async () => {
  const input = request(); await plane.submitPlan(input); await finishPlan(input.requestId); const approval = decision(input.requestId);
  appendFileSync(run(input.requestId).planning!.planPath, 'external changes');
  await assert.rejects(plane.decidePlan(approval), /Protected planning artifact/); assert.equal(sent.length, 4); assert.equal(run(input.requestId).implementation, undefined);
});
test('planning locks exclude overlapping groups and standalone implementation runs', async () => {
  const input = request(); await plane.submitPlan(input);
  await assert.rejects(plane.submitPlan(request()), /execution owner/);
  await assert.rejects(plane.submitImplementation({ ...input.implementation, branch: input.baseline, requestId: randomUUID(), text: 'Do work', kind: 'work', autoContinue: true, turnLimit: 20, confirmReady: true }), /execution owner/);
});
test('planning request validation rejects stale roster, oversized groups and implicit branch authorization', async () => {
  assert.throws(() => parsePlan({ ...request(), requireApproval: undefined }));
  const input = request(); assert.throws(() => parsePlan({ ...input, implementation: { ...input.implementation, branch: undefined } }));
  await assert.rejects(plane.submitPlan({ ...input, registrations: { ...input.registrations, codex: randomUUID() } }), /generation changed/);
  assert.throws(() => parsePlanDecision({ runId: input.requestId, action: 'approve', confirmReady: true }));
  store.saveGroup({ ...group, id: 'oversized', members: ['codex', 'claude', 'third'] }); await assert.rejects(plane.submitPlan({ ...input, groupId: 'oversized' }), /two distinct planners/);
});
test('a planner that objects and edits cannot transfer ownership', async () => {
  const input = request(); await plane.submitPlan(input);
  for (let i = 0; i < 3; i++) { const id = run(input.requestId).currentCommandId; publish(id); await complete(id); }
  const id = run(input.requestId).currentCommandId; publish(id, 'unapproved edits', { outcome: 'object', reason: 'Reject this approach' }); await complete(id);
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /must not edit/); assert.equal(sent.length, 4);
});
test('blocked result without a draft and a changed live CLI remain incomplete', async () => {
  const input = request(); await plane.submitPlan(input); const turn = plane.workflow.execution(input.requestId)!.planning!;
  writeFileSync(turn.resultPath, JSON.stringify({ identity: turn.identity, outcome: 'blocked', outputHash: null, model: 'unknown', summary: 'Cannot write the draft', reason: 'Permission is unavailable.' }));
  await complete(input.requestId); assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /Permission is unavailable/);
  assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'running');
  await plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true });
  const next = request(); await plane.submitPlan(next); publish(next.requestId); adapter.foregrounds.set('codex', '99999'); await complete(next.requestId);
  assert.equal(run(next.requestId).status, 'paused'); assert.equal(run(next.requestId).planning!.drafts.codex!.status, 'running'); assert.equal(sent.length, 4);
});
test('pause records a settled planning result without scheduling another planner', async () => {
  const input = request(); await plane.submitPlan(input); plane.workflow.pause(input.requestId); publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'finalized'); assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 2);
});
test('completion before transport return is buffered and consumed once with the captured draft', async () => {
  const input = request(); const send = adapter.send.bind(adapter);
  adapter.send = async (session, text) => {
    await send(session, text);
    if (sent.length === 1) { publish(input.requestId); const receipt = await complete(input.requestId); assert.match(receipt.reason, /Buffered/); assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'running'); }
  };
  await plane.submitPlan(input); assert.equal(run(input.requestId).planning!.drafts.codex!.status, 'finalized'); assert.equal(sent.length, 2);
});
test('registered unselected prompts pause planning instead of allowing a conflicting writer', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] }); const input = request({ groupId: solo.id }); await plane.submitPlan(input);
  const other = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  await plane.recordEvent({ event: 'turn_started', source: 'claude', paneId: other.identity.paneId, socketPath: other.identity.socketPath, identity: other.identity, prompt: 'desktop work' });
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /Another prompt started/); assert.equal(sent.length, 1);
});
test('a changed code baseline or branch never inherits approval of a clean plan', async () => {
  const input = request(); await plane.submitPlan(input); await finishPlan(input.requestId);
  appendFileSync(join(root, 'app.txt'), 'desktop edit'); await assert.rejects(plane.decidePlan(decision(input.requestId)), /app.txt/);
  git('add', 'app.txt'); git('commit', '-m', 'desktop edit'); await assert.rejects(plane.decidePlan(decision(input.requestId)), /baseline/);
  assert.equal(run(input.requestId).implementation, undefined); assert.equal(sent.length, 4);
});
test('finalized peer drafts and unassigned plan.md are protected before the draft barrier', async () => {
  const input = request(); await plane.submitPlan(input); publish(input.requestId); await complete(input.requestId);
  const next = run(input.requestId).currentCommandId; publish(next);
  appendFileSync(run(input.requestId).planning!.drafts.codex!.path, 'external interference'); await complete(next);
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).planning!.drafts.claude!.status, 'running'); assert.equal(sent.length, 2);
});
test('checkpoint restart preserves captured text, roster, endorsements and ownership without dispatch', async () => {
  recoveryPanes();
  const input = request(); await plane.submitPlan(input);
  for (let n = 0; n < 4; n++) {
    const command = run(input.requestId).currentCommandId; publish(command); await complete(command, nativeTurn(command));
  }
  const saved = run(input.requestId).planning;
  plane = new ControlPlane(new Controller(config(), store, adapter)); assert.deepEqual(run(input.requestId).planning, saved);
  await plane.recovered;
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, 4);
  assert.equal(plane.workflow.owner(run(input.requestId).lockKey), input.requestId);
  await plane.decidePlan(decision(input.requestId));
  assert.equal(sent.length, 5); assert.equal(run(input.requestId).planning!.frozen!.authority, 'human');
});
test('v5 upgrade preserves stored runs and groups and marks phase-aware data as incompatible with older schedulers', async () => {
  // Upgrades start from a settled store (ADR-0024; refusal is covered in registry.test.ts): the human took this run over first.
  const input = request(); await plane.submitPlan(input); plane.workflow.takeover(input.requestId); const saved = run(input.requestId); const groups = store.groups();
  store.db.pragma('user_version = 5'); store.close(); store = new Store(join(directory, 'metadata'));
  assert.equal(store.db.pragma('user_version', { simple: true }), STORE_SCHEMA); assert.deepEqual(store.groups(), groups);
  const record = store.db.prepare('SELECT value FROM workflow_runs WHERE id=?').get(input.requestId) as { value: string };
  assert.deepEqual(JSON.parse(record.value), saved);
});
test('manual plan-to-code transition retains initial review intent and protects the frozen planning artifacts', async () => {
  const input = request({ autoContinue: false }); await plane.submitPlan(input);
  for (let i = 0; i < 4; i++) {
    const id = run(input.requestId).currentCommandId; publish(id); await complete(id);
    if (i > 0 && i < 3) await plane.action({ runId: input.requestId, action: 'continue', expectedCommandId: id, confirmReady: true });
  }
  await plane.decidePlan(decision(input.requestId)); const worker = run(input.requestId).currentCommandId;
  const { identity, resultPath } = plane.workflow.execution(worker)!.implementation!;
  appendFileSync(join(root, 'app.txt'), 'implementation');
  writeFileSync(resultPath, JSON.stringify({ ...identity, model: 'unknown', decision: null, reason: null, needsHuman: false, summary: 'Code proposal', checks: [] }));
  git('add', 'app.txt'); git('commit', '-m', 'implementation proposal'); await complete(worker);
  assert.equal(sent.length, 6); assert.equal(plane.workflow.execution(run(input.requestId).currentCommandId)!.implementation!.identity.action, 'review_and_improve');
  const frozen = run(input.requestId).planning!.frozen!; appendFileSync(run(input.requestId).planning!.planPath, 'attempted approval bypass');
  await complete(run(input.requestId).currentCommandId); assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /Protected planning artifact/);
  assert.deepEqual(run(input.requestId).planning!.frozen, frozen);
});
for (const count of [3, 5]) test(`N-shaped model requires all ${count} drafts and current-version endorsements without enabling larger UI groups`, () => {
  const members = Array.from({ length: count }, (_, i) => `agent-${i}`); const base = store.sessions()[0] as ManagedSession;
  const participants = members.map((id) => ({ ...base, id, registrationId: randomUUID() })); const p = newPlanning(request(), { ...group, members }, participants, participants.slice(0, 2), root, join(directory, 'plans'));
  function result(id: string, action: 'draft' | 'synthesize' | 'review', text = 'version one') {
    const identity = { schema: 1 as const, phase: 'plan' as const, runId: p.request.requestId, commandId: p.drafts[id]!.commandId, epoch: 1, briefRevision: 1, rosterRevision: 1, policyRevision: 1,
      agentId: id, registrationId: participants.find((m) => m.id === id)!.registrationId, action, baseline: p.request.baseline.head, outputPath: action === 'draft' ? p.drafts[id]!.path : p.planPath, inputRevision: p.current?.revision ?? null, inputHash: p.current?.hash ?? null };
    const document = { text, hash: planHash(text) }; consumePlan(p, { document, result: { identity, outcome: action === 'review' ? 'accept' : 'complete', outputHash: document.hash, summary: 'model fixture', model: 'unknown', reason: null } });
  }
  for (const id of members.slice(0, -1)) { result(id, 'draft'); assert.equal(p.step, 'drafts'); }
  result(members.at(-1)!, 'draft'); assert.equal(p.step, 'synthesis'); result(members[0]!, 'synthesize');
  for (const id of members.slice(1, -1)) { result(id, 'review'); assert.equal(planAgreed(p), false); }
  result(members.at(-1)!, 'review', 'version two'); assert.deepEqual(p.endorsements, { [members.at(-1)!]: 2 });
  for (const id of members.slice(0, -1)) result(id, 'review', 'version two'); assert.ok(planAgreed(p));
});

test('copy mode in the completed planner does not discard its document or block the other planner', async () => {
  const input = request(); await plane.submitPlan(input); publish(input.requestId);
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async (id) => ({ ...await inspect(id), ...(id === '%0' ? { inMode: true } : {}) });
  adapter.preflight = async (session?: SessionRegistration) => { assert.ok(session); assertIdentity(session, await adapter.inspect(session.identity.paneId)); };
  await complete(input.requestId);
  assert.ok(run(input.requestId).planning!.drafts.codex!.document);
  assert.equal(sent.length, 2); assert.equal(run(input.requestId).status, 'running');
  assert.equal(plane.workflow.execution(run(input.requestId).currentCommandId)!.agentId, 'claude');
});

test('input at final Plan turn holds preauthorized Implementation until checkpoint review', async () => {
  plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  const list = adapter.listPanes.bind(adapter); adapter.listPanes = async () => (await list()).filter((p) => p.identity.paneId === '%0');
  const input = request({ requireApproval: false }); await plane.submitPlan(input);
  const commandId = run(input.requestId).currentCommandId; const p = run(input.requestId).participants[0]!;
  await plane.recordEvent(event(commandId, { event: 'turn_started' }));
  await plane.submitInteraction({ requestId: randomUUID(), runId: input.requestId, commandId, agentId: p.id, registrationId: p.registrationId,
    sessionId: `session-${p.id}`, sourceTurnId: `turn-${commandId}`, expectedRevision: 0, confirmPresent: true, purpose: 'detail', text: 'Include the validation steps.' });
  publish(commandId); await complete(commandId, nativeTurn(commandId));
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).implementation, undefined); assert.equal(sent.length, 2);
  await assert.rejects(plane.decidePlan(decision(input.requestId)), /settled planning boundary/i);
  const cp = plane.interactions.checkpoint(input.requestId)!; assert.ok(cp);
  await plane.reconcileCheckpoint({ requestId: randomUUID(), runId: input.requestId, commandId, expectedRevision: cp.revision, action: 'review_input', confirmReady: true });
  assert.ok(run(input.requestId).implementation); assert.equal(sent.length, 3);
});

test('restoring a waiting Plan sends nothing and blocks even an already pending automatic approval', async () => {
  plane.removeGroup(group.id); group = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  const list = adapter.listPanes.bind(adapter); adapter.listPanes = async () => (await list()).filter((p) => p.identity.paneId === '%0');
  const input = request({ requireApproval: false }); input.implementation.branch = null;
  await plane.submitPlan(input); publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'waiting'); const cp = plane.interactions.checkpoint(input.requestId)!; assert.ok(cp);
  const external = event(input.requestId, { commandId: undefined, sourceTurnId: 'outside', prompt: 'Read the plan', cliPid: '100', startedAt: new Date(Date.parse(cp.capturedAt) + 1).toISOString(), event: 'turn_started' });
  await plane.recordEvent(external); await plane.recordEvent({ ...external, event: 'turn_complete' });
  const settled = plane.interactions.checkpoint(input.requestId)!;
  await plane.reconcileCheckpoint({ requestId: randomUUID(), runId: input.requestId, commandId: input.requestId, expectedRevision: settled.revision, action: 'restore', confirmReady: true });
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, 1); assert.equal(run(input.requestId).automaticTurns, 0);
  const approve = decision(input.requestId, { branch: { branch: 'task/fixture', head: input.baseline.head } });
  await assert.rejects(plane.decidePlan(approve, 'automatic'), /not preauthorized/); assert.equal(sent.length, 1);
  await plane.decidePlan(approve); assert.ok(run(input.requestId).implementation); assert.equal(sent.length, 2);
});

test('shared brief images reach every planner and a text-only revision, are frozen with the plan, and reach the approved implementation', async () => {
  const image = await plane.attachments.upload(upload(root, png()));
  const input = request({ attachments: [image.id] });
  await plane.submitPlan(input);
  const planning: string[] = [];
  while (run(input.requestId).status === 'running') { const command = run(input.requestId).currentCommandId; planning.push(command); publish(command); await complete(command); }
  assert.equal(run(input.requestId).status, 'waiting'); assert.ok(planning.length >= 3);
  const frozen = run(input.requestId).attachments!;
  assert.deepEqual(frozen.map((a) => [a.id, a.sha256]), [[image.id, image.sha256]]);
  for (const id of planning) assert.deepEqual(assignment(id).attachments, frozen);
  assert.equal(assignment(planning[0]!).drafts, undefined, 'independent drafts still withhold peers');
  // Request changes stays text-only: the brief revision changes, the image set does not.
  await plane.decidePlan(decision(input.requestId, { action: 'changes', text: 'Also cover the empty state.', agentId: 'codex' }));
  const revise = run(input.requestId).currentCommandId;
  assert.equal(assignment(revise).identity.action, 'revise'); assert.deepEqual(assignment(revise).attachments, frozen);
  publish(revise); await complete(revise);
  while (run(input.requestId).status === 'running') { const command = run(input.requestId).currentCommandId; publish(command); await complete(command); }
  await plane.decidePlan(decision(input.requestId));
  const r = run(input.requestId);
  assert.ok(r.implementation); assert.deepEqual(r.planning!.frozen!.attachments, frozen);
  const work = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${r.currentCommandId}.json`), 'utf8'));
  assert.deepEqual(work.attachments, frozen); assert.deepEqual(work.frozenPlan.attachments, frozen);
  assert.ok(sent.every((text) => !text.includes(frozen[0]!.path)), 'no image path is typed into a correlated prompt');
  await assert.rejects(plane.attachments.remove(image.id), /may already have been used/);
});

test('explicit Background risk delegation freezes its own authority and preserves the human-only Plan setting', async () => {
  const { withBackgroundAuthorization } = await import('../src/server/background/action-context.ts');
  const input = request({ requireApproval: true }); await plane.submitPlan(input); await finishPlan(input.requestId);
  assert.equal(run(input.requestId).status, 'waiting');
  const authority = { actionId: randomUUID(), decision: 'policy' as const, policyRevision: 7, at: new Date().toISOString() };
  const before = run(input.requestId).automaticTurns;
  await withBackgroundAuthorization(authority, () => plane.decidePlan(decision(input.requestId)));
  const frozen = run(input.requestId).planning!.frozen!;
  assert.equal(frozen.authority, 'background'); assert.deepEqual(frozen.backgroundAuthorization, authority);
  assert.equal(frozen.automaticPolicy.requireApproval, true); assert.equal(run(input.requestId).automaticTurns, before + 1);
});

test('Background plan guidance, pause and takeover do not claim a human performed those decisions', async () => {
  const { withBackgroundAuthorization } = await import('../src/server/background/action-context.ts');
  const input = request(); await plane.submitPlan(input); await finishPlan(input.requestId);
  const authority = { actionId: randomUUID(), decision: 'policy' as const, policyRevision: 1, at: new Date().toISOString() };
  await withBackgroundAuthorization(authority, () => plane.decidePlan(decision(input.requestId, { action: 'changes', text: 'Cover the missing recovery case.', agentId: 'codex' })));
  assert.match(run(input.requestId).planning!.brief, /Background under the owner’s saved permission changes/);
  withBackgroundAuthorization(authority, () => plane.workflow.pause(input.requestId));
  assert.match(run(input.requestId).reason, /Paused by Background/);
  withBackgroundAuthorization(authority, () => plane.workflow.takeover(input.requestId));
  assert.match(run(input.requestId).reason, /Background under the owner’s saved permission takeover/);
});
