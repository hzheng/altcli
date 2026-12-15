import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, STORE_SCHEMA } from '../src/server/store.ts';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { AgentActivityTracker } from '../src/server/agent-activity.ts';
import { newAgent, saveAgent } from '../src/server/agent-records.ts';
import { terminalHost } from '../src/server/terminal-gateway.ts';
import { MockAdapter, mockSessions } from '../src/server/adapters/mock.ts';
import { loadConfig } from '../src/server/config.ts';
import { resolveWorktree, worktreeFingerprint } from '../src/server/worktree.ts';
import { archiveCommit, assertWorktreeInput, branchState, squashCandidate, taskBaseline } from '../src/server/commit-handoff.ts';
import { WorkflowStore } from '../src/server/workflow-store.ts';
import { withBackgroundAuthorization } from '../src/server/background/action-context.ts';
import { parseGroup, parseImplementation, parseStandalone, parseReviewPreview } from '../src/core/implementation-validation.ts';
import { parseActivityReset, parseHook, parseRunAction } from '../src/core/workflow-validation.ts';
import { assertIdentity } from '../src/core/policy.ts';
import type { SessionRegistration } from '../src/contracts/api.ts';
import { codexCompletion, codexStartState } from '../../hooks/protocol.mjs';
import { acquireKeyboard } from './lib/keyboard.ts';
import { png, upload } from './lib/images.ts';
import { recordManagedPanes } from './lib/managed-launch.ts';
import type { Group, HandoffEntry, ImplementationStart } from '../src/contracts/implementation.ts';
import type { WorktreeRenameConfirm } from '../src/contracts/projects.ts';
import type { HookEvent, ManagedSession, StartInput } from '../src/contracts/workflow.ts';

// Real Git and SQLite in disposable directories; terminal delivery and lifecycle evidence are simulated.
let directory: string; let root: string; let store: Store; let adapter: MockAdapter; let plane: ControlPlane;
let group: Group; let sent: string[];
const config = () => loadConfig({ ALTCLI_ADAPTER: 'mock', ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'metadata') });
function git(...args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
beforeEach(async () => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'altcli-implementation-'))); root = join(directory, 'repo'); mkdirSync(root);
  git('init', '-b', 'main'); writeFileSync(join(root, 'app.txt'), 'baseline\n'); git('add', 'app.txt'); git('commit', '-m', 'baseline');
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
  plane = new ControlPlane(new Controller(config(), store, adapter));
  group = await plane.createGroup({ name: 'Implementation', members: ['codex', 'claude'] });
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
function request(more: Partial<ImplementationStart> = {}): ImplementationStart {
  const selected = store.groups().find((g) => g.id === (more.groupId ?? group.id))!;
  return { requestId: randomUUID(), groupId: group.id, groupRevision: selected.revision,
    registrations: Object.fromEntries(selected.members.map((id) => [id, (store.sessions().find((s) => s.id === id) as ManagedSession).registrationId])), agentId: 'codex', kind: 'work', text: 'Implement the task', handoff: true,
    policy: 'peer', autoContinue: true, turnLimit: 20, branch: { branch: git('branch', '--show-current'), head: git('rev-parse', 'HEAD') }, confirmReady: true, ...more };
}
/** Confirms the checkout's current uncommitted changes as the browser does after displaying them; the same object stays a duplicate. */
async function confirmChanges(input: ImplementationStart): Promise<ImplementationStart> { input.existingChanges = await worktreeFingerprint(root); return input; }
/** Publish as the skill describes: the result file outside the checkout, a commit only when the checkout has content to commit,
 * and the same line mirrored into the tracked log when the run keeps one. Returns HEAD afterwards. */
function publish(id: string, changes = false, fields: Partial<HandoffEntry> = {}): string {
  const turn = plane.workflow.execution(id)!; const { logPath } = plane.workflow.run(turn.runId)!.implementation!;
  const entry: HandoffEntry = { ...turn.implementation!.identity, model: 'unknown', decision: turn.implementation!.identity.action === 'work' ? null : 'accept', reason: null, needsHuman: false, summary: 'Fixture result', checks: ['fixture check passed'], ...fields };
  writeFileSync(turn.implementation!.resultPath, JSON.stringify(entry));
  if (changes) appendFileSync(join(root, 'app.txt'), `${id}\n`);
  if (logPath) appendFileSync(join(root, logPath), `${JSON.stringify(entry)}\n`);
  git('add', '-A'); if (git('diff', '--cached', '--name-only')) git('commit', '-m', `handoff ${id}`);
  return git('rev-parse', 'HEAD');
}
const journal = () => plane.workflow.journal(root);
function event(id: string, more: Partial<HookEvent> = {}): HookEvent {
  const turn = plane.workflow.execution(id)!; const participant = plane.workflow.run(turn.runId)!.participants.find((p) => p.id === turn.agentId)!;
  return { commandId: id, event: 'turn_complete', source: participant.agentType, sourceTurnId: `turn-${id}`, sessionId: `session-${participant.id}`,
    paneId: participant.identity.paneId, socketPath: participant.identity.socketPath, identity: participant.identity, prompt: turn.wireText, backgroundState: 'clear', settled: true, ...more };
}
async function complete(id: string, more: Partial<HookEvent> = {}) {
  const input = event(id, more);
  if (input.source === 'claude') await plane.recordEvent({ ...input, event: 'turn_started' });
  return plane.recordEvent(input);
}
const run = (id: string) => plane.workflow.run(id)!;

test('commit relay replaces the reviewer draft and never replays the initial delivery', async () => {
  const options: boolean[] = [];
  adapter.send = async (_session, text, consent) => { sent.push(text); options.push(consent?.replaceDraft === true); };
  const input = request({ replaceDraft: true });
  assert.deepEqual(parseImplementation(input), input);
  assert.throws(() => parseImplementation({ ...input, replaceDraft: 'yes' }), /replaceDraft must be a boolean/);
  const first = await plane.submitImplementation(input);
  assert.equal(first.status, 'delivered'); assert.equal(plane.workflow.execution(first.id)!.input.replaceDraft, true);
  await plane.submitImplementation(input); assert.deepEqual(options, [true]);
  await assert.rejects(plane.submitImplementation({ ...input, replaceDraft: false }), /another implementation request/);
  publish(first.id, true); await complete(first.id);
  assert.deepEqual(options, [true, true]);
  assert.equal(plane.workflow.execution(run(first.id).currentCommandId)!.input.replaceDraft, undefined);
});

test('plain Send carries explicit draft consent and keeps uncertainty without retrying a failed replacement', async () => {
  const input = { ...instruction(), replaceDraft: true };
  assert.deepEqual(parseStandalone(input), input);
  assert.throws(() => parseStandalone({ ...input, replaceDraft: 'yes' }), /replaceDraft must be a boolean/);
  let attempts = 0;
  adapter.send = async (_session, _text, options) => { assert.equal(options?.replaceDraft, true); attempts++; throw Error('replacement transport failed'); };
  const result = await plane.submitStandalone(input);
  assert.equal(result.status, 'uncertain'); assert.equal(run(input.requestId).status, 'paused');
  assert.equal(plane.workflow.owner(run(input.requestId).lockKey), input.requestId);
  await plane.submitStandalone(input); assert.equal(attempts, 1);
});
test('a plain Send refused before delivery ends its run and releases the checkout without a takeover', async () => {
  // Admission passes; the refusal comes at dispatch, after the run has claimed the checkout.
  const preflight = adapter.preflight.bind(adapter); adapter.preflight = async () => { if (plane.workflow.runs().length) throw Error('Executable missing.'); };
  const input = instruction(); const result = await plane.submitStandalone(input);
  assert.equal(result.status, 'rejected'); assert.equal(sent.length, 0);
  assert.equal(run(input.requestId).status, 'completed'); assert.match(run(input.requestId).reason, /^Executable missing\. Nothing was sent/);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), null); assert.equal(store.activeFor(root), null);
  assert.deepEqual(await plane.submitStandalone(input), result); assert.equal(sent.length, 0);
  adapter.preflight = preflight;
  assert.equal((await plane.submitStandalone(instruction())).status, 'delivered'); assert.equal(sent.length, 1);
});

async function keyboardStart() {
  const input=request();const session=store.sessions().find(s=>s.id==='codex') as ManagedSession;
  const manual=await plane.terminals.services.begin({protocol:2,target:{agentId:session.id,registrationId:session.registrationId},clientInstanceId:randomUUID(),cols:80,rows:24},randomUUID(),randomUUID());
  const released=plane.authority.release(manual.id,manual.writers[0]!.connectionId,'Fixture release');
  const settled=await plane.reconcileManual({requestId:randomUUID(),manualSessionId:manual.id,expectedRevision:released.revision,confirmReady:true},input.requestId);
  return {...input,keyboardSettlement:{manualSessionId:manual.id,revision:settled.revision}};
}
async function externalKeyboardWork() {
  const session=store.sessions().find(s=>s.id==='codex') as ManagedSession;
  await plane.recordEvent({source:'codex',event:'turn_started',paneId:session.identity.paneId,socketPath:session.identity.socketPath,identity:session.identity,prompt:'External work after keyboard settlement',sessionId:'external',sourceTurnId:randomUUID(),startedAt:new Date().toISOString(),cliPid:session.cliPid!});
}
test('keyboard settlement rejects changed activity before implementation claims or creates a branch',async()=>{
  const input=await keyboardStart();input.branch.newBranch='task/new';await externalKeyboardWork();
  await assert.rejects(plane.submitImplementation(input),/settlement.*changed/i);
  assert.deepEqual(sent,[]);assert.deepEqual(plane.workflow.runs(),[]);assert.equal(git('branch','--list','task/new'),'');
});
test('keyboard settlement is checked again before branch setup after admission',async t=>{
  const input=await keyboardStart();input.branch.newBranch='task/new';let changed=false;
  t.mock.method(adapter,'preflight',async()=>{if(plane.workflow.runs().length&&!changed){changed=true;await externalKeyboardWork();}});
  await assert.rejects(plane.submitImplementation(input),/settlement.*changed/i);
  assert.equal(changed,true);assert.deepEqual(sent,[]);assert.equal(git('branch','--list','task/new'),'');
  assert.equal(run(input.requestId).status,'paused');
});
test('keyboard settlement authorizes only the initial turn and does not block its correlated successor',async()=>{
  const input=await keyboardStart();
  assert.deepEqual(parseImplementation(input),input);
  const first=await plane.submitImplementation(input);assert.equal(first.status,'delivered');
  publish(first.id,true);await complete(first.id);
  assert.equal(sent.length,2);assert.notEqual(run(first.id).currentCommandId,first.id);assert.equal(run(first.id).status,'running');
});

for (const mode of ['inMode', 'synchronized'] as const) test(`a selected peer in ${mode} remains visible but blocks implementation before dispatch`, async () => {
  const initial = (await plane.state()).groups.find(g => g.id === group.id)!;
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async id => ({ ...await inspect(id), ...(id === '%1' ? { [mode]: true } : {}) });
  assert.deepEqual((await plane.state()).groups.find(g => g.id === group.id), initial);
  await assert.rejects(plane.submitImplementation(request()), /copy mode|synchronized/);
  assert.deepEqual(sent, []);
  assert.deepEqual(plane.workflow.runs(), []);
});

const claudeNative = { cliPid: '101', startedAt: '2026-09-25T01:00:00.000Z' };
const recheck = (id: string) => ({ runId: id, action: 'recheck' as const, confirmReady: true as const, expectedCommandId: id, expectedRevision: run(id).blockedHandoff!.revision });
async function blockedClaude(clear = false) {
  const input = request({ agentId: 'claude' }); await plane.submitImplementation(input);
  const sha = publish(input.requestId, true);
  await plane.recordEvent(event(input.requestId, { ...claudeNative, event: 'turn_started' }));
  const active = event(input.requestId, { ...claudeNative, completionSequence: 1, backgroundState: 'active', backgroundSummary: { tasks: 1, crons: 0, taskTypes: ['local_bash'] } });
  const receipt = await plane.recordEvent(active);
  assert.equal(receipt.completion, 'pending');
  if (clear) await plane.recordEvent(event(input.requestId, { ...claudeNative, completionSequence: 2 }));
  return { input, sha, active };
}
async function restartController(mode: 'mock' | 'tmux' = 'mock') {
  await plane.terminals.shutdown();
  store.close(); store = new Store(join(directory, 'metadata'));
  plane = new ControlPlane(new Controller({ ...config(), mode }, store, adapter));
  await plane.recovered;
}
const codexNative = { ...claudeNative, cliPid: '100' };
for (const point of ['planned','claimed','delivered','buffered'] as const) {
  test(`recovery after shutdown with a ${point} work command never repeats a possible delivery`, async () => {
    checkpointPanes();
    const input = request(), id = input.requestId;
    if (point === 'planned' || point === 'claimed') {
      const claim = plane.workflow.claim.bind(plane.workflow);
      plane.workflow.claim = () => null;
      await assert.rejects(plane.submitImplementation(input), /pending or paused/);
      if (point === 'claimed') assert.equal(claim(id)?.status, 'dispatching');
    } else {
      plane.workflow.delivered = () => {}; // The transport receipt committed first.
      await plane.submitImplementation(input);
      assert.equal(plane.workflow.execution(id)!.status, 'dispatching');
      if (point === 'buffered') {
        publish(id, true);
        assert.match(plane.workflow.receive(event(id, codexNative)).reason, /Buffered/);
      }
    }
    await restartController(); await restartController();
    assert.equal(plane.workflow.owner(run(id).lockKey), id);
    if (point === 'claimed') {
      assert.equal(plane.workflow.execution(id)!.status, 'uncertain');
      assert.match(run(id).reason, /may have occurred/);
      assert.equal(sent.length, 0);
      return;
    }
    if (point !== 'buffered') {
      assert.equal(sent.length, 1, run(id).recovery?.detail);
      assert.equal(plane.workflow.execution(id)!.status, 'delivered');
      publish(id, true);
      await complete(id, codexNative);
    }
    assert.equal(sent.length, 2, run(id).recovery?.detail);
    const review = run(id).currentCommandId;
    assert.equal(plane.workflow.execution(review)!.agentId, 'claude');
    assert.equal(journal().length, 1);
    await restartController();
    publish(review); await complete(review, claudeNative);
    assert.equal(run(id).status, 'completed', run(id).recovery?.detail);
    assert.equal(journal().length, 2);
    assert.equal(sent.length, 2);
    assert.equal(plane.workflow.owner(run(id).lockKey), null);
  });
}
for (const change of ['none', 'journal', 'HEAD'] as const) {
  test(`recovery revalidates the saved peer review against Git and the journal after restart (change=${change})`, async () => {
    checkpointPanes();
    const input = request(), id = input.requestId;
    await plane.submitImplementation(input);
    const proposed = publish(id, true);
    plane.workflow.claim = () => null; // Stop after publication and the atomic grant.
    await complete(id, codexNative);
    const saved = run(id), review = plane.workflow.execution(saved.currentCommandId)!;
    assert.equal(review.status, 'planned'); assert.equal(review.implementation!.identity.reviewHead, proposed);
    if (change === 'journal') store.db.prepare('DELETE FROM handoff_journal WHERE command_id=?').run(id);
    if (change === 'HEAD') {
      appendFileSync(join(root, 'app.txt'), 'later change\n');
      git('commit', '-am', 'unexpected commit after publication');
    }
    await restartController(); await restartController();
    assert.equal(run(id).currentCommandId, review.commandId);
    assert.equal(run(id).automaticTurns, saved.automaticTurns);
    assert.equal(plane.workflow.owner(saved.lockKey), id);
    if (change === 'none') {
      assert.equal(sent.length, 2, run(id).recovery?.detail);
      assert.equal(plane.workflow.execution(review.commandId)!.status, 'delivered');
    } else {
      assert.equal(sent.length, 1);
      assert.equal(run(id).recovery?.state, 'inspect');
      assert.equal(plane.workflow.execution(review.commandId)!.status, 'planned');
    }
  });
}
test('ordered Claude completion waits for every checkout writer, then relays once on fresh clear evidence', async () => {
  const { input, sha, active } = await blockedClaude(); const id = input.requestId;
  assert.equal(run(id).blockedHandoff!.publishedSha, sha); assert.equal(journal().length, 0);
  assert.deepEqual(run(id).blockedHandoff!.backgroundSummary, active.backgroundSummary);
  const stale = recheck(id);
  await assert.rejects(async () => plane.action(stale), /correlated clear completion/);
  const clear = event(id, { ...claudeNative, completionSequence: 3 });
  assert.equal((await plane.recordEvent(clear)).completion, 'finished');
  const revision = run(id).blockedHandoff!.revision;
  await plane.recordEvent(active); // duplicate older receipt
  await plane.recordEvent({ ...active, completionSequence: 2 }); // previously unseen older observation
  await plane.recordEvent(clear); // exact retry after a lost response
  assert.equal(run(id).blockedHandoff!.revision, revision);
  assert.equal(run(id).status, 'paused'); assert.equal(sent.length, 1);
  await assert.rejects(async () => plane.action(stale), /current completion evidence/);
  const action = recheck(id);
  await assert.rejects(async () => plane.action(action), /Every checkout pane/);
  checkpointPanes();
  const results = await Promise.allSettled([plane.action(action), plane.action(action)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(sent.length, 2); assert.equal(journal().length, 1); assert.equal(run(id).implementation!.candidateSha, sha);
  assert.equal(plane.workflow.execution(run(id).currentCommandId)!.agentId, 'codex');
  await assert.rejects(async () => plane.action(action), /current completion evidence/); assert.equal(sent.length, 2);
});
for (const invalidation of ['pause', 'restart', 'new prompt', 'changed worker', 'dirty checkout', 'changed publication', 'manual input'] as const) {
  test(`blocked handoff recheck refuses ${invalidation} and retains ownership`, async () => {
    const { input } = await blockedClaude(true); const id = input.requestId; const action = recheck(id);
    if (invalidation === 'pause') plane.action({ runId: id, action: 'pause' });
    if (invalidation === 'restart') {
      store.close(); store = new Store(join(directory, 'metadata')); plane = new ControlPlane(new Controller(config(), store, adapter));
    }
    if (invalidation === 'new prompt') await plane.recordEvent(event(id, { ...claudeNative, event: 'turn_started', commandId: undefined, sourceTurnId: 'unrelated', prompt: 'unrelated input' }));
    if (invalidation === 'changed worker') adapter.foregrounds.set('claude', '999');
    if (invalidation === 'dirty checkout') appendFileSync(join(root, 'app.txt'), 'uncommitted writer\n');
    if (invalidation === 'changed publication') writeFileSync(plane.workflow.execution(id)!.implementation!.resultPath, '{}');
    if (invalidation === 'manual input') plane.workflow.beginKeyboard(id);
    await assert.rejects(async () => plane.action(action));
    assert.equal(sent.length, 1); assert.equal(run(id).status, 'paused'); assert.equal(journal().length, 0);
    assert.equal(plane.workflow.owner(`${root}/.git/index`), id);
  });
}
test('activity racing the publication recheck cannot dispatch', async () => {
  const { input } = await blockedClaude(true); const id = input.requestId; const action = recheck(id);
  const inspect = adapter.inspect.bind(adapter); let raced = false;
  adapter.inspect = async pane => {
    if (!raced) { raced = true; await plane.recordEvent(event(id, { ...claudeNative, completionSequence: 3, backgroundState: 'active' })); }
    return inspect(pane);
  };
  await assert.rejects(async () => plane.action(action), /activity invalidated/);
  assert.equal(run(id).blockedHandoff!.backgroundState, 'active'); assert.equal(sent.length, 1);
});
test('conflicting payload at one completion sequence requires reconciliation even after a later clear Stop', async () => {
  const { input, active } = await blockedClaude(); const id = input.requestId; const action = recheck(id);
  const conflict = await plane.recordEvent({ ...active, backgroundState: 'clear' });
  assert.equal(conflict.accepted, false); assert.match(conflict.reason, /identity conflict/);
  assert.equal(run(id).blockedHandoff, undefined);
  await plane.recordEvent(event(id, { ...claudeNative, completionSequence: 2 }));
  await assert.rejects(async () => plane.action(action), /current completion evidence/);
  assert.equal(run(id).status, 'paused'); assert.equal(sent.length, 1);
});
test('Codex recheck obtains fresh process evidence without replaying its completion or command', async () => {
  checkpointPanes(); const input = request(); await plane.submitImplementation(input); publish(input.requestId, true);
  adapter.trees.set('codex', [{ pid: '900', command: 'node' }]);
  await complete(input.requestId, { cliPid: '100', startedAt: claudeNative.startedAt, backgroundState: 'unknown' });
  const action = recheck(input.requestId);
  await assert.rejects(async () => plane.action(action), /correlated clear completion/);
  adapter.trees.set('codex', []);
  await plane.action(action); assert.equal(sent.length, 2); assert.equal(journal().length, 1);
});
test('recovery decisions require one valid operation and the exact displayed command and revision', () => {
  const keys = { runId: randomUUID(), expectedCommandId: randomUUID(), expectedRevision: randomUUID(), confirmReady: true };
  for (const action of ['resume','inspect']) {
    assert.deepEqual(parseRunAction({ ...keys, action }), { ...keys, action });
    assert.throws(() => parseRunAction({ ...keys, action, expectedRevision: undefined }));
    assert.throws(() => parseRunAction({ ...keys, action, expectedCommandId: undefined }));
    assert.throws(() => parseRunAction({ ...keys, action: [action] }));
  }
});
test('completion diagnostics and explicit recheck require the bounded contract', () => {
  assert.throws(() => parseRunAction({ runId: randomUUID(), action: 'recheck', confirmReady: true, expectedCommandId: randomUUID() }));
  const base = { source: 'claude', event: 'turn_complete', paneId: '%1' };
  for (const completionSequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => parseHook({ ...base, completionSequence }));
  assert.throws(() => parseHook({ ...base, backgroundSummary: { tasks: 1, crons: 0, taskTypes: ['private text'] } }));
  assert.throws(() => parseHook({ ...base, backgroundSummary: { tasks: 1, crons: 0, taskTypes: [], prompt: 'private' } }));
  assert.equal(parseHook({ ...base, completionSequence: 1 }).completionSequence, 1);
});

test('direct Start binds discovered solo identity without a registration step; stale consent sends nothing', async () => {
  const template = request(); plane.removeGroup(group.id); plane.remove('codex'); plane.remove('claude');
  const list = adapter.listPanes.bind(adapter); adapter.listPanes = async () => (await list()).filter((pane) => pane.identity.paneId === '%0');
  let pid = '500'; adapter.foreground = async () => pid;
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  const view = await plane.state(); const solo = view.groups[0]!; const member = view.sessions[0]!;
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before); assert.deepEqual(store.sessions(), []);
  const input: ImplementationStart = { ...template, groupId: solo.id, groupRevision: solo.revision, agentId: member.id, registrations: { [member.id]: member.registrationId }, policy: 'solo', handoff: false, autoContinue: false };
  pid = '501';
  await assert.rejects(plane.submitImplementation(input), /group or registered instance changed/);
  assert.deepEqual(store.sessions(), []); assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
  const refreshed = (await plane.state()).sessions[0]!;
  const accepted = { ...input, requestId: randomUUID(), registrations: { [member.id]: refreshed.registrationId } };
  assert.equal((await plane.submitImplementation(accepted)).status, 'delivered');
  assert.equal((store.sessions()[0] as ManagedSession).registrationId, refreshed.registrationId);
  assert.equal(run(accepted.requestId).participants.length, 1); assert.equal(sent.length, 1);
  await plane.submitImplementation(accepted); assert.equal(sent.length, 1);
});

test('larger saved groups cannot bypass the Implementation execution limit', async () => {
  const template = request(); plane.removeGroup(group.id);
  await plane.register({ paneId: '%3', label: 'Third' });
  group = await plane.createGroup({ name: 'Larger', members: ['codex', 'claude', 'third'] });
  await assert.rejects(plane.submitImplementation({ ...template, ...request() }), /Collaboration requires two distinct members/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []); assert.equal((await branchState(root)).clean, true);
});
test('uncertain task-worktree creation blocks execution and agent edits on its destination', async () => {
  const action = request(); const worktree = (await resolveWorktree(root))!;
  store.saveWorktreeCreation({ input: { requestId: randomUUID(), projectId: 'fixture-project', sourceWorktreeId: 'fixture-tree',
    source: worktree, sourceHead: action.branch.head, sourceBranch: 'main', branch: 'task', path: root, confirm: true },
    status: 'uncertain', message: 'Fixture setup hold', updatedAt: new Date().toISOString() });
  await assert.rejects(plane.submitImplementation(action), /worktree creation/);
  const member = store.sessions()[0] as ManagedSession;
  await assert.rejects(plane.rename(member.id, { label: 'Changed', expectedLabel: member.label, expectedRegistrationId: member.registrationId }), /worktree creation/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});

test('one selected worker runs solo without changing the saved pair or routing to its other member', async () => {
  const input = request({ agentId: 'claude', policy: 'solo', handoff: false, autoContinue: false });
  delete input.registrations.codex;
  await assert.rejects(plane.submitImplementation({ ...input, agentId: 'codex' }), /selected group/);
  await assert.rejects(plane.submitImplementation({ ...input, handoff: true }), /Solo implementation/);
  await assert.rejects(plane.submitImplementation({ ...input, groupRevision: input.groupRevision + 1 }), /group changed/);
  await plane.submitImplementation(input);
  assert.deepEqual(run(input.requestId).participants.map(p => p.id), ['claude']);
  assert.deepEqual((await plane.state()).groups.find(g => g.id === group.id)?.members, group.members);
  publish(input.requestId, true); await complete(input.requestId);
  assert.equal(sent.length, 1); assert.equal(run(input.requestId).status, 'completed');
  assert.deepEqual(store.groups()[0], group);
});
function unpublishedTip() {
  const parent = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'original work\n'); git('commit', '-am', 'First change');
  return request({ squashLast: { parent, confirm: true } });
}
test('Squash refuses a foreign completion port before reserving the run or changing the captured snapshot', async t => {
  await managedTmuxPlane();
  const host = terminalHost(), previous = host.loopbackOrigin;
  t.after(() => { host.loopbackOrigin = previous; });
  host.loopbackOrigin = 'http://127.0.0.1:8788';
  const batch = store.launchBatches()[0]!;
  const recordPorts = (worker: Record<string, string>) => {
    for (const item of batch.items) {
      const record = newAgent(item, batch.createdAt)!;
      record.environment = record.provider === 'codex' ? worker : {};
      item.environmentDigest = createHash('sha256').update(JSON.stringify(record.environment)).digest('hex');
      saveAgent(store.db, record);
    }
    store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch), batch.requestId);
  };
  recordPorts({});
  const input = unpublishedTip();
  input.kind = 'commit'; delete input.text; appendFileSync(join(root, 'app.txt'), 'current work\n'); await confirmChanges(input);
  const snapshot = git('diff');
  const state = await plane.state();
  assert.match(state.instances.find(i => i.agentId === 'codex')!.hookPortMismatch!, /Codex reports to port 8787.*8788/);
  assert.match(state.activities!.find(a => a.agentId === 'claude')!.detail, /reports to port 8787/);
  await assert.rejects(plane.submitImplementation(input), { code: 'HOOK_PORT_MISMATCH', message: /Codex reports to port 8787/ });
  recordPorts({ ALTCLI_URL: host.loopbackOrigin });
  await assert.rejects(plane.submitImplementation(input), { code: 'HOOK_PORT_MISMATCH', message: /Claude Code reports to port 8787/ });
  assert.equal(plane.workflow.run(input.requestId), undefined);
  assert.deepEqual(sent, []); assert.equal(git('rev-parse', 'HEAD'), input.branch.head); assert.equal(git('diff'), snapshot);
  const receipt = await plane.submitImplementation({ ...input, handoff: false, autoContinue: false });
  assert.equal(receipt.status, 'delivered'); assert.equal(sent.length, 1);
});
for (const squash of [false, true]) test(`${squash ? 'Squash' : 'Commit'} refuses changes the human did not confirm before reserving anything`, async () => {
  const work = squash ? unpublishedTip() : request({ handoff: false, autoContinue: false });
  writeFileSync(join(root, 'late.txt'), 'not confirmed\n'); // displayed clean, dirty at admission
  await assert.rejects(plane.submitImplementation(work), { code: 'WORKTREE_CHANGED', message: /displayed clean/ });
  const { text: _text, ...rest } = work;
  const snapshot = await confirmChanges({ ...rest, requestId: randomUUID(), kind: 'commit' });
  appendFileSync(join(root, 'late.txt'), 'edited after confirmation\n'); // confirmed input changed before admission
  await assert.rejects(plane.submitImplementation(snapshot), { code: 'WORKTREE_CHANGED', message: /differ from what you confirmed/ });
  assert.equal(plane.workflow.run(work.requestId), undefined); assert.equal(plane.workflow.run(snapshot.requestId), undefined);
  assert.deepEqual(sent, []); assert.equal(git('rev-parse', 'HEAD'), work.branch.head);
  assert.equal(readFileSync(join(root, 'late.txt'), 'utf8'), 'not confirmed\nedited after confirmation\n');
  const fresh = await confirmChanges({ ...snapshot, requestId: randomUUID() });
  assert.equal(parseImplementation(fresh).existingChanges, fresh.existingChanges);
  for (const invalid of [{ existingChanges: 'abc' }, { kind: 'review' as const, reviewBase: fresh.branch.head }])
    assert.throws(() => parseImplementation({ ...fresh, ...invalid }), /Existing changes are confirmed by the displayed worktree fingerprint/);
  assert.equal((await plane.submitImplementation(fresh)).status, 'delivered');
  assert.equal(run(fresh.requestId).implementation!.initialWorktreeFingerprint, fresh.existingChanges);
});
for (const change of ['executable bit', 'file type', 'path list']) test(`Commit relay rejects a change to the untracked ${change} after confirmation`, async () => {
  const path = join(root, 'first');
  // Each replacement used to contribute the same bytes as the confirmed file.
  writeFileSync(path, change === 'path list' ? 'one\0second\0two' : 'link:app.txt', { mode: 0o644 });
  const snapshot = await confirmChanges(request({ kind: 'commit', text: undefined, handoff: true }));
  if (change === 'executable bit') chmodSync(path, 0o755);
  if (change === 'file type') { rmSync(path); symlinkSync('app.txt', path); }
  if (change === 'path list') { writeFileSync(path, 'one'); writeFileSync(join(root, 'second'), 'two'); }
  await assert.rejects(plane.submitImplementation(snapshot), { code: 'WORKTREE_CHANGED' });
  assert.equal(plane.workflow.run(snapshot.requestId), undefined);
  assert.deepEqual(sent, []);
});
test('Squash requires explicit consent and a sole unshared task tip, checked again before amendment', async () => {
  const read = async () => { const state = await branchState(root); return squashCandidate(root, state, await taskBaseline(root, state, [])); };
  assert.equal(await read(), undefined);
  const input = unpublishedTip();
  const parent = input.squashLast!.parent;
  assert.deepEqual(await read(), { parent, subject: 'First change' });
  assert.deepEqual(parseImplementation(input), input);
  for (const extra of [{ squashLast: { parent } }, { squashLast: { parent, confirm: false } }, { reviewBase: parent },
    { branch: { ...input.branch, newBranch: 'task/other' } }, { logPath: 'log.jsonl' }, { kind: 'review' }])
    assert.throws(() => parseImplementation({ ...input, ...extra }), /Squash/);
  await assert.rejects(plane.submitImplementation({ ...input, squashLast: { parent: input.branch.head, confirm: true } }), /unpublished task commit/);
  git('tag', 'published'); assert.equal(await read(), undefined);
  await assert.rejects(plane.submitImplementation(input), /unpublished task commit/);
  git('tag', '-d', 'published');
  await plane.submitImplementation(input);
  const verify = (...args: string[]) => execFileSync(process.execPath, ['--experimental-strip-types', '../skills/commit-handoff/scripts/verify-input.ts',
    join(plane.workflow.assignmentDirectory, `${input.requestId}.json`), ...args], { stdio: 'pipe' });
  verify(); appendFileSync(join(root, 'app.txt'), 'more work\n'); verify('--before-amend');
  git('update-ref', 'refs/remotes/origin/shared', input.branch.head);
  assert.equal(await read(), undefined); assert.throws(() => verify('--before-amend'), /unshared task tip/);
  assert.equal(git('rev-parse', 'HEAD'), input.branch.head);
});
for (const snapshot of [false, true]) test(`Squash replaces exactly one local commit and relays the whole replacement, snapshot=${snapshot}`, async () => {
  const input = unpublishedTip();
  if (snapshot) { input.kind = 'commit'; delete input.text; appendFileSync(join(root, 'app.txt'), 'current work\n'); await confirmChanges(input); }
  const parent = input.squashLast!.parent;
  await plane.submitImplementation(input);
  const assignment = (id: string) => JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${id}.json`), 'utf8'));
  const work = assignment(input.requestId);
  assert.deepEqual(work.squashLast, input.squashLast); assert.equal(work.identity.parent, input.branch.head);
  if (!snapshot) appendFileSync(join(root, 'app.txt'), 'new work\n');
  git('commit', '--amend', '-am', 'Combined work'); const replacement = publish(input.requestId);
  assert.notEqual(replacement, input.branch.head); assert.equal(git('rev-parse', 'HEAD^'), parent);
  await complete(input.requestId); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId;
  assert.equal(sent.length, 2); assert.equal(assignment(review).squashLast, undefined);
  assert.equal(assignment(review).identity.reviewBase, parent); assert.equal(assignment(review).identity.reviewHead, replacement);
  publish(review, true); await complete(review);
  assert.equal(git('rev-parse', 'HEAD^'), replacement);
  assert.equal(assignment(run(input.requestId).currentCommandId).squashLast, undefined);
});
test('a normal child cannot satisfy a Squash assignment and no review is sent', async () => {
  const input = unpublishedTip(); await plane.submitImplementation(input);
  publish(input.requestId, true); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /replacement commit/);
  assert.equal(sent.length, 1);
});
test('a Squash report with no changes neither rewrites nor re-proposes the previous commit', async () => {
  const input = unpublishedTip(); await plane.submitImplementation(input);
  assert.equal(publish(input.requestId), input.branch.head); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 1);
});
test('commit relay accepts incoming code separately from improvements; duplicates consume one publication', async () => {
  const input = request(); const base = input.branch.head; assert.equal((await plane.submitImplementation(input)).status, 'delivered');
  await plane.submitImplementation(input); assert.equal(sent.length, 1);
  const first = publish(input.requestId, true);
  await Promise.all([complete(input.requestId), complete(input.requestId)]);
  assert.equal(sent.length, 2); const second = run(input.requestId).currentCommandId;
  assert.equal(run(input.requestId).implementation!.acceptedSha, base);
  const assignment = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${second}.json`), 'utf8'));
  assert.equal(assignment.identity.reviewBase, base); assert.equal(assignment.identity.reviewHead, first);
  const improved = publish(second, true); await complete(second);
  assert.equal(run(input.requestId).implementation!.acceptedSha, first);
  assert.equal(run(input.requestId).implementation!.candidateSha, improved);
  const third = run(input.requestId).currentCommandId; publish(third); await complete(third);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(run(input.requestId).implementation!.acceptedSha, improved);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), null);
  assert.equal(sent.length, 3); assert.match(sent[0]!, /commit-handoff/); assert.doesNotMatch(sent[0]!, /^relay:/);
});
test('fixed reviewer objections route to the worker; corrected review retains the accepted baseline', async () => {
  const input = request({ policy: 'worker_reviewer', workerId: 'codex' }); await plane.submitImplementation(input);
  publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId;
  assert.equal(plane.workflow.execution(review)!.implementation!.identity.action, 'review');
  publish(review, false, { decision: 'object', reason: 'Handle empty input.' }); await complete(review);
  const correction = run(input.requestId).currentCommandId;
  assert.equal(plane.workflow.execution(correction)!.agentId, 'codex');
  const revision = publish(correction, true); await complete(correction);
  const next = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(next.implementation!.identity.reviewBase, input.branch.head);
  assert.equal(next.implementation!.identity.reviewHead, revision);
  assert.equal(next.agentId, 'claude');
});
test('solo work publishes a candidate without self-acceptance or a self-relay', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  const input = request({ groupId: solo.id, policy: 'solo', autoContinue: false, handoff: false }); await plane.submitImplementation(input);
  const candidate = publish(input.requestId, true); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(run(input.requestId).participants.length, 1);
  assert.equal(run(input.requestId).implementation!.candidateSha, candidate); assert.equal(run(input.requestId).implementation!.acceptedSha, input.branch.head);
  assert.equal(sent.length, 1);
  await assert.rejects(plane.submitImplementation(request({ groupId: solo.id, policy: 'solo' })), /Solo implementation/);
});
test('report-only work, including a disputed correction, ends without review, preserves findings and publishes no commit', async () => {
  const input = request({ policy: 'worker_reviewer', workerId: 'codex' }); await plane.submitImplementation(input);
  const proposal = publish(input.requestId, true); await complete(input.requestId);
  const reviewer = run(input.requestId).currentCommandId;
  assert.equal(publish(reviewer, false, { decision: 'object', reason: 'Need a human scope decision.' }), proposal); await complete(reviewer);
  const correction = run(input.requestId).currentCommandId; assert.equal(publish(correction), proposal); await complete(correction);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 3);
  assert.equal(run(input.requestId).implementation!.acceptedSha, input.branch.head);
  assert.equal(run(input.requestId).implementation!.findings, 'Need a human scope decision.');
  // The journal is the history: the proposal commit keeps its patch; the two report-only turns record the unchanged tip and nothing to archive.
  assert.equal(git('rev-parse', 'HEAD'), proposal); assert.equal(git('rev-list', '--count', `${input.branch.head}..HEAD`), '1');
  assert.deepEqual(journal().map((record) => [record.commandId, record.agentId, record.action, record.sha, record.projectChanged, record.archive?.complete ?? null]),
    [[input.requestId, 'codex', 'work', proposal, true, true], [reviewer, 'claude', 'review', proposal, false, null], [correction, 'codex', 'work', proposal, false, null]]);
  assert.match(journal()[0]!.archive!.patch, new RegExp(`^commit ${proposal}\\nparent ${input.branch.head}\\n[^]*\\+${input.requestId}\\n`));
  assert.equal(journal()[1]!.entry.reason, 'Need a human scope decision.');
  assert.equal(git('ls-files', 'RELAY-LOG.jsonl'), ''); // nothing was appended inside the checkout
});
test('a tracked relay log is an explicit project preference: every turn commits a mirrored line that must equal the published result', async () => {
  const input = request({ logPath: 'RELAY-LOG.jsonl', autoContinue: false }); await plane.submitImplementation(input);
  const assignment = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${input.requestId}.json`), 'utf8'));
  assert.equal(assignment.logPath, 'RELAY-LOG.jsonl'); assert.equal(assignment.resultPath, plane.workflow.execution(input.requestId)!.implementation!.resultPath);
  assert.ok(!assignment.resultPath.startsWith(`${root}/`));
  const proposal = publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; const accepted = publish(review); await complete(review);
  assert.notEqual(accepted, proposal); assert.equal(git('rev-list', '--count', `${input.branch.head}..HEAD`), '2');
  assert.deepEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', accepted).split('\n'), ['RELAY-LOG.jsonl']);
  assert.deepEqual(readFileSync(join(root, 'RELAY-LOG.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)), journal().map((record) => record.entry));
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(run(input.requestId).implementation!.acceptedSha, proposal);
  assert.deepEqual(journal().map((record) => [record.sha, record.archive?.complete]), [[proposal, true], [accepted, true]]);
  // Without the preference, the same default request sends no log path at all.
  const plain = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${input.requestId}.json`), 'utf8'));
  assert.equal(parseImplementation({ ...request(), logPath: undefined }).logPath, undefined); assert.equal(plain.logPath, 'RELAY-LOG.jsonl');
});
test('a peer objection routes back to the author automatically unless the agreement pauses it', async () => {
  const input = request(); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId;
  publish(review, false, { decision: 'object', reason: 'Fix the null case.' }); await complete(review);
  assert.equal(run(input.requestId).status, 'running'); assert.equal(sent.length, 3); assert.equal(run(input.requestId).automaticTurns, 2);
  const correction = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(correction.agentId, 'codex'); assert.equal(correction.implementation!.identity.action, 'work');
  assert.equal(run(input.requestId).implementation!.findings, 'Fix the null case.');
  assert.deepEqual(JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${correction.commandId}.json`), 'utf8')).findings, 'Fix the null case.');
  await plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true });
  const paused = request({ pauseOnObjection: true }); await plane.submitImplementation(paused); publish(paused.requestId, true); await complete(paused.requestId);
  assert.equal(run(paused.requestId).pauseOnObjection, true);
  const second = run(paused.requestId).currentCommandId; publish(second, false, { decision: 'object', reason: 'Choose the API shape.' }); await complete(second);
  assert.equal(run(paused.requestId).status, 'waiting'); assert.equal(sent.length, 5);
  assert.match(run(paused.requestId).reason, /Next turn sends these findings to the author/);
  assert.deepEqual(run(paused.requestId).implementation!.next, { agentId: 'codex', action: 'work', text: 'Address the outstanding reviewer findings within the original task scope. Publish a revised proposal or a log-only report explaining what needs human direction.', handoff: true });
  // The agreement can change at the settled boundary; a later objection then routes automatically.
  await plane.changePolicy({ runId: paused.requestId, expectedCommandId: second, expectedRevision: 1, policy: 'peer', autoContinue: true, pauseOnObjection: false });
  assert.equal(run(paused.requestId).pauseOnObjection, false);
  assert.throws(() => parseImplementation({ ...request(), pauseOnObjection: 'yes' }), /objection/);
});
test('manual next turn retains ownership and consumes concurrent clicks once; objections wait without automation', async () => {
  const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  // An explicit initial handoff is honored even with later automation off.
  assert.equal(sent.length, 2);
  const second = run(input.requestId).currentCommandId; publish(second, true); await complete(second);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  assert.throws(() => plane.launches.guard(run(input.requestId).implementation!.worktree),
    { code: 'WORKTREE_BUSY', message: /waiting Implementation run .*Console toolbar.*Control access → Take control/ });
  const clicks = await Promise.allSettled([1, 2].map(async () => plane.action({ runId: input.requestId, action: 'continue', expectedCommandId: second, confirmReady: true })));
  assert.equal(clicks.filter((c) => c.status === 'fulfilled').length, 1); assert.equal(sent.length, 3);
  const third = run(input.requestId).currentCommandId; publish(third, false, { decision: 'object', reason: 'Fix the null case.' }); await complete(third);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(run(input.requestId).implementation!.next!.action, 'work');
});
test('confirmed branch creation is scoped, persisted, idempotent, and leaves the baseline unchanged', async () => {
  const input = request(); input.branch.newBranch = 'task/implementation';
  const results = await Promise.allSettled([plane.submitImplementation(input), plane.submitImplementation(input)]);
  assert.ok(results.some((r) => r.status === 'fulfilled'));
  assert.equal(git('branch', '--show-current'), 'task/implementation'); assert.equal(git('rev-parse', 'HEAD'), input.branch.head);
  assert.equal(run(input.requestId).implementation!.setup, 'ready'); assert.equal(sent.length, 1);
  await plane.submitImplementation(input); assert.equal(sent.length, 1);
  await assert.rejects(plane.submitImplementation({ ...input, text: 'different instruction' }), /another implementation/);
});
test('an integration branch is a starting point, never the implementation branch, on the server as well as in the picker', async () => {
  git('switch', 'main'); const stay = request(); assert.equal(stay.branch.branch, 'main');
  await assert.rejects(plane.submitImplementation(stay), /main is an integration branch/);
  await assert.rejects(plane.submitImplementation({ ...request(), kind: 'review', reviewBase: stay.branch.head }), /integration branch/);
  const named = request(); named.branch.newBranch = 'master'; await assert.rejects(plane.submitImplementation(named), /integration branch name/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []); assert.equal(git('branch', '--show-current'), 'main');
  // The default branch is a valid creation base: a new task branch from it starts a run and records that commit as the baseline.
  const branched = request(); branched.branch.newBranch = 'task/from-main';
  assert.equal((await plane.submitImplementation(branched)).status, 'delivered');
  assert.equal(git('branch', '--show-current'), 'task/from-main'); assert.equal(run(branched.requestId).implementation!.taskBaseSha, branched.branch.head);
});
test('configured and detected integration branches are refused beyond the literal name main', async () => {
  git('branch', 'develop'); git('switch', '-c', 'release/1.0');
  const configured = new ControlPlane(new Controller(loadConfig({ ALTCLI_ADAPTER: 'mock', ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'metadata'), ALTCLI_INTEGRATION_BRANCHES: 'develop, release/1.0' }), store, adapter));
  await assert.rejects(configured.submitImplementation(request()), /release\/1.0 is an integration branch/);
  git('switch', 'develop'); await assert.rejects(configured.submitImplementation(request()), /develop is an integration branch/);
  // main runs Stage relay, so committed work is refused there even when the configured list omits it.
  git('switch', 'main'); await assert.rejects(configured.submitImplementation(request()), /main is an integration branch/);
  const named = request(); named.branch.newBranch = 'main'; git('switch', 'task/fixture');
  await assert.rejects(configured.submitImplementation({ ...named, branch: { ...named.branch, branch: 'task/fixture', head: git('rev-parse', 'HEAD') } }), /main is an integration branch name/);
  assert.equal((await configured.submitImplementation(request())).status, 'delivered');
  // A remote default branch counts even when it is not configured: origin/HEAD is read locally, without fetching.
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD'); git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const policy = async () => { const state = await branchState(root); return { primary: state.primary, ...await taskBaseline(root, state, plane.config.integrationBranches) }; };
  assert.deepEqual(await policy(), { primary: 'trunk', integration: false, taskBase: git('rev-parse', 'HEAD') });
  git('switch', '-c', 'trunk'); assert.deepEqual(await policy(), { primary: 'trunk', integration: true, taskBase: null });
  assert.throws(() => loadConfig({ ALTCLI_ADAPTER: 'mock', ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_INTEGRATION_BRANCHES: 'main,bad name' }), /ALTCLI_INTEGRATION_BRANCHES/);
});
test('an existing task branch keeps its recorded baseline: inferred from the integration tip, confirmed when ambiguous, never guessed', async () => {
  const baseline = git('rev-parse', 'HEAD');
  const policy = async () => taskBaseline(root, await branchState(root), plane.config.integrationBranches);
  assert.deepEqual(await policy(), { integration: false, taskBase: baseline });
  appendFileSync(join(root, 'app.txt'), 'task work\n'); git('commit', '-am', 'task commit 1'); const later = git('rev-parse', 'HEAD');
  assert.deepEqual(await policy(), { integration: false, taskBase: baseline });
  const inferred = request(); assert.equal((await plane.submitImplementation(inferred)).status, 'delivered');
  assert.equal(run(inferred.requestId).implementation!.taskBaseSha, baseline); assert.equal(run(inferred.requestId).implementation!.acceptedSha, later);
  await plane.action({ runId: inferred.requestId, action: 'takeover', confirmReady: true });
  // A confirmed baseline must lie inside the branch; a review round must lie inside the task.
  const wrong = request(); wrong.branch.taskBase = 'b'.repeat(40); await assert.rejects(plane.submitImplementation(wrong), /ancestor/);
  const outside = request(); outside.kind = 'review'; outside.reviewBase = baseline; outside.branch.taskBase = later;
  await assert.rejects(plane.submitImplementation(outside), /precedes the task baseline/);
  assert.throws(() => parseImplementation({ ...request(), branch: { branch: 'task/fixture', head: later, newBranch: 'task/new', taskBase: baseline } }), /task baseline applies only/);
  // Two diverged integration tips give no single nearest base: the user confirms the baseline instead of the server guessing it.
  git('switch', 'main'); appendFileSync(join(root, 'main.txt'), 'main\n'); git('add', 'main.txt'); git('commit', '-m', 'main work');
  git('switch', '-c', 'master', baseline); appendFileSync(join(root, 'master.txt'), 'master\n'); git('add', 'master.txt'); git('commit', '-m', 'master work');
  git('switch', 'task/fixture'); git('merge', '--no-edit', 'main'); git('merge', '--no-edit', 'master');
  assert.deepEqual(await policy(), { integration: false, taskBase: null });
  await assert.rejects(plane.submitImplementation(request()), /Confirm where this task branch began/);
  const confirmed = request(); confirmed.branch.taskBase = baseline;
  assert.equal((await plane.submitImplementation(confirmed)).status, 'delivered'); assert.equal(run(confirmed.requestId).implementation!.taskBaseSha, baseline);
});
test('criss-cross history requires a confirmed baseline instead of choosing one equally valid merge base', async () => {
  const baseline = git('rev-parse', 'HEAD'); const tree = git('rev-parse', 'HEAD^{tree}');
  const left = git('commit-tree', tree, '-p', baseline, '-m', 'left');
  const right = git('commit-tree', tree, '-p', baseline, '-m', 'right');
  const integration = git('commit-tree', tree, '-p', left, '-p', right, '-m', 'merge right into left');
  const candidate = git('commit-tree', tree, '-p', right, '-p', left, '-m', 'merge left into right');
  git('update-ref', 'refs/heads/main', integration); git('update-ref', 'refs/heads/task/fixture', candidate);
  assert.deepEqual(new Set(git('merge-base', '--all', 'HEAD', 'main').split('\n')), new Set([left, right]));
  assert.deepEqual(await taskBaseline(root, await branchState(root), plane.config.integrationBranches), { integration: false, taskBase: null });
  await assert.rejects(plane.submitImplementation(request()), /Confirm where this task branch began/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
  const confirmed = request(); confirmed.branch.taskBase = baseline;
  assert.equal((await plane.submitImplementation(confirmed)).status, 'delivered');
  assert.equal(run(confirmed.requestId).implementation!.taskBaseSha, baseline);
});
test('dirty existing-candidate review, stale consent, invalid/colliding names, and detached checkout are rejected before dispatch', async () => {
  const input = request(); appendFileSync(join(root, 'app.txt'), 'dirty');
  await assert.rejects(plane.submitImplementation({ ...input, kind: 'review', reviewBase: input.branch.head }), /must be clean/);
  git('add', 'app.txt'); git('commit', '-m', 'user work');
  await assert.rejects(plane.submitImplementation(input), /changed/);
  const invalid = request(); invalid.branch.newBranch = '../bad'; await assert.rejects(plane.submitImplementation(invalid));
  const collision = request(); collision.branch.newBranch = 'main'; await assert.rejects(plane.submitImplementation(collision), /integration branch/);
  const existing = request(); existing.branch.newBranch = 'task/fixture'; await assert.rejects(plane.submitImplementation(existing), /already exists/);
  git('switch', '--detach'); await assert.rejects(plane.submitImplementation({ ...request(), branch: { branch: null, head: git('rev-parse', 'HEAD') } }), /Detached HEAD/);
  assert.equal(sent.length, 0);
});
test('branch inspection reports staged, unstaged, untracked and renamed paths without touching Git state', async () => {
  git('config', 'status.renames', 'true');
  writeFileSync(join(root, 'old name.txt'), 'rename fixture\n'); writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  git('add', '.'); git('commit', '-m', 'fixtures');
  appendFileSync(join(root, 'app.txt'), 'staged\n'); git('add', 'app.txt'); appendFileSync(join(root, 'app.txt'), 'unstaged\n');
  const renamed = 'new name\n雪.txt'; renameSync(join(root, 'old name.txt'), join(root, renamed)); git('add', '--', 'old name.txt', renamed);
  writeFileSync(join(root, 'untracked <file>.txt'), 'new\n'); writeFileSync(join(root, 'ignored.txt'), 'ignored\n');
  const index = readFileSync(join(root, '.git', 'index')); const head = git('rev-parse', 'HEAD');
  const state = await branchState(root);
  assert.equal(state.clean, false); assert.equal(state.changeCount, 3);
  assert.deepEqual(state.changes, [
    { status: 'MM', path: 'app.txt', originalPath: null },
    { status: 'R ', path: renamed, originalPath: 'old name.txt' },
    { status: '??', path: 'untracked <file>.txt', originalPath: null },
  ]);
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index); assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(root, 'app.txt'), 'utf8'), 'baseline\nstaged\nunstaged\n');
});
test('branch inspection bounds the displayed list without calling a large dirty checkout clean', async () => {
  for (let i = 0; i < 105; i++) writeFileSync(join(root, `untracked-${i}.txt`), 'fixture');
  const state = await branchState(root);
  assert.equal(state.clean, false); assert.equal(state.changeCount, 105); assert.equal(state.changes.length, 100);
  assert.ok(state.changes.every((change) => change.status === '??'));
});
for (const kind of ['staged', 'mixed', 'untracked'] as const) test(`Existing-candidate review refuses ${kind} changes before creating a requested branch or dispatching`, async () => {
  const input = request({ kind: 'review', reviewBase: git('rev-parse', 'HEAD') }); input.branch.newBranch = 'task/dirty';
  if (kind === 'untracked') writeFileSync(join(root, 'new.txt'), 'untracked\n');
  else { appendFileSync(join(root, 'app.txt'), 'staged\n'); git('add', 'app.txt'); if (kind === 'mixed') appendFileSync(join(root, 'app.txt'), 'unstaged\n'); }
  const before = git('status', '--porcelain=v1'); const index = readFileSync(join(root, '.git', 'index'));
  await assert.rejects(plane.submitImplementation(input), /must be clean/);
  assert.equal(git('status', '--porcelain=v1'), before); assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.equal(git('branch', '--show-current'), 'task/fixture'); assert.equal(git('branch', '--list', 'task/dirty'), ''); assert.equal(sent.length, 0);
  assert.equal(plane.workflow.run(input.requestId), undefined);
});
test('ignored or symlinked log paths are rejected without modifying ignore rules', async () => {
  writeFileSync(join(root, '.gitignore'), '.altcli/\n'); git('add', '.gitignore'); git('commit', '-m', 'ignore fixture');
  await assert.rejects(plane.submitImplementation(request({ logPath: '.altcli/relay-log.md' })), /ignored/);
  symlinkSync(join(directory, 'outside'), join(root, 'log-link')); git('add', 'log-link'); git('commit', '-m', 'symlink fixture');
  await assert.rejects(plane.submitImplementation(request({ logPath: 'log-link' })), /symlinks/);
});
for (const fault of ['missing', 'wrong identity', 'intermediate commit', 'empty commit', 'leftovers', 'old log rewrite', 'log mismatch', 'log-only without mirror', 'contradictory outcome', 'reviewer edits', 'objection edits', 'invalid result'] as const) {
  test(`invalid publication pauses with ownership: ${fault}`, async () => {
    const tracked = ['old log rewrite', 'log mismatch', 'log-only without mirror'].includes(fault);
    const input = request({ policy: 'worker_reviewer', workerId: 'codex', ...(tracked ? { logPath: 'RELAY-LOG.jsonl' } : {}) }); await plane.submitImplementation(input);
    let command = input.requestId;
    if (['reviewer edits', 'objection edits', 'old log rewrite', 'log mismatch', 'log-only without mirror', 'contradictory outcome'].includes(fault)) {
      publish(command, true); await complete(command); command = run(input.requestId).currentCommandId;
    }
    if (fault === 'intermediate commit') { appendFileSync(join(root, 'app.txt'), 'checkpoint'); git('add', 'app.txt'); git('commit', '-m', 'unexpected checkpoint'); }
    if (fault === 'old log rewrite') writeFileSync(join(root, 'RELAY-LOG.jsonl'), 'rewritten\n');
    if (fault !== 'missing') publish(command, ['intermediate commit', 'reviewer edits', 'objection edits'].includes(fault), fault === 'wrong identity' ? { commandId: randomUUID() } : fault === 'objection edits' ? { decision: 'object', reason: 'Not acceptable.' } : {});
    if (fault === 'empty commit') git('commit', '--allow-empty', '-m', 'nothing');
    if (fault === 'leftovers') writeFileSync(join(root, 'untracked.txt'), 'leftover');
    if (fault === 'log mismatch') { const lines = readFileSync(join(root, 'RELAY-LOG.jsonl'), 'utf8').split('\n'); lines[1] = lines[1]!.replace('Fixture result', 'Edited mirror'); writeFileSync(join(root, 'RELAY-LOG.jsonl'), lines.join('\n')); git('commit', '--amend', '-a', '--no-edit'); }
    if (fault === 'log-only without mirror') { git('reset', '--hard', 'HEAD~1'); } // the review result exists, but the tracked log never received its line
    if (fault === 'invalid result') writeFileSync(plane.workflow.execution(command)!.implementation!.resultPath, JSON.stringify({ ...JSON.parse(readFileSync(plane.workflow.execution(command)!.implementation!.resultPath, 'utf8')), summary: '' }));
    await complete(command, fault === 'contradictory outcome' ? { outcome: 'strong_objection' } : {});
    assert.equal(run(input.requestId).status, 'paused'); assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
    assert.equal(sent.length, command === input.requestId ? 1 : 2);
    assert.equal(journal().length, command === input.requestId ? 0 : 1); // nothing invalid enters the journal
  });
}
test('unknown background work and restart never automatically transfer ownership', async () => {
  const input = request(); await plane.submitImplementation(input); publish(input.requestId, true);
  await complete(input.requestId, { backgroundState: undefined });
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 1);
  store.close(); store = new Store(join(directory, 'metadata')); plane = new ControlPlane(new Controller(config(), store, adapter));
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).implementation!.branch, 'task/fixture');
  assert.equal(sent.length, 1); assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
});
test('budget exhaustion never dispatches another turn', async () => {
  const input = request({ turnLimit: 1 }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /budget/); assert.equal(sent.length, 2);
});
test('group validation rejects aliases, oversized rosters, moved cwd and mismatched roles', async () => {
  assert.throws(() => parseGroup({ name: 'Bad', members: ['codex', 'codex'] }), /distinct/);
  assert.deepEqual(parseGroup({ name: 'Larger', members: ['codex', 'claude', 'third'] }).members, ['codex', 'claude', 'third']);
  await assert.rejects(plane.submitImplementation(request({ policy: 'worker_reviewer', workerId: 'claude' })), /assigned worker/);
  const inspect = adapter.inspect.bind(adapter); adapter.inspect = async (id) => ({ ...await inspect(id), cwd: id === '%1' ? `${root}/subdir` : root });
  await assert.rejects(plane.submitImplementation(request()), /group changed.*canonical current directory/);
});
/** A Stage relay start by the group on the checked-out branch, confirming the displayed branch and commit. */
function stageStart(more: Partial<StartInput> = {}): StartInput {
  return { requestId: randomUUID(), agentId: 'codex', kind: 'relay', confirmReady: true, pairId: group.id,
    stage: { branch: git('branch', '--show-current'), head: git('rev-parse', 'HEAD') }, ...more };
}
test('a saved Stage review survives two restarts and needs proof even for the peer with no assigned turn', async () => {
  checkpointPanes();
  const input = stageStart({ autoContinue: true }), id = input.requestId;
  await plane.submit(input);
  appendFileSync(join(root, 'app.txt'), 'review this\n');
  plane.workflow.claim = () => null;
  await complete(id, { ...codexNative, outcome: 'accept_and_improve' });
  const saved = run(id);
  for (let i = 0; i < 2; i++) {
    await restartController('tmux');
    assert.equal(run(id).recovery?.state, 'inspect', run(id).recovery?.detail);
    assert.match(run(id).recovery!.detail, /Claude Code.*offline/);
    assert.equal(plane.workflow.execution(saved.currentCommandId)!.status, 'planned');
    assert.equal(plane.workflow.owner(saved.lockKey), id);
    assert.equal(run(id).automaticTurns, saved.automaticTurns);
    assert.equal(sent.length, 1);
  }
  plane.launches.recoveryActivity = async (member, completion) => ({
    origin: { pid: member.cliPid!, start: 'Sun Dec 13 09:00:00 2026' }, session: `session-${member.id}`,
    turn: completion?.sourceTurnId ?? null, startedAt: completion?.startedAt ?? null, state: completion ? 'idle' : 'ready',
    resumeId: null, seq: 2, at: codexNative.startedAt, completionSequence: 0, detail: 'Simulated provider proof.',
  });
  await plane.action({ action: 'inspect', runId: id, expectedCommandId: saved.currentCommandId,
    expectedRevision: run(id).recovery!.revision, confirmReady: true });
  await restartController('tmux');
  assert.equal(plane.workflow.execution(saved.currentCommandId)!.status, 'delivered');
  assert.equal(run(id).automaticTurns, saved.automaticTurns);
  assert.equal(sent.length, 2);
});
test('Stage relay is enabled unless the host explicitly sets false; an existing request still returns its record', async () => {
  assert.equal(loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64) }).legacyEnabled, true);
  assert.equal(loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_ENABLE_LEGACY_RELAY: 'false' }).legacyEnabled, false);
  assert.equal((await plane.state()).legacyEnabled, true);
  git('switch', 'main'); const input = stageStart(); const record = await plane.submit(input);
  plane.setHostPreference({ setting: 'legacyEnabled', enabled: false });
  await assert.rejects(plane.submit(stageStart({ agentId: 'claude' })), /Stage relay is disabled in Settings/);
  assert.equal((await plane.submit(input)).id, record.id); assert.equal(sent.length, 1);
  assert.equal((await plane.state()).legacyEnabled, false);
  assert.throws(() => parseImplementation({ ...request(), unexpected: true }), /Unknown implementation field/);
});
test('disabling Stage relay during preflight prevents a fresh run from claiming the checkout', async () => {
  const input = stageStart();
  const discover = plane.workspaces.bind(plane);
  plane.workspaces = async () => {
    const result = await discover();
    plane.setHostPreference({ setting: 'legacyEnabled', enabled: false });
    return result;
  };
  await assert.rejects(plane.submit(input), /Stage relay is disabled/);
  assert.equal(plane.workflow.execution(input.requestId), undefined);
  assert.equal(sent.length, 0);
});
test('host preferences import both legacy opt-outs once and persist independent edits across restart', () => {
  assert.equal(plane.hostConfig().autoRecovery, true);
  assert.equal(plane.hostConfig().legacyEnabled, true);
  const env = {
    ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_ADAPTER: 'mock', ALTCLI_DATA_DIR: join(directory, 'older-store'),
    ALTCLI_ENABLE_AUTO_RECOVERY: 'false', ALTCLI_ENABLE_LEGACY_RELAY: 'false',
  };
  const dataDir = loadConfig(env).dataDir;
  let db = new Store(dataDir);
  db.db.exec('DROP TABLE host_preferences; PRAGMA user_version=25');
  db.close();
  db = new Store(dataDir);
  try {
    const upgraded = new ControlPlane(new Controller(loadConfig(env), db, adapter));
    assert.equal(upgraded.hostConfig().legacyEnabled, false);
    assert.equal(upgraded.launches.config.autoRecovery, false);
    const changed = upgraded.setHostPreference({ setting: 'autoRecovery', enabled: true });
    assert.equal(changed.autoRecovery, true); assert.equal(changed.legacyEnabled, false);
    assert.equal(upgraded.launches.config.autoRecovery, true);
    const grant = { actionId: randomUUID(), decision: 'policy' as const, policyRevision: 1, at: new Date().toISOString() };
    assert.throws(() => withBackgroundAuthorization(grant, () => upgraded.setHostPreference({ setting: 'legacyEnabled', enabled: true })), /Only the owner/);
    for (const invalid of [{ setting: 'inputEnabled', enabled: true }, { setting: 'legacyEnabled', enabled: 'false' },
      { setting: 'autoRecovery', enabled: false, dataDir: '/other' }]) assert.throws(() => upgraded.setHostPreference(invalid), /host preference/);
  } finally { db.close(); }
  db = new Store(dataDir);
  try {
    const restarted = new ControlPlane(new Controller(loadConfig({ ...env, ALTCLI_ENABLE_LEGACY_RELAY: 'true', ALTCLI_ENABLE_INPUT: 'false' }), db, adapter));
    assert.equal(restarted.launches.config.autoRecovery, true);
    assert.equal(restarted.hostConfig().legacyEnabled, false);
    assert.throws(() => restarted.setHostPreference({ setting: 'legacyEnabled', enabled: true }), /host has disabled/);
    assert.equal(restarted.hostConfig().legacyEnabled, false);
  } finally { db.close(); }
});
test('two peers can stage an uncommitted task patch and start a separate commit relay on the same branch', async () => {
  const stage = stageStart({ autoContinue: true });
  const file = join(root, 'app.txt');
  writeFileSync(file, 'incoming patch\n');
  await plane.submit(stage);
  assert.match(sent[0]!, /^relay/);
  plane.setHostPreference({ setting: 'legacyEnabled', enabled: false });
  assert.deepEqual(run(stage.requestId).stage, stage.stage);
  // Simulate the reviewer's staging and improvement in the disposable checkout.
  git('add', 'app.txt'); appendFileSync(file, 'reviewer improvement\n');
  await complete(stage.requestId, { outcome: 'accept_and_improve' });
  assert.equal(git('show', ':app.txt'), 'incoming patch');
  assert.equal(readFileSync(file, 'utf8'), 'incoming patch\nreviewer improvement\n');
  assert.equal(git('rev-parse', 'HEAD'), stage.stage!.head);
  const peer = plane.workflow.execution(run(stage.requestId).currentCommandId)!;
  assert.equal(peer.agentId, 'claude'); assert.equal(peer.input.kind, 'relay');
  git('add', 'app.txt'); await complete(peer.commandId, { outcome: 'accept_without_improvement' });
  assert.equal(run(stage.requestId).status, 'completed');
  assert.equal(git('rev-parse', 'HEAD'), stage.stage!.head);
  git('commit', '-m', 'human commits the reviewed patch');

  const work = request({ agentId: 'claude' }); await plane.submitImplementation(work);
  const candidate = publish(work.requestId, true); await complete(work.requestId);
  const review = plane.workflow.execution(run(work.requestId).currentCommandId)!;
  assert.equal(review.agentId, 'codex');
  assert.equal(review.implementation!.identity.reviewBase, work.branch.head);
  assert.equal(review.implementation!.identity.reviewHead, candidate);
});
test('Stage relay checks the exact branch and commit and preserves integration-branch restrictions', async () => {
  await assert.rejects(plane.submit(stageStart({ stage: { branch: 'main', head: git('rev-parse', 'HEAD') } })), /branch or commit changed/);
  git('checkout', '--quiet', '--detach'); await assert.rejects(plane.submit(stageStart({ stage: { branch: 'main', head: git('rev-parse', 'HEAD') } })), /Detached HEAD/);
  git('switch', 'main');
  await assert.rejects(plane.submit(stageStart({ stage: undefined })), /Confirm the displayed branch and commit/);
  await assert.rejects(plane.submit(stageStart({ stage: { branch: 'main', head: 'b'.repeat(40) } })), /branch or commit changed/);
  await assert.rejects(plane.submit(stageStart({ pairId: undefined })), /two-member workspace group/);
  git('branch', 'master'); git('switch', 'master');
  await assert.rejects(plane.submit(stageStart()), /master is an integration branch but not main or the recorded default: neither/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
  // A recorded default other than main also runs Stage relay; main stays eligible beside it.
  git('branch', 'develop'); git('update-ref', 'refs/remotes/origin/develop', 'HEAD'); git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  git('switch', 'develop'); const onDefault = stageStart(); assert.equal((await plane.submit(onDefault)).status, 'delivered');
  assert.deepEqual(run(onDefault.requestId).stage, onDefault.stage);
  plane.action({ runId: onDefault.requestId, action: 'takeover', confirmReady: true });
  // Staged and unstaged work are the review-handoff skill's input, not a reason to refuse.
  git('switch', 'main'); writeFileSync(join(root, 'app.txt'), 'uncommitted fix\n'); writeFileSync(join(root, 'new.txt'), 'untracked\n'); git('add', 'new.txt');
  const dirty = stageStart(); assert.equal((await plane.submit(dirty)).status, 'delivered'); assert.equal(sent.length, 2);
  assert.deepEqual((await branchState(root)).changes.map((change) => [change.status, change.path]), [[' M', 'app.txt'], ['A ', 'new.txt']]);
});
for (const branch of ['main', 'task/fixture']) test(`Stage relay on ${branch} pauses when the branch or commit moves during a turn or before delivery`, async () => {
  git('switch', branch);
  const moved = stageStart({ autoContinue: true }); await plane.submit(moved);
  writeFileSync(join(root, 'app.txt'), 'committed meanwhile\n'); git('commit', '-qam', 'outside commit');
  await complete(moved.requestId, { outcome: 'accept_and_improve' });
  assert.equal(run(moved.requestId).status, 'paused');
  assert.ok(run(moved.requestId).reason.includes(`checkout moved to ${branch} at`));
  assert.ok(run(moved.requestId).reason.includes(`bound to ${branch} at`));
  assert.equal(sent.length, 1); assert.equal(plane.workflow.owner(run(moved.requestId).lockKey), moved.requestId);
  plane.action({ runId: moved.requestId, action: 'takeover', confirmReady: true });
  // The next delivery rereads the checkout immediately before sending: a switch after the completion was accepted stops it.
  const racing = stageStart({ autoContinue: true }); await plane.submit(racing); assert.equal(sent.length, 2);
  let deliveries = 0; const preflight = adapter.preflight.bind(adapter);
  adapter.preflight = async () => { if (++deliveries === 1) git('switch', '--quiet', '-c', 'task/raced'); return preflight(); };
  await complete(racing.requestId, { outcome: 'accept_and_improve' });
  assert.equal(deliveries, 1); assert.equal(sent.length, 2);
  assert.equal(run(racing.requestId).status, 'paused');
  assert.ok(run(racing.requestId).reason.includes(`bound to ${branch} at`)); assert.match(run(racing.requestId).reason, /now on task\/raced/);
  assert.equal(plane.workflow.owner(run(racing.requestId).lockKey), racing.requestId);
  assert.equal(plane.store.get(run(racing.requestId).currentCommandId)!.status, 'rejected');
});
test('a staging run from before branch-scoped Stage relay records its completion but dispatches nothing more', async () => {
  git('switch', 'main'); const input = stageStart({ autoContinue: true }); await plane.submit(input);
  const legacy = run(input.requestId); delete legacy.stage;
  store.db.prepare('UPDATE workflow_runs SET value=? WHERE id=?').run(JSON.stringify(legacy), legacy.id);
  await complete(input.requestId, { outcome: 'accept_and_improve' });
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'finished');
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /predates branch-scoped Stage relay/);
  assert.equal(sent.length, 1); assert.equal(plane.workflow.owner(legacy.lockKey), input.requestId);
});
test('a running Stage relay no longer blocks keyboard claims: it takes a faulted hold and its finished turn schedules nothing', async () => {
  git('switch', 'main'); const input = stageStart({ autoContinue: true }); await plane.submit(input);
  const keyboard = await takeNativeKeyboard();
  assert.equal(keyboard.result.writer, true);
  assert.deepEqual(run(input.requestId).interaction, { revision: 1, active: true, fault: true, origin: 'keyboard', keyboardIds: [keyboard.result.manualSession!.id] });
  await complete(input.requestId, { outcome: 'accept_and_improve' });
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'finished');
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /keyboard input held this Stage relay; nothing more was scheduled/);
  assert.equal(run(input.requestId).currentCommandId, input.requestId); assert.equal(sent.length, 1);
  assert.equal(plane.workflow.owner(run(input.requestId).lockKey), input.requestId);
  await plane.terminals.shutdown();
});
test('a pre-upgrade staging run still refuses native input and names its checkout', async () => {
  git('switch', 'main'); const input = stageStart(); await plane.submit(input);
  const legacy = run(input.requestId); delete legacy.stage;
  store.db.prepare('UPDATE workflow_runs SET value=? WHERE id=?').run(JSON.stringify(legacy), legacy.id);
  await assert.rejects(takeNativeKeyboard(), new RegExp(`pre-upgrade staging run on ${root} before native input`));
  assert.equal(run(input.requestId).interaction, undefined); assert.deepEqual(plane.authority.pending(), []);
  await plane.terminals.shutdown();
});
test('after a verified branch rename, default agent names and a group named after the old branch follow; a chosen name stays', async () => {
  const codex = store.sessions().find((s) => s.id === 'codex') as ManagedSession, claude = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  store.saveSession({ ...codex, label: 'CX-feature-ui1' }); store.saveSession({ ...claude, label: 'My Claude' });
  // A cleaned-up agent keeps its registration as history, but its name no longer blocks a live agent from following.
  const retired = { ...codex, id: 'retired', label: 'CX-feature-ui2', registrationId: randomUUID(), identity: { ...codex.identity, paneId: '%90' } };
  store.saveSession(retired); const at = '2026-12-12T00:00:00.000Z';
  store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?)').run('closed', JSON.stringify({ requestId: 'closed', previewDigest: 'x', createdAt: at,
    items: [{ id: 'closed-item', identity: retired.identity, closed: { cleanupId: 'cleanup', at } }] }));
  store.saveGroup({ ...group, id: 'ui1', name: 'ui1' });
  plane.launches.renameSessions = async () => ({ renamed: [{ from: 'CX-feature-ui1', to: 'CX-feature-ui2', identity: codex.identity }, { from: 'CC-feature-ui1', to: 'CC-feature-ui2', identity: claude.identity }],
    failed: ['CC-feature-ui1-2 (it is now named manual)'] });
  const message: string = await plane['followBranchRename']({ worktreeId: 'w', worktree: { root }, branch: 'feature/ui1', newBranch: 'feature/ui2' } as WorktreeRenameConfirm, []);
  assert.equal(store.sessions().find((s) => s.id === 'codex')!.label, 'CX-feature-ui2'); assert.equal(store.sessions().find((s) => s.id === 'claude')!.label, 'My Claude');
  assert.equal(store.sessions().find((s) => s.id === 'retired')!.label, 'CX-feature-ui2');
  assert.equal(store.groups().find((g) => g.id === 'ui1')!.name, 'ui2'); assert.equal(store.groups().find((g) => g.id === group.id)!.name, 'Implementation');
  assert.equal(message, ' Renamed tmux sessions CX-feature-ui1 → CX-feature-ui2, CC-feature-ui1 → CC-feature-ui2; agent names that matched followed. Not renamed: CC-feature-ui1-2 (it is now named manual). Nothing was retried.');
});
test('v4 migration preserves historical pair IDs and creates versioned groups', () => {
  store.db.prepare('DELETE FROM groups').run(); store.db.pragma('user_version = 4'); store.close();
  store = new Store(join(directory, 'metadata'));
  assert.equal(store.groups()[0]!.id, group.id); assert.equal(store.groups()[0]!.legacyPairId, group.id);
  assert.deepEqual(store.groups()[0]!.members, ['codex', 'claude']); assert.equal(store.db.pragma('user_version', { simple: true }), STORE_SCHEMA);
});
test('a relay note reaches only the peer\'s review assignment and needs a relay', async () => {
  const input = request({ reviewNote: 'Please check the retry path first.' }); await plane.submitImplementation(input);
  const work = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${input.requestId}.json`), 'utf8'));
  assert.equal(work.note, null); // the author's own turn never carries the note meant for the reviewer
  publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId;
  const assignment = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${review}.json`), 'utf8'));
  assert.equal(assignment.identity.agentId, 'claude'); assert.equal(assignment.note, 'Please check the retry path first.');
  assert.throws(() => parseImplementation(request({ handoff: false, autoContinue: false, reviewNote: 'no relay' })), /relay note needs a relay/);
  assert.throws(() => parseImplementation({ ...request({ kind: 'review', reviewBase: input.branch.head, reviewNote: 'context' }), agentId: 'claude' }), /review context goes in text/);
  assert.equal(parseImplementation(request({ reviewNote: '' })).reviewNote, undefined);
});
test('committed work without handoff and log-only initial work never create a peer review', async () => {
  const first = request({ handoff: false }); await plane.submitImplementation(first); publish(first.requestId, true); await complete(first.requestId);
  assert.equal(run(first.requestId).status, 'completed'); assert.equal(sent.length, 1);
  const second = request(); await plane.submitImplementation(second); publish(second.requestId); await complete(second.requestId);
  assert.equal(run(second.requestId).status, 'completed'); assert.equal(sent.length, 2);
  const state = await plane.state(); assert.equal(state.commands[0]!.groupId, group.id); assert.equal(state.commands[0]!.pairId, null);
});
test('an explicit existing-candidate review binds its full range and rejects empty or unrelated ranges', async () => {
  const base = git('rev-parse', 'HEAD');
  await assert.rejects(plane.submitImplementation(request({ kind: 'review', reviewBase: base })), /no project proposal/);
  appendFileSync(join(root, 'app.txt'), 'candidate'); git('add', 'app.txt'); git('commit', '-m', 'candidate');
  const head = git('rev-parse', 'HEAD');
  const input = request({ kind: 'review', agentId: 'claude', reviewBase: base }); await plane.submitImplementation(input);
  assert.deepEqual([plane.workflow.execution(input.requestId)!.implementation!.identity.reviewBase, plane.workflow.execution(input.requestId)!.implementation!.identity.reviewHead], [base, head]);
  publish(input.requestId); await complete(input.requestId); assert.equal(run(input.requestId).implementation!.acceptedSha, head);
});
test('human escalation pauses fixed-role automation without treating a scope decision as repair work', async () => {
  const input = request({ policy: 'worker_reviewer', workerId: 'codex' }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, false, { decision: 'object', reason: 'Choose the product behavior.', needsHuman: true }); await complete(review);
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /Human direction/); assert.equal(sent.length, 2);
  assert.equal(run(input.requestId).implementation!.next, null);
});
test('policy changes are boundary-only, versioned, and never reset the budget or self-review the candidate', async () => {
  checkpointPanes();
  const input = request({ autoContinue: false }); await plane.submitImplementation(input);
  const change = { runId: input.requestId, expectedCommandId: input.requestId, expectedRevision: 1, policy: 'worker_reviewer' as const, workerId: 'codex', autoContinue: true };
  assert.throws(() => plane.changePolicy(change), /settled manual handoff/);
  publish(input.requestId, true); await complete(input.requestId, codexNative);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review, claudeNative);
  const cp = plane.interactions.checkpoint(input.requestId)!;
  assert.throws(() => plane.changePolicy({ ...change, expectedCommandId: review }), /cannot become its independent reviewer/);
  plane.changePolicy({ ...change, expectedCommandId: review, workerId: 'claude' });
  assert.equal(run(input.requestId).implementation!.revision, 2); assert.equal(run(input.requestId).automaticTurns, 1); assert.equal(sent.length, 2);
  assert.throws(() => plane.changePolicy({ ...change, expectedCommandId: review, workerId: 'claude' }), /current settled/);
  await restartController();
  assert.equal(run(input.requestId).recovery, undefined);
  assert.equal(sent.length, 2);
  assert.equal(plane.interactions.checkpoint(input.requestId)!.fingerprint, cp.fingerprint);
  await plane.action({ runId: input.requestId, action: 'continue', expectedCommandId: review, confirmReady: true });
  const next = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(next.implementation!.identity.action, 'review'); assert.equal(next.implementation!.identity.policyRevision, 2); assert.equal(next.agentId, 'codex');
});
test('a manual handoff rechecks cleanliness instead of adopting newly introduced work', async () => {
  const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  writeFileSync(join(root, 'user-note.txt'), 'new user work');
  await plane.action({ runId: input.requestId, action: 'continue', expectedCommandId: review, confirmReady: true });
  assert.equal(sent.length, 2); assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /must be clean/);
  assert.equal(readFileSync(join(root, 'user-note.txt'), 'utf8'), 'new user work');
});
test('pause records a completed publication but does not launch its successor', async () => {
  const input = request(); await plane.submitImplementation(input); plane.action({ runId: input.requestId, action: 'pause' });
  const sha = publish(input.requestId, true); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).implementation!.expectedParentSha, sha); assert.equal(sent.length, 1);
});
test('changed CLI instance at completion prevents handoff even when a valid commit exists', async () => {
  const input = request(); await plane.submitImplementation(input); publish(input.requestId, true); adapter.foregrounds.set('codex', '999'); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 1); assert.match(run(input.requestId).reason, /Re-register/);
});
test('an overlapping group and Stage relay cannot take a task branch checkout that a committed run owns', async () => {
  const input = request(); await plane.submitImplementation(input);
  const solo = await assert.rejects(plane.createGroup({ name: 'Concurrent solo', members: ['codex'] }), /run owns/); assert.equal(solo, undefined);
  await assert.rejects(plane.submit(stageStart({ agentId: 'claude' })), /worktree already has an execution owner/);
  assert.equal(sent.length, 1);
});
test('a branch setup conflict is persisted as uncertain and a repeated request never retries it', async () => {
  const input = request(); input.branch.newBranch = 'task/collision';
  const inspect = adapter.inspect.bind(adapter); let injected = false;
  adapter.inspect = async (id) => { if (!injected && plane.workflow.run(input.requestId)?.implementation?.setup === 'applying') { injected = true; git('branch', 'task/collision'); } return inspect(id); };
  await assert.rejects(plane.submitImplementation(input), /not return a confirmed result/);
  assert.equal(run(input.requestId).implementation!.setup, 'uncertain'); assert.equal(run(input.requestId).status, 'paused');
  await assert.rejects(plane.submitImplementation(input), /already owns setup/);
  assert.equal(git('branch', '--show-current'), 'task/fixture'); assert.equal(sent.length, 0);
});
test('restart of a manual wait preserves candidates, findings, policy and ownership without replay', async () => {
  checkpointPanes();
  const input = request({ pauseOnObjection: true }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId, codexNative);
  const review = run(input.requestId).currentCommandId; publish(review, false, { decision: 'object', reason: 'Repair this candidate.' }); await complete(review, claudeNative);
  assert.equal(run(input.requestId).status, 'waiting'); const snapshot = run(input.requestId).implementation;
  store.close(); store = new Store(join(directory, 'metadata')); plane = new ControlPlane(new Controller(config(), store, adapter));
  await plane.recovered;
  assert.equal(run(input.requestId).status, 'waiting'); assert.deepEqual(run(input.requestId).implementation, snapshot); assert.equal(sent.length, 2);
  assert.equal(run(input.requestId).pauseOnObjection, true);
  assert.equal(run(input.requestId).recovery, undefined);
  assert.equal(plane.workflow.owner(run(input.requestId).lockKey), input.requestId);
});
test('late acknowledged starts do not pause the newer correlated implementation turn', async () => {
  const input = request(); await plane.submitImplementation(input);
  const oldStart = event(input.requestId, { event: 'turn_started' }); await plane.recordEvent(oldStart);
  publish(input.requestId, true); await complete(input.requestId);
  const current = run(input.requestId).currentCommandId; await plane.recordEvent(oldStart);
  assert.equal(run(input.requestId).status, 'running'); assert.equal(run(input.requestId).currentCommandId, current); assert.equal(sent.length, 2);
});
test('takeover is blocked during branch setup; pause prevents the branch operation from starting', async () => {
  const input = request(); input.branch.newBranch = 'task/setup';
  let entering!: () => void; const entered = new Promise<void>((resolve) => { entering = resolve; });
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  const inspect = adapter.inspect.bind(adapter); let gated = false;
  adapter.inspect = async (id) => { if (!gated && plane.workflow.run(input.requestId)?.implementation?.setup === 'applying') { gated = true; entering(); await gate; } return inspect(id); };
  const attempt = plane.submitImplementation(input).catch((error: Error) => error);
  await entered;
  assert.equal(run(input.requestId).implementation!.setup, 'applying');
  assert.throws(() => plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true }), /in-flight branch setup/);
  plane.action({ runId: input.requestId, action: 'pause' }); release();
  assert.match(String(await attempt), /paused before the branch operation/);
  assert.equal(git('branch', '--show-current'), 'task/fixture'); assert.equal(sent.length, 0);
});
test('registered unselected writers on the same checkout pause an owned implementation run', async () => {
  const extra = { ...store.sessions()[0]!, id: 'extra', label: 'Extra', registrationId: randomUUID(), identity: { ...store.sessions()[0]!.identity, paneId: '%3' } } as ManagedSession;
  store.saveSession(extra);
  const input = request(); await plane.submitImplementation(input);
  await plane.recordEvent({ event: 'turn_started', source: extra.agentType, identity: extra.identity, paneId: '%3', socketPath: extra.identity.socketPath, sourceTurnId: 'desktop', sessionId: 'external', prompt: 'unrelated desktop work' });
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /Another prompt started/);
});
test('a large tracked-file inventory still reads as clean and still exposes a hidden index flag', async () => {
  // ~700-byte paths push `git ls-files -v -z` past the 4 MiB buffer that bounded the earlier inspection, within PATH_MAX.
  const deep = join(root, ...Array.from({ length: 3 }, (_, i) => `${'d'.repeat(200)}${i}`)); mkdirSync(deep, { recursive: true });
  for (let i = 0; i < 6500; i++) writeFileSync(join(deep, `${'f'.repeat(100)}${i}`), '');
  git('add', '-A'); git('commit', '-qm', 'many files');
  assert.ok(execFileSync('git', ['-C', root, 'ls-files', '-v', '-z'], { maxBuffer: 64 * 1024 * 1024 }).length > 4 * 1024 * 1024);
  const state = await branchState(root); assert.equal(state.clean, true); assert.equal(state.head, git('rev-parse', 'HEAD'));
  git('update-index', '--skip-worktree', 'app.txt');
  await assert.rejects(branchState(root), /index hides tracked files/);
});
test('hidden index flags cannot disguise dirty user content as a clean entry', async () => {
  const input = request(); git('update-index', '--assume-unchanged', 'app.txt'); appendFileSync(join(root, 'app.txt'), 'hidden work');
  assert.equal(git('status', '--porcelain'), '');
  await assert.rejects(plane.submitImplementation(input), /index hides tracked files/); assert.equal(sent.length, 0);
});
test('a stale displayed registration or roster cannot authorize a new implementation instance', async () => {
  const input = request(); const member = store.sessions()[0] as ManagedSession;
  store.saveSession({ ...member, registrationId: randomUUID() } as ManagedSession);
  await assert.rejects(plane.submitImplementation(input), /changed after confirmation/);
  await assert.rejects(plane.submitImplementation({ ...request(), groupRevision: 999 }), /changed after confirmation/);
  assert.equal(sent.length, 0); assert.equal(plane.workflow.owner(`${root}/.git/index`), null);
});
test('reconciliation rediscovers a restarted peer without writes or reset; fresh Send & relay binds it and preserves history', async () => {
  const first = request(); await plane.submitImplementation(first);
  const original = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  adapter.foregrounds.set('claude', '900');
  plane.workflow.pause(first.requestId, 'Fixture interruption');
  const paused = await plane.state();
  assert.equal(paused.sessions.find((s) => s.id === 'claude')!.registrationId, original.registrationId);
  assert.equal(paused.instances.find((s) => s.agentId === 'claude')!.status, 'replaced');
  plane.action({ runId: first.requestId, action: 'takeover', confirmReady: true });
  const changes = store.db.prepare('SELECT total_changes() AS count').get();
  const fresh = await plane.state(); const peer = fresh.sessions.find((s) => s.id === 'claude')!;
  assert.notEqual(peer.registrationId, original.registrationId); assert.equal(peer.label, original.label);
  assert.equal(fresh.instances.find((s) => s.agentId === 'claude')!.status, 'current');
  assert.equal((await plane.state()).sessions.find((s) => s.id === 'claude')!.registrationId, peer.registrationId);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), changes);
  assert.deepEqual(store.sessions().find((s) => s.id === 'claude'), original);
  assert.deepEqual(fresh.groups.find((g) => g.id === group.id), group);
  const stale = request(); await assert.rejects(plane.submitImplementation(stale), /registered instance changed/);
  assert.equal(plane.workflow.run(stale.requestId), undefined); assert.equal(sent.length, 1);
  const next = request({ registrations: Object.fromEntries(group.members.map((id) => [id, fresh.sessions.find((s) => s.id === id)!.registrationId])) });
  assert.equal((await plane.submitImplementation(next)).status, 'delivered');
  assert.equal((store.sessions().find((s) => s.id === 'claude') as ManagedSession).registrationId, peer.registrationId);
  assert.equal(run(first.requestId).status, 'stopped');
  assert.equal(run(first.requestId).participants.find((s) => s.id === 'claude')!.registrationId, original.registrationId);
  assert.equal(run(next.requestId).participants.find((s) => s.id === 'claude')!.cliPid, '900');
  assert.deepEqual(store.groups().find((g) => g.id === group.id), group); assert.equal(sent.length, 2);
});
test('a second restart invalidates consent; unknown peers stay pinned and verified moves are rediscovered', async () => {
  const original = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  adapter.foregrounds.set('claude', '900'); const fresh = await plane.state();
  const stale = request({ registrations: Object.fromEntries(group.members.map((id) => [id, fresh.sessions.find((s) => s.id === id)!.registrationId])) });
  adapter.foregrounds.set('claude', '901');
  await assert.rejects(plane.submitImplementation(stale), /registered instance changed/);
  adapter.foregrounds.delete('claude');
  assert.equal((await plane.state()).sessions.find((s) => s.id === 'claude')!.registrationId, original.registrationId);
  adapter.foregrounds.set('claude', '902');
  const inspect = adapter.inspect.bind(adapter); adapter.inspect = async (id) => ({ ...await inspect(id), cwd: id === '%1' ? `${root}/elsewhere` : root });
  const moved = (await plane.state()).sessions.find((s) => s.id === 'claude')!;
  assert.notEqual(moved.registrationId, original.registrationId); assert.equal(moved.repository, `${root}/elsewhere`);
  assert.deepEqual(store.sessions().find((s) => s.id === 'claude'), original);
  assert.equal(sent.length, 0); assert.deepEqual(plane.workflow.runs(), []);
});

function instruction() {
  const { requestId, groupId, groupRevision, registrations, agentId, policy, confirmReady } = request();
  return parseStandalone({ requestId, groupId, groupRevision, registrations, agentId, policy, confirmReady, text: 'Explain the pending changes.' });
}
test('native startup before discovery is informational and cannot certify a controller command', async () => {
  const session = store.sessions()[0]!;
  plane.removeGroup(group.id);
  for (const saved of store.sessions()) store.removeSession(saved.id);
  plane = new ControlPlane(new Controller(config(), store, adapter));
  adapter.foreground = async () => '100';
  const startup = parseHook({ source: 'codex', event: 'session_started', sessionId: 'fresh-session', identity: session.identity,
    paneId: session.identity.paneId, socketPath: session.identity.socketPath, cliPid: '100', startedAt: '2026-09-20T01:00:00.000Z' });
  assert.equal((await plane.recordEvent(startup)).accepted, false);
  const snapshot = await plane.state(); const discovered = snapshot.sessions.find((s) => s.identity.paneId === session.identity.paneId)!;
  assert.equal(snapshot.activities!.find((a) => a.agentId === discovered.id)!.state, 'ready');
  assert.deepEqual(store.sessions(), []); assert.deepEqual(plane.workflow.runs(), []); assert.deepEqual(sent, []);
  assert.throws(() => parseHook({ ...startup, commandId: randomUUID() }), /cannot certify/);
});
for (const duringDelivery of [false, true]) test(`interruption pauses and retains the relay without accepting a late publication, duringDelivery=${duringDelivery}`, async () => {
  const input = request();
  const native = () => event(input.requestId, { event: 'turn_started', cliPid: '100', startedAt: '2026-09-20T20:00:00.000Z' });
  const interrupted = () => parseHook({ ...native(), event: 'turn_interrupted', settled: false, backgroundState: 'unknown' });
  if (duringDelivery) adapter.send = async (_session, text) => {
    sent.push(text); await plane.recordEvent(native());
    assert.match((await plane.recordEvent(interrupted())).reason, /Buffered/);
  };
  await plane.submitImplementation(input);
  if (!duringDelivery) { await plane.recordEvent(native()); await plane.recordEvent(interrupted()); }
  assert.equal(run(input.requestId).status, 'paused');
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'interrupted');
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'interrupted');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId); assert.equal(sent.length, 1);
  publish(input.requestId, true); // A late publication cannot turn the interruption into success.
  await plane.recordEvent({ ...native(), event: 'turn_complete', settled: true, backgroundState: 'clear' });
  await plane.recordEvent(interrupted());
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'interrupted');
  assert.equal(run(input.requestId).implementation!.latestPublication, null);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId); assert.equal(sent.length, 1);
  plane = new ControlPlane(new Controller(config(), store, adapter));
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'interrupted');
  await plane.recordEvent({ ...native(), event: 'turn_complete', settled: true, backgroundState: 'clear' });
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 1);
  plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true });
  await plane.recordEvent(interrupted());
  assert.equal(run(input.requestId).status, 'stopped'); assert.equal(plane.workflow.owner(`${root}/.git/index`), null);
});
test('stale and replaced-process interruptions cannot pause the current assignment', async () => {
  const input = request(); await plane.submitImplementation(input);
  const native = event(input.requestId, { event: 'turn_started', cliPid: '100', startedAt: '2026-09-20T20:00:00.000Z' });
  await plane.recordEvent(native);
  const interrupted = { ...native, event: 'turn_interrupted' as const, settled: false, backgroundState: 'unknown' as const };
  for (const change of [{ sourceTurnId: 'older' }, { sessionId: 'other' }, { cliPid: '999' }, { prompt: 'different' }]) {
    await plane.recordEvent({ ...interrupted, ...change }); assert.equal(run(input.requestId).status, 'running');
  }
  adapter.foregrounds.set('codex', '999');
  await plane.recordEvent(interrupted); assert.equal(run(input.requestId).status, 'running');
  assert.equal(plane.workflow.execution(input.requestId)!.status, 'delivered'); assert.equal(sent.length, 1);
  for (const field of ['identity', 'cliPid', 'startedAt', 'sourceTurnId', 'sessionId']) {
    assert.throws(() => parseHook({ ...interrupted, [field]: undefined }), /Interruption requires/);
  }
  assert.throws(() => parseHook({ ...interrupted, settled: true }), /cannot certify/);
  assert.throws(() => parseHook({ ...interrupted, source: 'claude' }), /requires exact Codex/);
});
test('status recovery confirms the current Claude without changing configuration, Git, delivery or workflow', async () => {
  const session = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  const input = { agentId: session.id, registrationId: session.registrationId, expectedUpdatedAt: null, confirmReady: true as const };
  assert.throws(() => parseActivityReset({ ...input, confirmReady: false }), /Inspect the terminal/);
  assert.throws(() => parseActivityReset({ ...input, expectedUpdatedAt: undefined }), /timestamp/);
  const sessions = store.sessions(); const groups = store.groups(); const head = git('rev-parse', 'HEAD');
  const activity = await plane.resetActivity(parseActivityReset(input));
  assert.equal(activity.state, 'ready'); assert.match(activity.detail, /confirmed by you/);
  assert.deepEqual(store.sessions(), sessions); assert.deepEqual(store.groups(), groups);
  assert.deepEqual(plane.workflow.runs(), []); assert.deepEqual(sent, []); assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'claude')!.state, 'ready');
  await assert.rejects(plane.resetActivity(input), /Activity changed/);
  plane = new ControlPlane(new Controller(config(), store, adapter));
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'claude')!.state, 'unknown');
});
test('status recovery refuses changed registrations, replaced CLIs, and owned runs after restart', async () => {
  const session = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  const input = { agentId: session.id, registrationId: session.registrationId, expectedUpdatedAt: null, confirmReady: true as const };
  await assert.rejects(plane.resetActivity({ ...input, registrationId: randomUUID() }), /changed or is unverified/);
  adapter.foregrounds.set(session.id, '999');
  await assert.rejects(plane.resetActivity(input), /changed or is unverified|current CLI/);
  adapter.foregrounds.set(session.id, session.cliPid!);
  const command = request(); await plane.submitImplementation(command);
  plane = new ControlPlane(new Controller(config(), store, adapter));
  await assert.rejects(plane.resetActivity(input), /run owns this worktree/);
  await plane.recovered;
  assert.equal(run(command.requestId).status, 'running'); assert.equal(sent.length, 1);
  assert.equal(plane.workflow.execution(command.requestId)?.status, 'delivered');
});
test('a native start arriving during status validation wins over the human reset', async () => {
  const session = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  const input = { agentId: session.id, registrationId: session.registrationId, expectedUpdatedAt: null, confirmReady: true as const };
  const foreground = adapter.foreground.bind(adapter); let injected = false;
  adapter.foreground = async (target) => {
    if (target.id === session.id && !injected) {
      injected = true;
      await plane.recordEvent({ source: 'claude', event: 'turn_started', sessionId: 'native', sourceTurnId: 'new-turn',
        identity: session.identity, paneId: session.identity.paneId, socketPath: session.identity.socketPath,
        cliPid: session.cliPid!, startedAt: new Date().toISOString() });
    }
    return foreground(target);
  };
  await assert.rejects(plane.resetActivity(input), /Activity changed/);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === session.id)!.state, 'working');
  assert.deepEqual(sent, []);
});
test('status recovery cannot reuse a discovery proposal after concurrent re-registration', async () => {
  adapter.foregrounds.set('claude', '102');
  const session = (await plane.state()).sessions.find((s) => s.id === 'claude')!;
  const input = { agentId: session.id, registrationId: session.registrationId, expectedUpdatedAt: null, confirmReady: true as const };
  const foreground = adapter.foreground.bind(adapter); let reads = 0;
  adapter.foreground = async (target) => {
    // First read is discovery; second is validation, after its registration check.
    if (target.id === session.id && ++reads === 2) store.saveSession({ ...session, registrationId: randomUUID() } as ManagedSession);
    return foreground(target);
  };
  await assert.rejects(plane.resetActivity(input), /registration changed during status recovery/);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === session.id)!.state, 'unknown');
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});
test('native activity survives pause and takeover; late completion updates activity without resuming a stopped run', async () => {
  const input = instruction(); await plane.submitStandalone(input);
  const native = { ...event(input.requestId), event: 'turn_started' as const, cliPid: '100', startedAt: new Date().toISOString() };
  await plane.recordEvent(native);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'working');
  plane.workflow.pause(input.requestId);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'working');
  plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true });
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'working');
  const late = await plane.recordEvent({ ...native, event: 'turn_complete', settled: true, backgroundState: 'clear' });
  assert.equal(late.accepted, false); assert.equal(run(input.requestId).status, 'stopped');
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'idle');
  const manual = { ...native, commandId: undefined, sourceTurnId: 'manual-turn', startedAt: new Date(Date.parse(native.startedAt) + 1).toISOString() };
  await plane.recordEvent(manual);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'working');
  await plane.recordEvent({ ...native, event: 'turn_complete', settled: true, backgroundState: 'clear' });
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'working');
  assert.equal(sent.length, 1); assert.equal(plane.workflow.runs().length, 1);
});
test('same-turn Codex steering advances the hook journal without disabling Control or accepting a changed prompt', async () => {
  const { id } = await plane.submitStandalone(instruction());
  const spool = { key: 'a'.repeat(64), seq: 10 };
  const start = event(id, { ...codexNative, event: 'turn_started', spool });
  const receipt = await plane.recordEvent(start);
  const repeated = { ...start, spool: { ...spool, seq: 11 }, reporterPid: '312' };
  assert.deepEqual(await plane.recordEvent(repeated), receipt);
  assert.deepEqual(plane.workflow.receive(repeated), receipt);
  assert.equal(run(id).status, 'running');
  const agent = run(id).participants.find(p => p.id === 'codex')!;
  const update = await plane.submitInteraction({ requestId: randomUUID(), runId: id, commandId: id, agentId: agent.id,
    registrationId: agent.registrationId, sessionId: start.sessionId!, sourceTurnId: start.sourceTurnId!,
    expectedRevision: 0, purpose: 'detail', confirmPresent: true, text: 'Include the edge case.' });
  assert.equal(update.status, 'delivered');
  assert.equal((await plane.recordEvent({ ...repeated, prompt: 'different' })).accepted, false);
  assert.equal(run(id).status, 'paused');
  assert.equal(sent.length, 2);
});
test('a steered Codex completion finishes standalone Send exactly once using the original prompt echo', async () => {
  const input = instruction(); await plane.submitStandalone(input);
  const target = run(input.requestId).participants.find((p) => p.id === input.agentId)!;
  const prompt = plane.workflow.execution(input.requestId)!.wireText;
  const payload = { type: 'agent-turn-complete', 'thread-id': 'current-session', 'turn-id': 'current-turn',
    'input-messages': [prompt, 'Finish the current work before handing it off.'], 'last-assistant-message': 'Finished.',
    background_tasks: [], session_crons: [] };
  const binding = codexStartState({ hook_event_name: 'UserPromptSubmit', session_id: 'current-session', turn_id: 'current-turn', prompt }, target.identity);
  await plane.recordEvent(parseHook({ ...binding.context, event: 'turn_started' }));
  const completion = parseHook(codexCompletion(payload, target.identity, binding));
  const first = await plane.recordEvent(completion);
  assert.equal(first.accepted, true); assert.equal(run(input.requestId).status, 'completed');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), null);
  assert.deepEqual(await plane.recordEvent(completion), first); assert.equal(sent.length, 1);
  const next = instruction(); await plane.submitStandalone(next);
  await plane.recordEvent(completion); // An older completed event cannot complete the newer run.
  assert.equal(run(next.requestId).status, 'running'); assert.equal(sent.length, 2);
  const wrongBinding = codexStartState({ hook_event_name: 'UserPromptSubmit', session_id: 'current-session', turn_id: 'next-turn',
    prompt: `Wrong instruction [altcli-command:${next.requestId}]` }, target.identity);
  const wrongEcho = parseHook(codexCompletion({ ...payload, 'turn-id': 'next-turn' }, target.identity, wrongBinding));
  assert.equal((await plane.recordEvent(wrongEcho)).accepted, false);
  assert.equal(run(next.requestId).status, 'paused'); assert.equal(plane.workflow.owner(`${root}/.git/index`), next.requestId);
});
test('a native-bound Codex handoff schedules peer review despite older commands in notify history', async () => {
  const input = request(); await plane.submitImplementation(input);
  const target = run(input.requestId).participants.find((p) => p.id === input.agentId)!;
  const prompt = plane.workflow.execution(input.requestId)!.wireText;
  const binding = codexStartState({ hook_event_name: 'UserPromptSubmit', session_id: 'native-session', turn_id: 'native-turn', prompt }, target.identity);
  await plane.recordEvent(parseHook({ ...binding.context, event: 'turn_started' }));
  const candidate = publish(input.requestId, true);
  const event = parseHook(codexCompletion({ type: 'agent-turn-complete', 'thread-id': 'native-session', 'turn-id': 'native-turn',
    'input-messages': ['Old command [altcli-command:12345678-1234-4234-8234-123456789abc]', prompt, 'Unmarked clarification.'],
    'last-assistant-message': 'Committed.', background_tasks: [], session_crons: [] }, target.identity, binding));
  await plane.recordEvent(event);
  assert.equal(sent.length, 2); assert.equal(run(input.requestId).status, 'running');
  const next = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.notEqual(next.agentId, input.agentId); assert.equal(next.implementation!.identity.reviewHead, candidate);
  await plane.recordEvent(event); assert.equal(sent.length, 2);
});
test('plain Send works without legacy mode, leaves Git untouched, and completes without a commit or review', async () => {
  git('switch', 'main'); appendFileSync(join(root, 'app.txt'), 'uncommitted');
  const before = git('rev-parse', 'HEAD'); const status = git('status', '--porcelain');
  const input = instruction();
  assert.equal((await plane.submitStandalone(input)).status, 'delivered');
  assert.equal(run(input.requestId).implementation, undefined); assert.equal(run(input.requestId).autoContinue, false);
  assert.equal(sent[0], `${input.text} [altcli-command:${input.requestId}]`);
  await plane.submitStandalone(input); assert.equal(sent.length, 1);
  await assert.rejects(plane.submitStandalone({ ...input, text: 'Changed' }), /another instruction/);
  await assert.rejects(plane.submitStandalone(instruction()), /execution owner/);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 1);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), null);
  assert.equal(git('rev-parse', 'HEAD'), before); assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(git('status', '--porcelain'), status);
  assert.equal((await plane.state()).commands[0]!.groupId, group.id);
});
test('plain Send validates roles, stale instances, readiness, and refuses commit/relay options', async () => {
  const input = instruction();
  assert.throws(() => parseStandalone({ ...input, handoff: true }), /Unknown standalone/);
  assert.throws(() => parseStandalone({ ...input, confirmReady: false }), /readiness/);
  await assert.rejects(plane.submitStandalone({ ...input, registrations: { ...input.registrations, codex: randomUUID() } }), /registered instance changed/);
  await assert.rejects(plane.submitStandalone({ ...input, policy: 'worker_reviewer', workerId: 'claude' }), /assigned worker/);
  assert.equal(sent.length, 0);
});
test('plain Send retains ownership for active background work and survives restart without replay', async () => {
  const input = instruction(); await plane.submitStandalone(input);
  await complete(input.requestId, { backgroundState: 'active' });
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  plane = new ControlPlane(new Controller(config(), store, adapter));
  assert.deepEqual(run(input.requestId).standalone, input);
  await plane.submitStandalone(input); assert.equal(sent.length, 1);
});
for (const backgroundState of ['active', 'unknown'] as const) test(`a finished native turn is idle while ${backgroundState} background work still blocks committed relay`, async () => {
  const input = request(); await plane.submitImplementation(input);
  const native = { ...event(input.requestId), event: 'turn_started' as const, cliPid: '100', startedAt: new Date().toISOString() };
  await plane.recordEvent(native);
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'working');
  publish(input.requestId, true);
  adapter.trees.set('codex', [{ pid: '300', command: 'npm run dev' }, { pid: '301', command: 'next-server' }]);
  await plane.recordEvent({ ...native, event: 'turn_complete', settled: true, backgroundState });
  assert.equal((await plane.state()).activities!.find((a) => a.agentId === 'codex')!.state, 'idle');
  assert.equal(run(input.requestId).status, 'paused'); assert.match(run(input.requestId).reason, /background work/i);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId); assert.equal(sent.length, 1);
  // Activity is observational: neither a second state read nor a duplicate finish releases ownership or relays.
  await plane.state(); await plane.recordEvent({ ...native, event: 'turn_complete', settled: true, backgroundState });
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId); assert.equal(sent.length, 1);
});

test('the documented local handoff command bypasses a rejecting commit-msg hook without changing its configuration', () => {
  const hooks = join(directory, 'hooks'); mkdirSync(hooks);
  const hook = join(hooks, 'commit-msg'); writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
  git('config', 'core.hooksPath', hooks);
  appendFileSync(join(root, 'app.txt'), 'candidate'); git('add', 'app.txt');
  const args = ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false'];
  assert.throws(() => execFileSync('git', [...args, 'commit', '-m', 'handoff'], { stdio: 'pipe' }));
  const skill = readFileSync(join(process.cwd(), '../skills/commit-handoff/SKILL.md'), 'utf8');
  assert.ok(skill.includes('git -c core.hooksPath=/dev/null commit'));
  execFileSync('git', [...args, '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'handoff'], { stdio: 'pipe' });
  assert.equal(execFileSync('git', ['-C', root, 'config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim(), hooks);
  assert.equal(readFileSync(hook, 'utf8'), '#!/bin/sh\nexit 1\n');
});

for (const newBranch of [false, true]) test(`Commit snapshots staged, unstaged and untracked work${newBranch ? ' on a confirmed new branch' : ''}`, async () => {
  appendFileSync(join(root, 'app.txt'), 'staged\n'); git('add', 'app.txt'); appendFileSync(join(root, 'app.txt'), 'unstaged\n');
  writeFileSync(join(root, 'new.txt'), 'unfinished\n');
  const input = parseImplementation(request({ kind: 'commit', text: undefined, handoff: false, autoContinue: false })); if (newBranch) input.branch.newBranch = 'task/snapshot';
  await confirmChanges(input); const before = git('status', '--porcelain=v1'); const index = readFileSync(join(root, '.git', 'index'));
  assert.equal((await plane.submitImplementation(input)).status, 'delivered');
  assert.equal(git('status', '--porcelain=v1'), before); assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.equal(git('rev-parse', 'HEAD'), input.branch.head);
  const path = join(plane.workflow.assignmentDirectory, `${input.requestId}.json`);
  const assignment = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(assignment.commitOnly, true);
  assert.match(assignment.instruction, /Do not implement pending requests/);
  assert.match(assignment.initialWorktreeFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(assignment.initialWorktreeFingerprint, run(input.requestId).implementation!.initialWorktreeFingerprint);
  const verify = () => execFileSync(process.execPath, ['--experimental-strip-types', join(process.cwd(), '../skills/commit-handoff/scripts/verify-input.ts'), path], { stdio: 'pipe' });
  assert.match(verify().toString(), /verified/);
  await plane.submitImplementation(input); assert.equal(sent.length, 1);
  appendFileSync(join(root, 'new.txt'), 'finished\n');
  assert.throws(verify); // Same path/status, different bytes: the captured input is no longer current.
  writeFileSync(join(root, 'new.txt'), 'unfinished\n');
  git('add', 'new.txt'); const candidate = publish(input.requestId);
  await complete(input.requestId);
  assert.equal(sent.length, 1); assert.equal(run(input.requestId).status, 'completed');
  assert.equal(run(input.requestId).implementation!.candidateSha, candidate);
  await complete(input.requestId); assert.equal(sent.length, 1);
  const reviewInput = request({ kind: 'review', agentId: 'claude', reviewBase: input.branch.head });
  await plane.submitImplementation(reviewInput); assert.equal(sent.length, 2);
  const review = reviewInput.requestId;
  const next = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${review}.json`), 'utf8'));
  assert.equal(next.commitOnly, undefined); assert.equal(next.initialWorktreeFingerprint, undefined); assert.equal(next.identity.reviewHead, candidate);
  assert.equal(next.identity.reviewBase, input.branch.head);
  assert.equal(git('show', `${candidate}:new.txt`), 'unfinished');
  assert.equal(git('show', `${candidate}:app.txt`), 'baseline\nstaged\nunstaged');
  assert.equal(git('rev-list', '--count', `${input.branch.head}..${candidate}`), '1');
  publish(review); await complete(review); assert.equal(run(reviewInput.requestId).status, 'completed');
});
test('unfinished work changing during setup retains ownership and never dispatches', async () => {
  appendFileSync(join(root, 'app.txt'), 'unfinished\n'); const input = await confirmChanges(request());
  const claim = plane.workflow.claimSetup.bind(plane.workflow);
  plane.workflow.claimSetup = (id) => { const claimed = claim(id); if (claimed) appendFileSync(join(root, 'app.txt'), 'external writer\n'); return claimed; };
  await assert.rejects(plane.submitImplementation(input), /unfinished work changed/);
  assert.equal(sent.length, 0); assert.equal(run(input.requestId).implementation!.setup, 'uncertain');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  await assert.rejects(plane.submitImplementation(input)); assert.equal(sent.length, 0);
});
test('captured unfinished work cannot authorize a changed branch, tip, or a dirty later turn', async () => {
  appendFileSync(join(root, 'app.txt'), 'unfinished\n'); const input = await confirmChanges(request());
  await plane.submitImplementation(input); const fingerprint = run(input.requestId).implementation!.initialWorktreeFingerprint;
  await assert.rejects(assertWorktreeInput(root, 'task/other', input.branch.head, fingerprint), /branch or commit changed/);
  await assert.rejects(assertWorktreeInput(root, input.branch.branch, 'f'.repeat(40), fingerprint), /branch or commit changed/);
  await assert.rejects(assertWorktreeInput(root, input.branch.branch, input.branch.head), /must be clean/);
});
test('Send & relay rejects an already modified tracked relay log without committing or discarding it', async () => {
  writeFileSync(join(root, 'RELAY-LOG.jsonl'), 'unfinished journal');
  await assert.rejects(plane.submitImplementation(await confirmChanges(request({ logPath: 'RELAY-LOG.jsonl' }))), /relay log has uncommitted changes/);
  assert.equal(readFileSync(join(root, 'RELAY-LOG.jsonl'), 'utf8'), 'unfinished journal'); assert.equal(sent.length, 0);
});

test('unfinished work changing after setup is rejected at dispatch without refreshing the captured input', async () => {
  appendFileSync(join(root, 'app.txt'), 'unfinished\n'); const input = await confirmChanges(request());
  adapter.preflight = async () => { if (plane.workflow.run(input.requestId)?.implementation?.setup === 'ready') appendFileSync(join(root, 'app.txt'), 'external writer\n'); };
  const result = await plane.submitImplementation(input);
  assert.equal(result.status, 'rejected'); assert.match(result.error!, /unfinished work changed/);
  assert.equal(sent.length, 0); assert.equal(run(input.requestId).status, 'paused');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  await plane.submitImplementation(input); assert.equal(sent.length, 0);
});
test('restart preserves the captured unfinished input without redelivery', async () => {
  appendFileSync(join(root, 'app.txt'), 'unfinished\n'); const input = await confirmChanges(request()); await plane.submitImplementation(input);
  const fingerprint = run(input.requestId).implementation!.initialWorktreeFingerprint;
  plane = new ControlPlane(new Controller(config(), store, adapter));
  await plane.recovered;
  assert.equal(run(input.requestId).implementation!.initialWorktreeFingerprint, fingerprint);
  assert.equal(run(input.requestId).status, 'running');
  assert.equal(plane.workflow.execution(input.requestId)?.status, 'delivered');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  await plane.submitImplementation(input); assert.equal(sent.length, 1);
});

for (const policy of ['peer', 'worker_reviewer'] as const) for (const autoContinue of [false, true]) test(`Commit and relay snapshots before review with ${policy}, automatic=${autoContinue}`, async () => {
  const reviewBase = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'earlier committed work\n'); git('add', 'app.txt'); git('commit', '-m', 'earlier candidate');
  appendFileSync(join(root, 'app.txt'), 'staged\n'); git('add', 'app.txt'); appendFileSync(join(root, 'app.txt'), 'unstaged\n');
  writeFileSync(join(root, 'new.txt'), 'unfinished\n');
  const input = parseImplementation(request({ kind: 'commit', text: undefined, handoff: true, reviewBase, autoContinue, policy, ...(policy === 'worker_reviewer' ? { workerId: 'codex' } : {}) }));
  await confirmChanges(input); const before = git('status', '--porcelain'); const index = readFileSync(join(root, '.git', 'index'));
  await plane.submitImplementation(input); await plane.submitImplementation(input);
  assert.equal(sent.length, 1); assert.equal(git('rev-parse', 'HEAD'), input.branch.head);
  assert.equal(git('status', '--porcelain'), before); assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  const assignment = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${input.requestId}.json`), 'utf8'));
  assert.equal(assignment.commitOnly, true); assert.ok(assignment.initialWorktreeFingerprint);
  assert.match(assignment.instruction, /Do not implement pending requests/); assert.match(assignment.instruction, /controller will relay/);
  git('add', 'new.txt'); const candidate = publish(input.requestId);
  assert.equal(sent.length, 1); // A commit by itself is not settled completion.
  await Promise.all([complete(input.requestId), complete(input.requestId)]);
  assert.equal(sent.length, 2);
  const reviewer = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(reviewer.agentId, 'claude'); assert.equal(reviewer.implementation!.identity.action, policy === 'peer' ? 'review_and_improve' : 'review');
  assert.equal(reviewer.implementation!.identity.reviewBase, reviewBase); assert.equal(reviewer.implementation!.identity.reviewHead, candidate);
  const next = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${reviewer.commandId}.json`), 'utf8'));
  assert.equal(next.commitOnly, undefined); assert.equal(next.initialWorktreeFingerprint, undefined);
  assert.equal(git('show', `${candidate}:new.txt`), 'unfinished'); assert.equal(git('show', `${candidate}:app.txt`), 'baseline\nearlier committed work\nstaged\nunstaged');
  publish(reviewer.commandId); await complete(reviewer.commandId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 2);
});
test('pending snapshot previews preserve baseline choices, include HEAD, and never change dirty input', async () => {
  const base = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'committed\n'); git('add', 'app.txt'); git('commit', '-m', 'Earlier work');
  const head = git('rev-parse', 'HEAD'); appendFileSync(join(root, 'app.txt'), 'staged\n'); git('add', 'app.txt');
  appendFileSync(join(root, 'app.txt'), 'unstaged\n'); writeFileSync(join(root, 'new.txt'), 'untracked\n');
  const input = parseReviewPreview({ groupId: group.id, head, logPath: 'RELAY-LOG.jsonl', recipient: 'claude', taskBase: base, commitPending: true });
  const index = readFileSync(join(root, '.git', 'index')); const status = git('status', '--porcelain');
  const preview = await plane.previewReview(input);
  assert.deepEqual(preview.candidates.map((c) => c.sha), [base, head]); assert.equal(preview.commits.length, 1);
  const current = await plane.previewReview({ groupId: group.id, head, logPath: input.logPath, base: head, commitPending: true });
  assert.deepEqual(current.commits, []); assert.deepEqual(current.candidates, [{ sha: head, subject: 'Earlier work' }]);
  const derived = await plane.previewReview({ ...input, taskBase: head });
  assert.equal(derived.base, head); assert.deepEqual(derived.commits, []);
  await assert.rejects(plane.previewReview({ ...input, head: base }), /HEAD changed/);
  await assert.rejects(plane.previewReview({ groupId: group.id, head, logPath: input.logPath, base: head }), /no project proposal/);
  assert.throws(() => parseReviewPreview({ ...input, commitPending: 'yes' }), /boolean/);
  assert.equal(git('status', '--porcelain'), status); assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});
test('commit and relay validates the selected baseline inside the task and permits HEAD for current changes only', async () => {
  const beforeTask = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'integration\n'); git('add', 'app.txt'); git('commit', '-m', 'Integration baseline');
  const taskBase = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'unfinished\n');
  const input = await confirmChanges(request({ kind: 'commit', handoff: true, reviewBase: taskBase, autoContinue: false,
    branch: { branch: 'task/fixture', head: taskBase, taskBase } }));
  await assert.rejects(plane.submitImplementation({ ...input, reviewBase: beforeTask }), /precedes the task baseline/);
  await assert.rejects(plane.submitImplementation({ ...input, reviewBase: 'f'.repeat(40) }), /Git inspection failed|ancestor/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
  await plane.submitImplementation(input); const candidate = publish(input.requestId); await complete(input.requestId);
  const review = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(review.implementation!.identity.reviewBase, taskBase); assert.equal(review.implementation!.identity.reviewHead, candidate);
});
test('commit and relay keeps earlier selected changes when the snapshot has no net project change', async () => {
  const reviewBase = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'earlier work\n'); git('add', 'app.txt'); git('commit', '-m', 'Earlier proposal');
  const contents = readFileSync(join(root, 'app.txt'), 'utf8');
  appendFileSync(join(root, 'app.txt'), 'staged only\n'); git('add', 'app.txt'); writeFileSync(join(root, 'app.txt'), contents);
  const input = await confirmChanges(request({ kind: 'commit', handoff: true, reviewBase, autoContinue: false }));
  await plane.submitImplementation(input); const candidate = publish(input.requestId); await complete(input.requestId);
  assert.equal(sent.length, 2);
  const review = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(review.implementation!.identity.reviewBase, reviewBase); assert.equal(review.implementation!.identity.reviewHead, candidate);
});
for (const fault of ['missing publication', 'leftovers', 'human decision'] as const) test(`Commit and relay never dispatches a peer with ${fault}`, async () => {
  appendFileSync(join(root, 'app.txt'), 'unfinished\n');
  const input = await confirmChanges(request({ kind: 'commit', text: undefined, handoff: true, autoContinue: true })); await plane.submitImplementation(input);
  if (fault !== 'missing publication') publish(input.requestId, false, fault === 'human decision' ? { needsHuman: true, summary: 'A scope decision is needed.' } : {});
  if (fault === 'leftovers') appendFileSync(join(root, 'app.txt'), 'external writer\n');
  await complete(input.requestId); assert.equal(sent.length, 1); assert.equal(run(input.requestId).status, 'paused');
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
});
test('commit snapshot rejects clean input and automatic continuation without a handoff', async () => {
  const input = request({ kind: 'commit', text: undefined, handoff: false, autoContinue: false });
  assert.equal(parseImplementation(input).text, undefined);
  assert.equal(parseImplementation({ ...input, handoff: true }).handoff, true);
  assert.throws(() => parseImplementation({ ...input, autoContinue: true }), /without relay/);
  await assert.rejects(plane.submitImplementation({ ...input, autoContinue: true }), /without relay/);
  assert.equal(parseImplementation({ ...input, handoff: true, reviewBase: input.branch.head }).reviewBase, input.branch.head);
  assert.throws(() => parseImplementation({ ...input, reviewBase: input.branch.head }), /requires relay/);
  await assert.rejects(plane.submitImplementation({ ...input, reviewBase: input.branch.head }), /requires relay/);
  await assert.rejects(plane.submitImplementation({ ...input, handoff: true }), /no uncommitted changes/);
  await assert.rejects(plane.submitImplementation(input), /no uncommitted changes/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});
test('commit snapshot targets the fixed worker and treats text as context, not an implementation instruction', async () => {
  appendFileSync(join(root, 'app.txt'), 'unfinished work\n');
  const input = await confirmChanges(request({ kind: 'commit', handoff: false, autoContinue: false, policy: 'worker_reviewer', workerId: 'codex', text: 'Still pending: add retry support.' }));
  await assert.rejects(plane.submitImplementation({ ...input, agentId: 'claude' }), /Work targets the assigned worker/);
  await plane.submitImplementation(input);
  const assignment = JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${input.requestId}.json`), 'utf8'));
  assert.equal(assignment.commitOnly, true); assert.equal(assignment.task, input.text);
  assert.match(assignment.instruction, /Do not implement pending requests/);
  assert.equal(assignment.identity.action, 'work');
  const candidate = publish(input.requestId, false, { summary: 'Snapshot; retry support remains unfinished.' });
  await complete(input.requestId);
  assert.equal(sent.length, 1); assert.equal(run(input.requestId).status, 'completed');
  const review = request({ kind: 'review', agentId: 'claude', policy: 'worker_reviewer', workerId: 'codex', reviewBase: input.branch.head });
  await plane.submitImplementation(review);
  const next = plane.workflow.execution(review.requestId)!;
  assert.equal(next.agentId, 'claude'); assert.equal(next.implementation!.identity.action, 'review');
  assert.equal(next.implementation!.identity.reviewHead, candidate);
});

for (const mode of ['inMode', 'synchronized'] as const) test(`publication in ${mode} records the commit and relays to the other pane`, async () => {
  const input = request(); await plane.submitImplementation(input);
  const candidate = publish(input.requestId, true);
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async (id) => ({ ...await inspect(id), ...(id === '%0' ? { [mode]: true } : {}) });
  adapter.preflight = async (session?: SessionRegistration) => { assert.ok(session); assertIdentity(session, await adapter.inspect(session.identity.paneId)); };
  await complete(input.requestId);
  assert.equal(run(input.requestId).implementation!.latestPublication!.sha, candidate);
  assert.equal(sent.length, 2); assert.equal(run(input.requestId).status, 'running');
  const next = plane.workflow.execution(run(input.requestId).currentCommandId)!;
  assert.equal(next.agentId, 'claude'); assert.equal(next.status, 'delivered');
  assert.equal(next.implementation!.identity.reviewHead, candidate);
  await complete(input.requestId); assert.equal(sent.length, 2);
});
for (const mode of ['inMode', 'synchronized'] as const) test(`publication survives a peer in ${mode} but delivery to that pane stays blocked`, async () => {
  const input = request(); await plane.submitImplementation(input);
  const candidate = publish(input.requestId, true);
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async (id) => ({ ...await inspect(id), ...(id === '%1' ? { [mode]: true } : {}) });
  adapter.preflight = async (session?: SessionRegistration) => { assert.ok(session); assertIdentity(session, await adapter.inspect(session.identity.paneId)); };
  await complete(input.requestId);
  assert.equal(run(input.requestId).implementation!.latestPublication!.sha, candidate);
  assert.equal(sent.length, 1); assert.equal(run(input.requestId).status, 'paused');
  assert.equal(plane.workflow.execution(run(input.requestId).currentCommandId)!.status, 'rejected');
  assert.match(run(input.requestId).reason, /copy mode|synchronized/);
});

test('solo Commit snapshots unfinished input and completes without a successor', async () => {
  plane.removeGroup(group.id);
  const solo = await plane.createGroup({ name: 'Solo', members: ['codex'] });
  appendFileSync(join(root, 'app.txt'), 'unfinished\n');
  const input = await confirmChanges(request({ groupId: solo.id, kind: 'commit', policy: 'solo', handoff: false, autoContinue: false }));
  await plane.submitImplementation(parseImplementation(input));
  const candidate = publish(input.requestId); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(sent.length, 1);
  assert.equal(run(input.requestId).implementation!.candidateSha, candidate);
  assert.equal(git('show', `${candidate}:app.txt`), 'baseline\nunfinished');
});
// A handoff entry as an agent would mirror it into a tracked log; only the fields the tracked-log validator needs to be realistic.
function journalEntry(agentId: string, parent: string): string {
  return `${JSON.stringify({ schema: 1, phase: 'implementation', runId: randomUUID(), commandId: randomUUID(), turn: 1, policyRevision: 1, action: 'work', agentId, registrationId: randomUUID(), parent, base: parent, reviewBase: null, reviewHead: null, model: 'fixture', decision: null, reason: null, needsHuman: false, summary: 'Fixture handoff', checks: [] })}\n`;
}
test('preview derives the range from the recipient\'s last journal entry, else the task baseline, without changing Git, ownership or delivery', async () => {
  const base = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'first\n'); git('add', 'app.txt'); git('commit', '-m', 'First change'); const first = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'second\n'); git('add', 'app.txt'); git('commit', '-m', 'Second change'); const second = git('rev-parse', 'HEAD');
  const input = parseReviewPreview({ groupId: group.id, head: second, recipient: 'claude', taskBase: base });
  assert.equal(input.logPath, undefined);
  const before = store.db.prepare('SELECT total_changes() AS count').get(); const index = readFileSync(join(root, '.git', 'index'));
  // Claude has published nothing here: everything since the task baseline is new to it.
  assert.deepEqual(await plane.previewReview(input), { base, baseSubject: 'baseline', head: second, since: 'task', commits: [{ sha: second, subject: 'Second change' }, { sha: first, subject: 'First change' }], candidates: [{ sha: base, subject: 'baseline' }, { sha: first, subject: 'First change' }] });
  assert.deepEqual(await plane.previewReview({ groupId: group.id, head: second, base: first }), { base: first, baseSubject: 'First change', head: second, since: 'explicit', commits: [{ sha: second, subject: 'Second change' }], candidates: [{ sha: first, subject: 'First change' }] });
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before);
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index); assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), second); assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
  // A real relay: Codex proposes a commit, Claude accepts it report-only. Both turns are journal entries at the same tip.
  const relay = request({ autoContinue: false, branch: { branch: 'task/fixture', head: second, taskBase: base } }); await plane.submitImplementation(relay);
  const proposal = publish(relay.requestId, true); await complete(relay.requestId);
  const reviewed = run(relay.requestId).currentCommandId; assert.equal(publish(reviewed), proposal); await complete(reviewed);
  assert.equal(run(relay.requestId).status, 'completed');
  // Both published at HEAD: nothing is new to either of them until another commit lands.
  await assert.rejects(plane.previewReview({ ...input, head: proposal }), /no project proposal/);
  await assert.rejects(plane.previewReview({ ...input, head: proposal, recipient: 'codex' }), /no project proposal/);
  appendFileSync(join(root, 'app.txt'), 'third\n'); git('add', 'app.txt'); git('commit', '-m', 'Third change'); const head = git('rev-parse', 'HEAD');
  assert.deepEqual(await plane.previewReview({ ...input, head }), { base: proposal, baseSubject: `handoff ${relay.requestId}`, head, since: 'recipient', commits: [{ sha: head, subject: 'Third change' }], candidates: [{ sha: proposal, subject: `handoff ${relay.requestId}` }] });
  const review = request({ kind: 'review', agentId: 'claude', reviewBase: proposal, branch: { branch: 'task/fixture', head, taskBase: base } });
  await plane.submitImplementation(review);
  assert.equal(plane.workflow.execution(review.requestId)!.implementation!.identity.reviewBase, proposal);
  assert.equal(plane.workflow.execution(review.requestId)!.implementation!.identity.reviewHead, head);
});
test('preview refuses stale HEAD, empty proposals, invalid groups or recipients, foreign baselines and unbounded ranges', async () => {
  const base = git('rev-parse', 'HEAD'); const input = { groupId: group.id, head: base, recipient: 'claude', taskBase: base };
  await assert.rejects(plane.previewReview(input), /no project proposal/);
  appendFileSync(join(root, 'app.txt'), 'proposal\n'); git('add', 'app.txt'); git('commit', '-m', 'Proposal'); const head = git('rev-parse', 'HEAD');
  await assert.rejects(plane.previewReview({ ...input, head: base }), /HEAD changed/);
  assert.equal((await plane.previewReview({ ...input, head })).commits.length, 1);
  // With a tracked mirror, a log-only range is not a proposal; without one, every file is project content.
  writeFileSync(join(root, 'RELAY-LOG.jsonl'), journalEntry('claude', head)); git('add', 'RELAY-LOG.jsonl'); git('commit', '-m', 'Report only'); const report = git('rev-parse', 'HEAD');
  await assert.rejects(plane.previewReview({ ...input, head: report, base: head, logPath: 'RELAY-LOG.jsonl' }), /no project proposal/);
  assert.equal((await plane.previewReview({ ...input, head: report, base: head })).commits.length, 1);
  await assert.rejects(plane.previewReview({ ...input, head: report, groupId: 'missing' }), /Recheck/);
  await assert.rejects(plane.previewReview({ ...input, head: report, recipient: 'other' }), /recipient/);
  await assert.rejects(plane.previewReview({ ...input, head: report, taskBase: 'f'.repeat(40) }), /Git inspection failed|ancestor/);
  assert.throws(() => parseReviewPreview({ ...input, repository: root }), /Unknown/);
  assert.throws(() => parseReviewPreview({ groupId: group.id, head, base: 'HEAD~2' }), /full Git object ID/);
  assert.throws(() => parseReviewPreview({ groupId: group.id, head, base, logPath: '../outside' }), /relative file path/);
  for (const fields of [{}, { recipient: 'claude' }, { taskBase: base }, { base, recipient: 'claude' }, { base, taskBase: base }]) assert.throws(() => parseReviewPreview({ groupId: group.id, head, ...fields }), /explicit baseline, or the recipient/);
  // Build bounded objects without moving the checkout during preview.
  for (let i = 0; i < 99; i++) git('commit', '--allow-empty', '-m', `Checkpoint ${i}`);
  await assert.rejects(plane.previewReview({ ...input, head: git('rev-parse', 'HEAD'), recipient: 'codex' }), /exceeds 100 commits/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});

test('provenance comes from the journal on this first-parent chain: side branches, tracked-file entries and other agents never advance the baseline', async () => {
  const base = git('rev-parse', 'HEAD');
  // Claude completes a turn on a side branch: a journal entry whose commit this checkout will later only merge.
  git('switch', '-c', 'task/side');
  const aside = request({ agentId: 'claude', autoContinue: false, handoff: false, branch: { branch: 'task/side', head: base, taskBase: base } }); await plane.submitImplementation(aside);
  const side = publish(aside.requestId, true); await complete(aside.requestId); assert.equal(run(aside.requestId).status, 'completed');
  git('switch', 'task/fixture'); writeFileSync(join(root, 'unreviewed-main.txt'), 'main\n'); git('add', 'unreviewed-main.txt'); git('commit', '-m', 'Main change'); const main = git('rev-parse', 'HEAD');
  await assert.rejects(plane.previewReview({ groupId: group.id, head: main, base: side }), /must be an ancestor/);
  const input = { groupId: group.id, head: main, recipient: 'claude', taskBase: base };
  assert.deepEqual(await plane.previewReview(input), { base, baseSubject: 'baseline', head: main, since: 'task', commits: [{ sha: main, subject: 'Main change' }], candidates: [{ sha: base, subject: 'baseline' }] });
  // Claude's side handoff never saw the main-branch change; merging it in is not a receipt for this checkout.
  git('merge', '--no-ff', 'task/side', '-m', 'Merge side'); const merge = git('rev-parse', 'HEAD');
  appendFileSync(join(root, 'app.txt'), 'after\n'); git('add', 'app.txt'); git('commit', '-m', 'After merge'); const head = git('rev-parse', 'HEAD');
  const preview = await plane.previewReview({ ...input, head });
  assert.equal(preview.since, 'task'); assert.equal(preview.base, base);
  assert.deepEqual(preview.commits.map((c) => c.subject), ['After merge', 'Merge side', 'Main change', `handoff ${aside.requestId}`]);
  // Later baselines follow HEAD's first parents only, so "the last commit only" is HEAD against its first parent, never a side tip.
  assert.deepEqual(preview.candidates, [{ sha: base, subject: 'baseline' }, { sha: main, subject: 'Main change' }, { sha: merge, subject: 'Merge side' }]);
  assert.deepEqual((await plane.previewReview({ groupId: group.id, head, base: merge })).commits, [{ sha: head, subject: 'After merge' }]);
  // Entries committed to a tracked file by hand, or a journal entry by another agent at this tip, are not Claude's receipt either.
  writeFileSync(join(root, 'RELAY-LOG.jsonl'), journalEntry('claude', head)); git('add', 'RELAY-LOG.jsonl'); git('commit', '-m', 'Imported entry'); const imported = git('rev-parse', 'HEAD');
  assert.equal((await plane.previewReview({ ...input, head: imported })).since, 'task');
  const codexTurn = request({ autoContinue: false, handoff: false, branch: { branch: 'task/fixture', head: imported, taskBase: base } }); await plane.submitImplementation(codexTurn);
  const codexHead = publish(codexTurn.requestId, true); await complete(codexTurn.requestId);
  assert.equal((await plane.previewReview({ ...input, head: codexHead })).since, 'task');
  await assert.rejects(plane.previewReview({ ...input, head: codexHead, recipient: 'codex' }), /no project proposal/); // Codex's own entry is at HEAD
  // Once Claude completes a turn on this chain, only what follows is new to it.
  const review = request({ kind: 'review', agentId: 'claude', autoContinue: false, reviewBase: base, branch: { branch: 'task/fixture', head: codexHead, taskBase: base } }); await plane.submitImplementation(review);
  assert.equal(publish(review.requestId), codexHead); await complete(review.requestId);
  appendFileSync(join(root, 'app.txt'), 'later\n'); git('add', 'app.txt'); git('commit', '-m', 'Later'); const later = git('rev-parse', 'HEAD');
  assert.deepEqual(await plane.previewReview({ ...input, head: later }), { base: codexHead, baseSubject: `handoff ${codexTurn.requestId}`, head: later, since: 'recipient', commits: [{ sha: later, subject: 'Later' }], candidates: [{ sha: codexHead, subject: `handoff ${codexTurn.requestId}` }] });
  assert.equal(sent.length, 3);
});
test('history export returns every run, turn and journal record for a worktree, or all of them, without touching Git', async () => {
  const input = request({ autoContinue: false }); await plane.submitImplementation(input);
  const proposal = publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review); await complete(review);
  const status = git('status', '--porcelain'); const index = readFileSync(join(root, '.git', 'index'));
  const history = plane.exportHistory(root);
  assert.equal(history.schema, 1); assert.equal(history.repository, root); assert.match(history.exportedAt, /T/);
  assert.deepEqual(history.runs.map((r) => r.id), [input.requestId]);
  assert.deepEqual(history.turns.map((t) => t.commandId), [input.requestId, review]);
  assert.deepEqual(history.journal.map((j) => [j.commandId, j.sha, j.archive?.complete ?? null]), [[input.requestId, proposal, true], [review, proposal, null]]);
  assert.equal(history.turns[0]!.implementation!.published!.entry.summary, 'Fixture result');
  assert.deepEqual(plane.exportHistory().runs.map((r) => r.id), [input.requestId]); assert.equal(plane.exportHistory().repository, null);
  const elsewhere = plane.exportHistory('/elsewhere'); assert.deepEqual([elsewhere.repository, elsewhere.runs, elsewhere.turns, elsewhere.journal], ['/elsewhere', [], [], []]);
  assert.equal(git('status', '--porcelain'), status); assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
});
test('older publications are backfilled into the journal at startup and archived before a worktree is cleaned up', async () => {
  const input = request({ autoContinue: false }); await plane.submitImplementation(input);
  const proposal = publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review); await complete(review);
  assert.equal(journal().length, 2);
  // A database written before the journal existed holds publications only in the turn ledger.
  store.db.exec('DELETE FROM handoff_journal');
  const reopened = new WorkflowStore(store, plane.workflow.assignmentDirectory);
  assert.deepEqual(reopened.journal(root).map((record) => [record.commandId, record.sha, record.archive]), [[input.requestId, proposal, null], [review, proposal, null]]);
  assert.deepEqual(reopened.unarchived(root).map((record) => record.commandId), [input.requestId]);
  assert.equal(await plane.archiveJournal(root), 1);
  assert.match(reopened.journal(root)[0]!.archive!.patch, new RegExp(`^commit ${proposal}\\n`)); assert.equal(reopened.journal(root)[0]!.archive!.complete, true);
  assert.equal(await plane.archiveJournal(root), 0); // idempotent
  // A commit that no longer exists leaves nothing to keep; removal is not blocked by evidence that is already gone.
  const orphan = JSON.parse((store.db.prepare('SELECT value FROM handoff_journal WHERE command_id=?').get(input.requestId) as { value: string }).value);
  store.db.prepare('INSERT INTO handoff_journal(command_id,run_id,repository,agent_id,sha,value) VALUES (?,?,?,?,?,?)').run('orphan', orphan.runId, root, 'codex', 'f'.repeat(40), JSON.stringify({ ...orphan, commandId: 'orphan', sha: 'f'.repeat(40), archive: null }));
  assert.equal(await plane.archiveJournal(root), 0);
  assert.equal(reopened.journal(root).find((record) => record.commandId === 'orphan')!.archive, null);
  // An oversized commit keeps its diffstat rather than nothing.
  writeFileSync(join(root, 'large.txt'), 'x'.repeat(1200 * 1024)); git('add', 'large.txt'); git('commit', '-m', 'Large'); const large = git('rev-parse', 'HEAD');
  const archive = await archiveCommit(root, large);
  assert.equal(archive.complete, false); assert.match(archive.patch, /large\.txt \| /); assert.ok(archive.patch.length < 4096);
});
test('a complete archive reproduces binary content exactly; unreproducible or oversized content is marked incomplete', async () => {
  const parent = git('rev-parse', 'HEAD'); const bytes = Buffer.from([0x89, 0x50, 0x00, 0xff, 0x0a]);
  writeFileSync(join(root, 'icon.bin'), bytes); git('add', 'icon.bin'); git('commit', '-m', 'Binary asset'); const binary = git('rev-parse', 'HEAD');
  const archive = await archiveCommit(root, binary);
  assert.equal(archive.complete, true); assert.match(archive.patch, /GIT binary patch/); assert.doesNotMatch(archive.patch, /Binary files .* differ/);
  // The archived patch applies in a separate checkout at the parent and yields the exact bytes, which a "differ" notice never could.
  const clone = join(directory, 'clone'); execFileSync('git', ['clone', '-q', root, clone], { stdio: 'pipe' }); execFileSync('git', ['-C', clone, 'checkout', '-q', parent], { stdio: 'pipe' });
  const patch = join(directory, 'archive.patch'); writeFileSync(patch, archive.patch);
  execFileSync('git', ['-C', clone, 'apply', '--check', patch], { stdio: 'pipe' }); execFileSync('git', ['-C', clone, 'apply', patch], { stdio: 'pipe' });
  assert.deepEqual(readFileSync(join(clone, 'icon.bin')), bytes);
  // A text file holding invalid UTF-8 cannot be stored faithfully as JSON text: mark the archive incomplete rather than alter the bytes.
  writeFileSync(join(root, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); git('add', 'latin1.txt'); git('commit', '-m', 'Latin-1 text');
  const latin = await archiveCommit(root, git('rev-parse', 'HEAD'));
  assert.equal(latin.complete, false); assert.match(latin.patch, /latin1\.txt \| /);
  // A commit ID in the header can contain "caf". Check everything except those hashes.
  assert.doesNotMatch(latin.patch.replace(/^(?:commit|parent) [0-9a-f]+$/gm, ''), /caf/);
  // Oversized binary content keeps its diffstat within the bound.
  writeFileSync(join(root, 'blob.bin'), randomBytes(1100 * 1024)); git('add', 'blob.bin'); git('commit', '-m', 'Large binary');
  const oversized = await archiveCommit(root, git('rev-parse', 'HEAD'));
  assert.equal(oversized.complete, false); assert.match(oversized.patch, /blob\.bin \| Bin 0 -> 1126400 bytes/); assert.ok(oversized.patch.length < 4096);
  // Publication records the binary handoff with a complete archive too.
  git('reset', '-q', '--hard', parent);
  const input = request({ autoContinue: false, handoff: false }); await plane.submitImplementation(input);
  writeFileSync(join(root, 'asset.bin'), bytes); const turn = plane.workflow.execution(input.requestId)!;
  writeFileSync(turn.implementation!.resultPath, JSON.stringify({ ...turn.implementation!.identity, model: 'unknown', decision: null, reason: null, needsHuman: false, summary: 'Binary proposal', checks: [] }));
  git('add', '-A'); git('commit', '-m', 'binary handoff'); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'completed');
  assert.equal(journal()[0]!.archive!.complete, true); assert.match(journal()[0]!.archive!.patch, /GIT binary patch/);
});
test('moved agents remain blocked by the old run; takeover enables automatic discovery and explicit binding cleans old membership', async () => {
  const first = request(); await plane.submitImplementation(first);
  const original = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  adapter.foregrounds.set('claude', '900');
  const inspect = adapter.inspect.bind(adapter); adapter.inspect = async (id) => ({ ...await inspect(id), cwd: id === '%1' ? `${root}/moved` : root });
  const blocked = (await plane.workspaces()).workspaces.find((w) => w.cwd.endsWith('/moved'))!.agents[0]!;
  assert.equal(blocked.eligible, false); assert.match(blocked.reason!, /pause and take over the run/); assert.equal(blocked.session, undefined);
  plane.workflow.pause(first.requestId, 'fixture'); plane.action({ runId: first.requestId, action: 'takeover', confirmReady: true });
  const changes = store.db.prepare('SELECT total_changes() AS count').get();
  const moved = (await plane.workspaces()).workspaces.find((w) => w.cwd.endsWith('/moved'))!.agents[0]!.session!;
  assert.equal(moved.id, original.id); assert.equal(moved.label, original.label); assert.notEqual(moved.registrationId, original.registrationId);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), changes);
  assert.equal((await plane.state()).sessions.find((s) => s.id === moved.id)!.repository, `${root}/moved`);
  await plane.rename(moved.id, { label: 'Moved peer', expectedLabel: moved.label, expectedRegistrationId: moved.registrationId });
  assert.equal(store.sessions().find((s) => s.id === moved.id)!.repository, `${root}/moved`);
  assert.deepEqual(store.groups().find((g) => g.id === group.id)!.members, ['codex']);
  assert.equal(run(first.requestId).participants.find((s) => s.id === moved.id)!.registrationId, original.registrationId);
  assert.equal(sent.length, 1);
});
test('a pane moved into a worktree owned by other participants names that blocker, not its free old checkout', async () => {
  const elsewhere = `${root}/elsewhere`; const claude = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  plane.removeGroup(group.id); store.saveSession({ ...claude, repository: elsewhere, cwd: elsewhere, worktree: { root: elsewhere, gitDir: `${elsewhere}/.git`, indexPath: `${elsewhere}/.git/index` } } as ManagedSession);
  const codex = store.sessions().find((s) => s.id === 'codex') as ManagedSession;
  plane.workflow.start({ requestId: randomUUID(), agentId: codex.id, kind: 'instruction', text: 'fixture', confirmReady: true }, [codex], null);
  const moved = (await plane.workspaces()).workspaces.find((w) => w.cwd === root)!.agents.find((a) => a.identity.paneId === '%1')!;
  assert.equal(moved.eligible, false); assert.equal(moved.session, undefined);
  assert.match(moved.reason!, /owns this worktree without it/); assert.doesNotMatch(moved.reason!, /where a run or delivery still owns it/);
  assert.deepEqual(store.sessions().find((s) => s.id === 'claude')!.repository, elsewhere);
});

// Terminal interactions are simulated here. These cases do not certify installed provider behavior.
function checkpointPanes() {
  const list = adapter.listPanes.bind(adapter);
  adapter.listPanes = async () => (await list()).filter((p) => ['%0','%1'].includes(p.identity.paneId));
}
async function interactionStart(more: Partial<ImplementationStart> = {}) {
  checkpointPanes(); const input = request(more); await plane.submitImplementation(input);
  await plane.recordEvent(event(input.requestId, { event: 'turn_started' }));
  const p = run(input.requestId).participants[0]!;
  return { requestId: randomUUID(), runId: input.requestId, commandId: input.requestId, agentId: p.id, registrationId: p.registrationId,
    sessionId: `session-${p.id}`, sourceTurnId: `turn-${input.requestId}`, expectedRevision: 0, confirmPresent: true as const, purpose: 'detail' as const, text: 'Handle empty input too.' };
}
function checkpointDecision(id: string, action: 'review_input' | 'restore' = 'review_input') {
  const cp = plane.interactions.checkpoint(id)!; assert.ok(cp, 'a validated checkpoint must be captured');
  return { requestId: randomUUID(), runId: id, commandId: cp.commandId, expectedRevision: cp.revision, action, confirmReady: true as const };
}
function externalEvent(id: string, more: Partial<HookEvent> = {}): HookEvent {
  const p = run(id).participants[0]!;
  return { ...event(id), commandId: undefined, event: 'turn_started', sourceTurnId: 'external-turn', prompt: 'Explain the result', cliPid: p.cliPid!, startedAt: new Date(Math.max(Date.now(), Date.parse(plane.interactions.checkpoint(id)?.capturedAt ?? '') + 1) || Date.now()).toISOString(), ...more };
}
test('literal update reserves a whole-run hold; validated completion relays once only after explicit reconciliation', async () => {
  const input = await interactionStart(); const first = await plane.submitInteraction(input);
  assert.equal(first.status, 'delivered'); assert.equal(sent.at(-1), input.text);
  assert.equal((await plane.submitInteraction(input)).status, 'delivered'); assert.equal(sent.length, 2);
  await assert.rejects(plane.submitInteraction({ ...input, text: 'different' }), /different input/);
  publish(input.runId, true); await complete(input.runId, codexNative);
  assert.equal(run(input.runId).status, 'paused'); assert.equal(sent.length, 2);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.runId);
  const decision = checkpointDecision(input.runId); await plane.reconcileCheckpoint(decision);
  assert.equal(sent.length, 3); assert.equal(run(input.runId).automaticTurns, 1);
  await plane.reconcileCheckpoint(decision); assert.equal(sent.length, 3);
});
test('input holds final ownership release as well as peer dispatch', async () => {
  const input = await interactionStart({ handoff: false }); await plane.submitInteraction(input);
  publish(input.runId); await complete(input.runId, codexNative);
  assert.equal(run(input.runId).status, 'paused'); assert.equal(run(input.runId).interaction?.disposition, 'complete');
  await plane.reconcileCheckpoint(checkpointDecision(input.runId));
  assert.equal(run(input.runId).status, 'completed'); assert.equal(plane.workflow.owner(`${root}/.git/index`), null); assert.equal(sent.length, 2);
});
test('a Claude plain Send keeps a process baseline, so its reviewed update can finish the run', async () => {
  checkpointPanes(); const input = { ...instruction(), agentId: 'claude' }; await plane.submitStandalone(input);
  await plane.recordEvent(event(input.requestId, { ...claudeNative, event: 'turn_started' }));
  const p = run(input.requestId).participants.find((s) => s.id === 'claude')!;
  const update = { requestId: randomUUID(), runId: input.requestId, commandId: input.requestId, agentId: p.id, registrationId: p.registrationId,
    sessionId: 'session-claude', sourceTurnId: `turn-${input.requestId}`, expectedRevision: 0, confirmPresent: true as const, purpose: 'detail' as const, text: 'One more detail.' };
  assert.equal((await plane.submitInteraction(update)).status, 'delivered');
  assert.ok(plane.workflow.execution(input.requestId)!.baselineProcesses);
  await plane.recordEvent(event(input.requestId, claudeNative));
  assert.equal(run(input.requestId).interaction?.disposition, 'complete');
  await plane.reconcileCheckpoint(checkpointDecision(input.requestId));
  assert.equal(run(input.requestId).status, 'completed'); assert.equal(plane.workflow.owner(`${root}/.git/index`), null); assert.equal(sent.length, 2);
});
test('nonholder and stale revision cannot type; sequential updates keep the original native binding', async () => {
  const input = await interactionStart(); const peer = run(input.runId).participants[1]!;
  await assert.rejects(plane.submitInteraction({ ...input, agentId: peer.id, registrationId: peer.registrationId }), /assignment or input revision/);
  await plane.submitInteraction(input);
  await assert.rejects(plane.submitInteraction({ ...input, requestId: randomUUID() }), /assignment or input revision/);
  await plane.submitInteraction({ ...input, requestId: randomUUID(), expectedRevision: 1, text: 'Preserve whitespace.' });
  assert.equal(plane.workflow.execution(input.commandId)!.sourceTurnId, input.sourceTurnId); assert.equal(sent.length, 3);
});
test('unknown transport input is never replayed and blocks release after completion', async () => {
  const input = await interactionStart(); adapter.send = async () => { throw new Error('transport disconnected'); };
  assert.equal((await plane.submitInteraction(input)).status, 'uncertain');
  assert.equal((await plane.submitInteraction(input)).status, 'uncertain');
  publish(input.runId); await complete(input.runId);
  assert.equal(run(input.runId).status, 'paused'); assert.equal(plane.interactions.checkpoint(input.runId), undefined);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.runId);
});
test('preflight refusal sends no bytes and does not strand a hold', async () => {
  const input = await interactionStart(); adapter.preflight = async () => { throw new Error('copy mode'); };
  assert.equal((await plane.submitInteraction(input)).status, 'rejected'); assert.equal(sent.length, 1); assert.equal(run(input.runId).interaction?.active, false);
});
test('completion wins the preflight race: rejected input restores the saved disposition without typing', async () => {
  const input = await interactionStart({ handoff: false }); let release!: () => void; let entered!: () => void;
  const started = new Promise<void>((r) => { entered = r; }); const gate = new Promise<void>((r) => { release = r; });
  adapter.preflight = async () => { entered(); await gate; };
  const pending = plane.submitInteraction(input); await started;
  publish(input.runId); await complete(input.runId, { cliPid: '100', startedAt: claudeNative.startedAt }); assert.equal(run(input.runId).status, 'paused'); release();
  assert.equal((await pending).status, 'rejected'); assert.equal(run(input.runId).status, 'completed'); assert.equal(sent.length, 1);
});
for (const handoff of [false, true]) test(`external start during input preflight retains ownership and prevents continuation (handoff=${handoff})`, async () => {
  const input = await interactionStart({ handoff }); let release!: () => void; let entered!: () => void;
  const started = new Promise<void>((r) => { entered = r; }); const gate = new Promise<void>((r) => { release = r; });
  adapter.preflight = async () => { entered(); await gate; };
  const pending = plane.submitInteraction(input); await started;
  publish(input.runId, handoff); await complete(input.runId);
  assert.equal(run(input.runId).status, 'paused');
  assert.equal(plane.interactions.checkpoint(input.runId), undefined);
  await plane.recordEvent(externalEvent(input.runId));
  release(); assert.equal((await pending).status, 'rejected');
  assert.equal(run(input.runId).status, 'paused'); assert.equal(run(input.runId).interaction?.fault, true);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.runId);
  assert.equal(plane.interactions.checkpoint(input.runId), undefined); assert.equal(sent.length, 1);
});
test('an uncorrelated native start cannot be attributed to even identical reserved text', async () => {
  const input = await interactionStart(); await plane.submitInteraction(input);
  await plane.recordEvent(externalEvent(input.runId, { prompt: input.text }));
  publish(input.runId); await complete(input.runId);
  assert.equal(run(input.runId).status, 'paused'); assert.equal(run(input.runId).interaction?.fault, true);
  assert.equal(plane.interactions.checkpoint(input.runId), undefined); assert.equal(sent.length, 2);
});
test('checkpoint rejects changed checkout, changed publication and stale confirmations', async () => {
  const input = await interactionStart(); await plane.submitInteraction(input); publish(input.runId, true); await complete(input.runId);
  const decision = checkpointDecision(input.runId);
  appendFileSync(join(root, 'app.txt'), 'unexpected writer\n');
  await assert.rejects(plane.reconcileCheckpoint(decision), /leftovers|checkout changed/i);
  git('restore', 'app.txt');
  const path = plane.workflow.execution(input.runId)!.implementation!.resultPath;
  const raw = readFileSync(path, 'utf8'); const changed = JSON.parse(raw); changed.summary = 'Changed after capture'; writeFileSync(path, JSON.stringify(changed));
  await assert.rejects(plane.reconcileCheckpoint(decision), /result changed/); writeFileSync(path, raw);
  await plane.action({ action: 'pause', runId: input.runId });
  await assert.rejects(plane.reconcileCheckpoint(decision), /checkpoint is incomplete/); assert.equal(sent.length, 2);
});
test('restore requires a pre-existing validated boundary and exact external finish; it never dispatches', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  assert.equal(run(input.requestId).status, 'waiting'); const external = externalEvent(input.requestId);
  await plane.recordEvent(external); assert.equal(run(input.requestId).status, 'paused');
  // This settled waiting checkpoint keeps its guidance when unrelated activity pauses the run.
  assert.match(run(input.requestId).reason, /External native activity paused the settled checkpoint/);
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId, 'restore')), /checkpoint is incomplete/);
  await plane.recordEvent({ ...external, event: 'turn_complete' });
  const decision = checkpointDecision(input.requestId, 'restore'); await plane.reconcileCheckpoint(decision); await plane.reconcileCheckpoint(decision);
  assert.equal(run(input.requestId).status, 'waiting'); assert.equal(run(input.requestId).automaticTurns, 1); assert.equal(sent.length, 2);
  await plane.action({ action: 'continue', runId: input.requestId, expectedCommandId: review, confirmReady: true }); assert.equal(sent.length, 3);
});
test('external completion without start cannot restore a paused checkpoint', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  await plane.recordEvent(externalEvent(input.requestId, { event: 'turn_complete' }));
  assert.equal(plane.interactions.checkpoint(input.requestId)!.fault, true);
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId, 'restore')), /checkpoint is incomplete/); assert.equal(sent.length, 2);
});
test('restart preserves unresolved input and the original checkpoint but invalidates prior confirmations', async () => {
  const input = await interactionStart(); await plane.submitInteraction(input); publish(input.runId, true); await complete(input.runId);
  const decision = checkpointDecision(input.runId);
  plane = new ControlPlane(new Controller(config(), store, adapter));
  await plane.recovered;
  assert.equal(plane.interactions.records().length, 1); assert.equal(plane.interactions.checkpoint(input.runId)!.fault, false);
  assert.ok(plane.interactions.checkpoint(input.runId)!.revision > decision.expectedRevision);
  await assert.rejects(plane.reconcileCheckpoint(decision), /checkpoint is incomplete/); assert.equal(sent.length, 2);
});

test('two clients share one pending input reservation, including key-only transport', async () => {
  const base = await interactionStart(); let release!: () => void; let entered!: () => void; const keys: string[] = [];
  const gate = new Promise<void>((r) => { release = r; }); const began = new Promise<void>((r) => { entered = r; });
  adapter.press = async (_session, key) => { keys.push(key); entered(); await gate; };
  const input = { ...base, text: undefined, purpose: 'key' as const, key: 'Escape' as const, confirmInterrupt: true as const };
  const first = plane.submitInteraction(input); await began;
  assert.equal((await plane.submitInteraction(input)).status, 'sending');
  await assert.rejects(plane.submitInteraction({ ...input, requestId: randomUUID(), expectedRevision: 1 }), /unresolved input/);
  assert.throws(() => plane.action({ action: 'takeover', runId: input.runId, confirmReady: true }), /terminal input to finish/);
  assert.equal(plane.workflow.activeExecutions().filter((t) => t.runId === input.runId).length, 1);
  release(); assert.equal((await first).status, 'delivered'); assert.deepEqual(keys, ['Escape']); assert.equal(sent.length, 1);
});

test('delayed external native evidence from before a checkpoint cannot restore it', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  const external = externalEvent(input.requestId, { startedAt: '2020-01-01T00:00:00.000Z' });
  await plane.recordEvent(external); await plane.recordEvent({ ...external, event: 'turn_complete' });
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId, 'restore')), /checkpoint is incomplete/);
  assert.equal(plane.interactions.checkpoint(input.requestId)!.fault, true); assert.equal(sent.length, 2);
});

test('native work in an unselected discovered checkout agent faults an unfinished input hold', async () => {
  const first = request(); await plane.submitImplementation(first); await plane.recordEvent(event(first.requestId, { event: 'turn_started' }));
  const foreground = adapter.foreground.bind(adapter);
  adapter.foreground = async (s) => s.identity.paneId === '%3' ? '103' : foreground(s);
  const discovered = (await plane.state()).sessions.find((s) => s.identity.paneId === '%3')!; assert.ok(discovered);
  assert.equal(store.sessions().some((s) => s.id === discovered.id), false);
  const holder = run(first.requestId).participants[0]!;
  await plane.submitInteraction({ requestId: randomUUID(), runId: first.requestId, commandId: first.requestId, agentId: holder.id, registrationId: holder.registrationId,
    sessionId: 'session-codex', sourceTurnId: `turn-${first.requestId}`, expectedRevision: 0, confirmPresent: true, purpose: 'detail', text: 'Explain edge cases.' });
  await plane.recordEvent({ event: 'turn_started', source: 'codex', identity: discovered.identity, paneId: '%3', socketPath: discovered.identity.socketPath,
    cliPid: '103', startedAt: new Date().toISOString(), sessionId: 'discovered-session', sourceTurnId: 'outside', prompt: 'Other work' });
  assert.equal(run(first.requestId).status, 'paused'); assert.equal(run(first.requestId).interaction?.fault, true);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), first.requestId); assert.equal(sent.length, 2);
});

/** Keep the original mock pane list when the controller also publishes the simulated launches. */
async function managedTmuxPlane() {
  const panes = await adapter.listPanes();
  adapter.listPanes = async () => panes;
  recordManagedPanes(store, (await resolveWorktree(root))!, panes.filter(p => ['%0', '%1'].includes(p.identity.paneId)));
  adapter.foreground = async s => String(100 + Number(s.identity.paneId.slice(1)));
  plane = new ControlPlane(new Controller({ ...config(), mode: 'tmux' }, store, adapter));
}
/** Real cwd/index inspection with simulated panes; the extra pane is never registered or selected. */
async function subdirectoryPanes(command = 'codex') {
  const subdirectory = join(root, 'web'); mkdirSync(subdirectory);
  const inspect = adapter.inspect.bind(adapter), list = adapter.listPanes.bind(adapter);
  adapter.inspect = async id => ({ ...await inspect(id), ...(id === '%3' ? { cwd: subdirectory, command } : {}) });
  adapter.listPanes = async () => (await list()).filter(p => ['%0', '%1', '%3'].includes(p.identity.paneId));
  await managedTmuxPlane();
  for (const session of store.sessions() as ManagedSession[]) await plane.recordEvent({
    event: 'session_started', source: session.agentType as 'codex' | 'claude', sessionId: `session-${session.id}`,
    identity: session.identity, paneId: session.identity.paneId, socketPath: session.identity.socketPath,
    cliPid: session.cliPid!, startedAt: new Date().toISOString(),
  });
  return adapter.inspect('%3');
}
test('a subdirectory agent stays out of selectable groups but its external prompt pauses the shared checkout', async () => {
  const extra = await subdirectoryPanes(); const input = request(); await plane.submitImplementation(input);
  const discovery = await plane.workspaces(), state = await plane.state();
  assert.deepEqual(discovery.workspaces.map(w => w.cwd), [root]); assert.equal(discovery.skipped[0]!.panes, 1);
  assert.equal('directories' in discovery, false);
  assert.equal(state.sessions.some(s => s.identity.paneId === '%3'), false);
  assert.deepEqual(state.groups.flatMap(g => g.members), ['codex', 'claude']);
  await plane.recordEvent({ event: 'turn_started', source: 'codex', identity: extra.identity, paneId: '%3', socketPath: extra.identity.socketPath,
    cliPid: '103', startedAt: new Date().toISOString(), sessionId: 'subdirectory-session', sourceTurnId: 'external', prompt: 'Edit this checkout' });
  assert.equal(run(input.requestId).status, 'paused');
  assert.match(run(input.requestId).reason!, /outside its current assignment/);
  publish(input.requestId, true); await complete(input.requestId);
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 1);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
});
for (const command of ['codex', 'zsh']) test(`a subdirectory ${command} with unknown activity prevents a recoverable checkpoint`, async () => {
  await subdirectoryPanes(command); const input = request({ autoContinue: false }); await plane.submitImplementation(input);
  publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  assert.equal(run(input.requestId).status, 'waiting');
  assert.equal(plane.interactions.checkpoint(input.requestId), undefined);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
});
test('a settled subdirectory agent remains part of checkpoint identity and background checks', async () => {
  const extra = await subdirectoryPanes();
  await plane.recordEvent({ event: 'session_started', source: 'codex', identity: extra.identity, paneId: '%3', socketPath: extra.identity.socketPath,
    cliPid: '103', startedAt: new Date().toISOString(), sessionId: 'subdirectory-session' });
  const input = request({ autoContinue: false }); await plane.submitImplementation(input);
  publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  const cp = plane.interactions.checkpoint(input.requestId)!; assert.ok(cp);
  assert.deepEqual(cp.sessions.map(s => s.identity.paneId).sort(), ['%0', '%1', '%3']);
  const external = externalEvent(input.requestId, { identity: extra.identity, paneId: '%3', cliPid: '103', sessionId: 'subdirectory-session' });
  await plane.recordEvent(external); assert.equal(run(input.requestId).status, 'paused');
  await plane.recordEvent({ ...external, event: 'turn_complete' });
  const decision = checkpointDecision(input.requestId, 'restore');
  const extraSession = cp.sessions.find(s => s.identity.paneId === '%3')!;
  adapter.trees.set(extraSession.id, [{ pid: '999', command: 'background-job' }]);
  await assert.rejects(plane.reconcileCheckpoint(decision), /background processes remain/i);
  adapter.trees.delete(extraSession.id);
  await plane.reconcileCheckpoint(decision); assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, 2);
  assert.equal(store.sessions().some(s => s.id === extraSession.id), false);
});

test('concurrent external completions retain settlement evidence for both checkout agents', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  const cp = plane.interactions.checkpoint(input.requestId)!; const first = externalEvent(input.requestId);
  const second = event(review, { commandId: undefined, sourceTurnId: 'peer-external', cliPid: '101', startedAt: new Date(Date.parse(cp.capturedAt) + 2).toISOString(), event: 'turn_started', prompt: 'Explain the review' });
  await Promise.all([plane.recordEvent(first), plane.recordEvent(second)]);
  await Promise.all([plane.recordEvent({ ...first, event: 'turn_complete' }), plane.recordEvent({ ...second, event: 'turn_complete' })]);
  assert.deepEqual(Object.values(plane.interactions.checkpoint(input.requestId)!.external).map((e) => e.state), ['clear','clear']);
  await plane.reconcileCheckpoint(checkpointDecision(input.requestId, 'restore')); assert.equal(run(input.requestId).status, 'waiting'); assert.equal(sent.length, 2);
});

test('a copied finished-command marker never exempts a different native turn from checkpoint faults', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  await plane.recordEvent(event(review, { event: 'turn_started', sourceTurnId: 'copied-marker-new-turn', cliPid: '101', startedAt: new Date().toISOString() }));
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(plane.interactions.checkpoint(input.requestId)!.fault, true);
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId, 'restore')), /checkpoint is incomplete/); assert.equal(sent.length, 2);
});

test('the console view bounds terminal input like recent commands but never hides unresolved input', async () => {
  const template = await interactionStart();
  const record = (status: 'delivered' | 'uncertain') => {
    const at = new Date().toISOString();
    plane.interactions.save({ input: { ...template, requestId: randomUUID() }, repository: root, status, createdAt: at, updatedAt: at, error: null });
  };
  record('uncertain'); // The oldest record still owns the run, so truncation must not drop it.
  for (let i = 0; i < 35; i++) record('delivered');
  const view = plane.interactions.recent();
  assert.equal(view.length, 31); assert.equal(view[0]!.status, 'uncertain');
  assert.equal(view.filter((r) => r.status === 'uncertain').length, 1);
  assert.equal(plane.interactions.records().length, 36); // export and reconciliation still see everything
  assert.equal((await plane.state()).interactions!.length, 31);
  assert.equal(plane.interactions.pending(template.runId), true);
});

test('a released run leaves no checkpoint to scan or restore', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  assert.ok(plane.interactions.checkpoint(input.requestId)); assert.equal(plane.interactions.activeCheckpoints().length, 1);
  await plane.action({ runId: input.requestId, action: 'takeover', confirmReady: true });
  assert.equal(plane.workflow.owner(`${root}/.git/index`), null);
  assert.equal(plane.interactions.activeCheckpoints().length, 0);
  assert.equal((await plane.state()).checkpoints!.length, 0);
  plane.interactions.prune(); assert.equal(plane.interactions.checkpoint(input.requestId), undefined);
});

/** Simulated wire socket; the actual custom-host WebSocket path has a separate real-host probe. */
const takeNativeKeyboard = () => acquireKeyboard(plane, 'codex');
async function pausedTerminalFollowUp() {
  checkpointPanes();
  const { id } = await plane.submitStandalone(instruction());
  await plane.recordEvent(event(id, { ...codexNative, event: 'turn_started' }));
  const { opened, result } = await takeNativeKeyboard();
  await plane.terminals.input(opened.connectionId, { generation: result.generation, seq: 1, encoding: 'utf8', data: 'More context\r' });
  await complete(id, codexNative);
  const followUp = externalEvent(id);
  await plane.recordEvent(followUp);
  const released = await plane.terminals.keyboard(opened.connectionId, { requestId: randomUUID(), action: 'release',
    expectedBootId: plane.authority.bootId, expectedGeneration: result.generation });
  const period = released.manualSession!;
  const turn = (await plane.state()).executions.find(t => t.commandId === id)!;
  assert.equal(turn.status, 'finished');
  assert.deepEqual(turn.terminalTurn, { sourceTurnId: followUp.sourceTurnId, startedAt: followUp.startedAt });
  const input = { requestId: randomUUID(), runId: id, commandId: id, agentId: turn.agentId,
    registrationId: run(id).participants.find(p => p.id === turn.agentId)!.registrationId, sessionId: turn.sessionId!,
    sourceTurnId: turn.sourceTurnId!, terminalTurn: turn.terminalTurn, expectedRevision: run(id).interaction!.revision,
    purpose: 'detail' as const, confirmPresent: true as const, text: 'Also handle empty input.' };
  await assert.rejects(plane.submitInteraction(input), /Manual terminal input/);
  await plane.reconcileManual({ requestId: randomUUID(), manualSessionId: period.id, expectedRevision: period.revision,
    confirmInspected: true, note: 'Inspected the terminal follow-up.' });
  return { id, input, followUp };
}
test('Control can update a live terminal follow-up after Display without taking over or rebinding the assignment', async () => {
  const { id, input, followUp } = await pausedTerminalFollowUp();
  const original = plane.workflow.execution(id), held = run(id);
  await assert.rejects(plane.submitInteraction({ ...input, purpose: 'answer' }), /Only an update/);
  await assert.rejects(plane.submitInteraction({ ...input, terminalTurn: undefined }), /assignment or input revision/);
  const first = await plane.submitInteraction(input);
  assert.equal(first.status, 'delivered');
  assert.deepEqual(await plane.submitInteraction(input), first);
  await assert.rejects(plane.submitInteraction({ ...input, requestId: randomUUID() }), /assignment or input revision/);
  assert.equal((await plane.submitInteraction({ ...input, requestId: randomUUID(), expectedRevision: input.expectedRevision + 1, text: 'One more detail.' })).status, 'delivered');
  assert.deepEqual(sent.slice(1), [input.text, 'One more detail.']);
  await plane.recordEvent({ ...followUp, event: 'turn_complete' });
  assert.equal((await plane.state()).executions.find(t => t.commandId === id)?.terminalTurn, undefined);
  assert.deepEqual(plane.workflow.execution(id), original);
  assert.equal(run(id).interaction?.fault, held.interaction?.fault);
  assert.equal(run(id).status, 'paused');
  assert.equal(plane.workflow.owner(held.lockKey), id);
  assert.equal(plane.workflow.turns(id).length, 1);
  await plane.terminals.shutdown();
});
test('a terminal follow-up that changes during input checks receives no bytes and cannot reuse the old confirmation', async () => {
  const { id, input, followUp } = await pausedTerminalFollowUp();
  adapter.preflight = async () => {
    await plane.recordEvent({ ...followUp, sourceTurnId: 'different', startedAt: new Date(Date.parse(followUp.startedAt!) + 1).toISOString() });
  };
  assert.equal((await plane.submitInteraction(input)).status, 'rejected');
  await assert.rejects(plane.submitInteraction({ ...input, requestId: randomUUID(), expectedRevision: run(id).interaction!.revision }), /follow-up changed/);
  assert.equal(sent.length, 1);
  assert.equal(run(id).status, 'paused');
  await plane.terminals.shutdown();
});
test('a follow-up reported on another listener needs a current native receipt and matching journal entry', () => {
  const tracker = new AgentActivityTracker(adapter, undefined, store.db);
  const member = store.sessions().find(s => s.id === 'codex') as ManagedSession;
  const i = member.identity, key = 'b'.repeat(64);
  const stream = 'live:' + JSON.stringify([member.agentType, i.socketPath, i.serverPid, i.serverStarted, i.paneId, i.panePid, member.cliPid]);
  const live = { sourceTurnId: 'extra', startedAt: new Date().toISOString(), sessionId: 'same-session',
    updatedAt: new Date().toISOString(), provenance: 'native', state: 'working', finished: false, spool: { key, seq: 2 } };
  const write = store.db.prepare('INSERT OR REPLACE INTO agent_activity(stream,value) VALUES(?,?)');
  write.run(stream, JSON.stringify(live));
  const current = () => tracker.terminalTurn(member, live.sessionId);
  assert.equal(current(), undefined);
  store.db.prepare('INSERT INTO hook_spool_cursors(stream,seq) VALUES(?,?)').run(key, 2);
  write.run(key, JSON.stringify({ origin: { pid: member.cliPid }, state: 'working', session: live.sessionId, turn: live.sourceTurnId, startedAt: live.startedAt }));
  assert.equal(current()?.sourceTurnId, 'extra');
  write.run(stream, JSON.stringify({ ...live, updatedAt: '2020-01-01T00:00:00.000Z' }));
  assert.equal(current(), undefined);
  write.run(stream, JSON.stringify(live));
  store.db.prepare("UPDATE hook_spool_cursors SET gap='missed event' WHERE stream=?").run(key);
  assert.equal(current(), undefined);
});
test('an explicit Pause revokes the terminal follow-up even when the same agent is still working', async () => {
  const { id, input } = await pausedTerminalFollowUp();
  await plane.action({ runId: id, action: 'pause' });
  assert.equal((await plane.state()).executions.find(t => t.commandId === id)?.terminalTurn, undefined);
  await assert.rejects(plane.submitInteraction(input), /assignment or input revision/);
  assert.equal(sent.length, 1);
  await plane.terminals.shutdown();
});
test('recovery leaves a partial write under inspection even after the original keyboard disconnects', async () => {
  checkpointPanes();
  const input = request(), id = input.requestId;
  await plane.submitImplementation(input);
  const {opened, result} = await takeNativeKeyboard();
  const period = result.manualSession!;
  plane.authority.frame(period.id, opened.connectionId, result.generation, 1, 'admitted');
  plane.authority.markInput(period.id, opened.connectionId, result.generation, 7, 1);
  publish(id, true); await complete(id, codexNative);
  await restartController();
  const hold = run(id).recovery!;
  assert.equal(hold.state, 'inspect'); assert.match(hold.detail, /keyboard write/);
  await assert.rejects(async () => plane.action({ action: 'resume', runId: id, expectedCommandId: id, expectedRevision: hold.revision, confirmReady: true }));
  assert.equal(plane.authority.get(period.id).reconciliationRequired, true);
  assert.equal(sent.length, 1); assert.equal(plane.workflow.owner(run(id).lockKey), id);
});
test('recovery clears a drained unused keyboard and advances one work turn without confirmation', async () => {
  checkpointPanes();
  const input = request(), id = input.requestId; await plane.submitImplementation(input);
  const keyboard = await takeNativeKeyboard();
  publish(id, true); await complete(id, codexNative);
  assert.equal(run(id).recovery?.state, 'confirm');
  await plane.terminals.keyboard(keyboard.opened.connectionId, { requestId: randomUUID(), action: 'release',
    expectedBootId: plane.authority.bootId, expectedGeneration: keyboard.result.generation });
  await waitFor(() => plane.workflow.execution(run(id).currentCommandId)?.agentId === 'claude' && sent.length === 2);
  assert.equal(plane.authority.pending().length, 0);
  assert.equal(run(id).automaticTurns, 1);
  await plane.terminals.shutdown();
});
test('recovery stops exactly the confirmed writers and sends a fixed-role review once', async () => {
  checkpointPanes(); const input = request({ policy: 'worker_reviewer', workerId: 'codex' });
  const id = input.requestId;
  await plane.submitImplementation(input);
  const first = await takeNativeKeyboard(), second = await takeNativeKeyboard();
  const type = (seq: number) => plane.terminals.input(first.opened.connectionId, { generation: first.result.generation, seq, encoding: 'utf8', data: 'part' });
  await type(1); publish(id, true); await complete(id, { cliPid: '100', startedAt: claudeNative.startedAt });
  const held = run(id);
  assert.equal(held.recovery?.state, 'confirm', held.recovery?.detail); assert.equal(held.recovery!.writers.length, 2);
  const confirm = { runId: id, action: 'resume' as const, expectedCommandId: id, expectedRevision: held.recovery!.revision, confirmReady: true as const };
  await type(2);
  await assert.rejects(async () => plane.action(confirm), /input changed|invalidated/);
  assert.equal(plane.authority.pending()[0]!.writers.filter(w => w.live).length, 2); assert.equal(sent.length, 1);
  await waitFor(() => run(id).recovery?.state === 'confirm' && run(id).recovery?.revision !== confirm.expectedRevision);
  const latest = { ...confirm, expectedRevision: run(id).recovery!.revision };
  const results = await Promise.allSettled([plane.action(latest), plane.action(latest)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, JSON.stringify(results));
  assert.equal(sent.length, 2); assert.equal(plane.authority.pending().length, 0);
  assert.equal(plane.workflow.execution(run(id).currentCommandId)!.implementation!.identity.action, 'review');
  assert.equal(run(id).automaticTurns, 1); assert.equal(journal().length, 1);
  await assert.rejects(plane.terminals.input(second.opened.connectionId, { generation: second.result.generation, seq: 1, encoding: 'utf8', data: 'late' }));
  await plane.terminals.shutdown();
});
test('recovery follows a later ordered clear Stop without a browser or another delivery of the work', async () => {
  checkpointPanes(); const { input, active } = await blockedClaude();
  const id = input.requestId;
  await plane.recordEvent(event(id, { ...claudeNative, completionSequence: 2 }));
  await plane.recordEvent(active);
  assert.equal(sent.length, 2, run(id).recovery?.detail);
  assert.equal(journal().length, 1); assert.equal(run(id).automaticTurns, 1);
});
test('recovery requires inspection when an answer receipt overlaps the source completion', async () => {
  const input = await interactionStart();
  publish(input.runId, true);
  adapter.send = async () => { await complete(input.runId, codexNative); };
  const record = await plane.submitInteraction({ ...input, purpose: 'answer' });
  assert.equal(record.overlappedCompletion, true);
  assert.equal(run(input.runId).recovery?.state, 'confirm');
  assert.equal(sent.length, 1);
});
test('an answer is refused before typing if the completion arrived during preflight', async () => {
  const input = await interactionStart();
  publish(input.runId, true);
  let finishing!: ReturnType<ControlPlane['recordEvent']>;
  adapter.preflight = async () => {
    adapter.preflight = async () => {};
    finishing = plane.recordEvent(event(input.runId, codexNative));
  };
  const record = await plane.submitInteraction({ ...input, purpose: 'answer' });
  assert.equal(plane.workflow.execution(input.runId)!.completion, undefined);
  await finishing;
  assert.equal(record.status, 'rejected');
  assert.ok(!sent.includes(input.text));
  assert.equal(sent.length, 2);
  assert.equal(run(input.runId).automaticTurns, 1);
  assert.equal(run(input.runId).interaction?.active, false);
});
test('recovery refuses a checkpoint that lacks native lifecycle evidence', async () => {
  const input = await interactionStart(); await plane.submitInteraction(input);
  publish(input.runId, true); await complete(input.runId);
  assert.equal(run(input.runId).recovery?.state, 'inspect');
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.runId)), /completion evidence/);
  assert.equal(sent.length, 2);
});
test('recovery consumes one delivered answer and the terminal report closes the same run', async () => {
  const input = await interactionStart({ handoff: false });
  await plane.submitInteraction({ ...input, purpose: 'answer' });
  publish(input.runId);
  await complete(input.runId, { cliPid: '100', startedAt: claudeNative.startedAt });
  assert.equal(run(input.runId).status, 'completed', run(input.runId).recovery?.detail);
  assert.equal(plane.workflow.owner(run(input.runId).lockKey), null);
  assert.equal(sent.length, 2);
});
test('native keyboard holds a running implementation completion once; release does not dispatch its saved successor', async () => {
  checkpointPanes(); const input = request(); await plane.submitImplementation(input);
  const keyboard = await takeNativeKeyboard();
  assert.equal(run(input.requestId).interaction?.origin, 'keyboard');
  publish(input.requestId, true); await complete(input.requestId, codexNative); await complete(input.requestId, codexNative);
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).interaction?.disposition, 'automatic'); assert.equal(sent.length, 1);
  const released = await plane.terminals.keyboard(keyboard.opened.connectionId, { requestId: randomUUID(), action: 'releaseSettled', expectedBootId:plane.authority.bootId,expectedGeneration: keyboard.result.generation, confirmReady: true });
  assert.equal(released.manualSession?.reconciliationRequired, false, released.reason); assert.equal(sent.length, 1);
  await plane.reconcileCheckpoint(checkpointDecision(input.requestId)); assert.equal(sent.length, 2);
  await plane.terminals.shutdown();
});
test('Review input and continue: after a plain stop and the human input decision, the checkpoint review dispatches the queued successor once, keeping the run', async () => {
  checkpointPanes(); const input = request(); await plane.submitImplementation(input);
  await takeNativeKeyboard();
  publish(input.requestId, true); await complete(input.requestId, codexNative);
  const held = run(input.requestId);
  assert.equal(held.status, 'paused'); assert.equal(held.interaction?.disposition, 'automatic'); assert.equal(sent.length, 1);
  assert.deepEqual([held.implementation!.next?.agentId, held.implementation!.latestPublication?.entry.commandId], ['claude', input.requestId]);
  // While typing still holds the server, checkpoint review is refused and nothing is dispatched.
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId)), /Manual terminal input/); assert.equal(sent.length, 1);
  // The browser's sequence: stop the live writers without claiming settlement, record the human decision, then review the checkpoint.
  let manual = plane.authority.pending()[0]!;
  manual = await plane.terminals.stop({ requestId: randomUUID(), expectedBootId: plane.authority.bootId, manualSessionId: manual.id, expectedRevision: manual.revision,
    writers: manual.writers.filter((w) => w.live).map((w) => ({ connectionId: w.connectionId, generation: w.generation, revision: w.revision })) });
  assert.equal(manual.reconciliationRequired, true);
  await plane.reconcileManual({ requestId: randomUUID(), manualSessionId: manual.id, expectedRevision: manual.revision, confirmInspected: true,
    note: 'Acknowledged the listed consequences at an action and chose to proceed.' });
  assert.equal(plane.authority.blocked, false); assert.equal(run(input.requestId).status, 'paused'); assert.equal(sent.length, 1);
  const decision = checkpointDecision(input.requestId); await plane.reconcileCheckpoint(decision);
  assert.equal(sent.length, 2); assert.equal(run(input.requestId).status, 'running'); assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  assert.equal(plane.workflow.execution(run(input.requestId).currentCommandId)!.agentId, 'claude');
  await plane.reconcileCheckpoint(decision); assert.equal(sent.length, 2);
  await plane.terminals.shutdown();
});
async function waitFor(check: () => boolean, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < deadline, 'timed out waiting for the controller'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
test('a Claude completion under a keyboard hold captures its checkpoint once the Stop hook exits', async () => {
  checkpointPanes(); const input = request({ agentId: 'claude' }); await plane.submitImplementation(input);
  const keyboard = await takeNativeKeyboard();
  adapter.trees.set('claude', [{ pid: '900', command: 'node' }]);
  publish(input.requestId, true); await complete(input.requestId, { ...claudeNative, reporterPid: '900', completionSequence: 1 });
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).interaction?.disposition, 'automatic');
  assert.equal(plane.interactions.checkpoint(input.requestId), undefined); // the reporting Stop hook is still running
  adapter.trees.set('claude', []);
  await waitFor(() => !!plane.interactions.checkpoint(input.requestId));
  assert.equal(plane.interactions.checkpoint(input.requestId)!.kind, 'interaction'); assert.equal(sent.length, 1);
  const released = await plane.terminals.keyboard(keyboard.opened.connectionId, { requestId: randomUUID(), action: 'releaseSettled', expectedBootId:plane.authority.bootId,expectedGeneration: keyboard.result.generation, confirmReady: true });
  assert.equal(released.manualSession?.reconciliationRequired, false, released.reason);
  await plane.reconcileCheckpoint(checkpointDecision(input.requestId)); assert.equal(sent.length, 2);
  await plane.terminals.shutdown();
});
test('a held checkpoint waits for an unknown peer to settle and is captured by its later lifecycle evidence', async () => {
  checkpointPanes(); await managedTmuxPlane();
  const started = (id: string) => { const s = store.sessions().find(x => x.id === id) as ManagedSession;
    return plane.recordEvent({ event: 'session_started', source: s.agentType as 'codex' | 'claude', sessionId: `session-${s.id}`, identity: s.identity, paneId: s.identity.paneId,
      socketPath: s.identity.socketPath, cliPid: s.cliPid!, startedAt: new Date().toISOString() }); };
  await started('claude'); // Codex has no activity evidence yet, as after a backend restart.
  const input = request({ agentId: 'claude' }); await plane.submitImplementation(input);
  plane.workflow.beginKeyboard(input.requestId);
  adapter.trees.set('claude', [{ pid: '900', command: 'node' }]);
  publish(input.requestId, true); await complete(input.requestId, { reporterPid: '900', completionSequence: 1 });
  adapter.trees.set('claude', []);
  await waitFor(() => !plane['completingHooks'].has(input.requestId));
  assert.equal(run(input.requestId).status, 'paused'); assert.equal(run(input.requestId).interaction?.disposition, 'automatic');
  assert.equal(plane.interactions.checkpoint(input.requestId), undefined); assert.equal(sent.length, 1);
  await started('codex');
  assert.equal(plane.interactions.checkpoint(input.requestId)?.kind, 'interaction'); assert.equal(sent.length, 1);
});
test('native keyboard preserves a waiting checkpoint rather than recapturing intervening edits', async () => {
  checkpointPanes(); const input = request({ autoContinue: false }); await plane.submitImplementation(input); publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; publish(review, true); await complete(review);
  const checkpoint = plane.interactions.checkpoint(input.requestId)!;
  const keyboard = await takeNativeKeyboard();
  assert.equal(plane.interactions.checkpoint(input.requestId)!.fingerprint, checkpoint.fingerprint);
  assert.equal(run(input.requestId).interaction?.disposition, 'waiting');
  appendFileSync(join(root, 'app.txt'), 'manual edit\n');
  const released = await plane.terminals.keyboard(keyboard.opened.connectionId, { requestId: randomUUID(), action: 'releaseSettled', expectedBootId:plane.authority.bootId,expectedGeneration: keyboard.result.generation, confirmReady: true });
  assert.equal(released.manualSession?.reconciliationRequired, true); assert.match(released.reason, /changed/); assert.equal(sent.length, 2);
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId, 'restore')), /Manual terminal input/);
  plane.interactions.invalidate(input.requestId, 'Fixture checkpoint requires takeover.');
  const retainedRun = run(input.requestId), retainedCheckpoint = plane.interactions.checkpoint(input.requestId)!;
  assert.equal(retainedCheckpoint.fault, true);
  const manual = plane.authority.pending()[0]!;
  await plane.reconcileManual({ requestId: randomUUID(), manualSessionId: manual.id, expectedRevision: manual.revision, confirmInspected: true,
    note: 'Inspected changed checkout and possible effects; affected run still needs takeover.' });
  assert.equal(plane.authority.blocked, false);
  assert.deepEqual(run(input.requestId), retainedRun); assert.deepEqual(plane.interactions.checkpoint(input.requestId), retainedCheckpoint);
  assert.equal(run(input.requestId).interaction?.origin, 'keyboard'); assert.equal(sent.length, 2);
  await assert.rejects(plane.reconcileCheckpoint(checkpointDecision(input.requestId)), /checkpoint is incomplete/);
  await plane.terminals.shutdown();
});

const uploaded = (bytes = png(), workspace = root) => plane.attachments.upload(upload(workspace, bytes));
const assignmentOf = (id: string) => JSON.parse(readFileSync(join(plane.workflow.assignmentDirectory, `${id}.json`), 'utf8'));
test('plain Send with images types only its manifest path, freezes and pins the images, and deduplicates by request', async () => {
  const image = await uploaded(); const input = parseStandalone({ ...instruction(), attachments: [image.id] });
  const record = await plane.submitStandalone(input); assert.equal(record.status, 'delivered');
  const path = plane.workflow.manifestPath(input.requestId);
  assert.deepEqual(sent, [`Read the task input at ${JSON.stringify(path)}. Carry out its instruction; first inspect every image file it lists. [altcli-command:${input.requestId}]`]);
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual({ ...manifest, attachments: manifest.attachments.map((a: { id: string; sha256: string; mediaType: string }) => [a.id, a.sha256, a.mediaType]) },
    { schema: 1, commandId: input.requestId, instruction: 'Explain the pending changes.', attachments: [[image.id, image.sha256, 'image/png']] });
  assert.deepEqual(readFileSync(manifest.attachments[0].path), png());
  assert.deepEqual(run(input.requestId).attachments, manifest.attachments);
  assert.equal(run(input.requestId).participants.length, 2);
  await assert.rejects(plane.attachments.remove(image.id), /may already have been used/);
  assert.deepEqual(await plane.submitStandalone(input), record); assert.equal(sent.length, 1);
  await assert.rejects(plane.submitStandalone({ ...input, attachments: [(await uploaded(png(3, 2, 1))).id] }), /another instruction/);
  // Text-only Send keeps its original wire format.
  await complete(input.requestId);
  const plain = instruction(); await plane.submitStandalone(plain);
  assert.equal(sent[1], `Explain the pending changes. [altcli-command:${plain.requestId}]`);
});
test('images are refused for unverified recipients, other workspaces and missing uploads before any run starts', async () => {
  const image = await uploaded();
  // Only Claude Code and Codex are eligible members today, so the recipient check guards future adapters; exercise it directly.
  const claude = store.sessions().find((s) => s.id === 'claude') as ManagedSession;
  const admit = (plane as unknown as { admitAttachments(ids: string[], workspace: string, recipients: ManagedSession[]): Promise<unknown> }).admitAttachments.bind(plane);
  await assert.rejects(admit([image.id], root, [{ ...claude, agentType: 'other' }]), /verified only for Claude Code and Codex recipients; Claude Code cannot/);
  assert.equal((await admit([image.id], root, [claude]) as unknown[]).length, 1);
  store.db.prepare("UPDATE attachments SET value=json_set(value,'$.workspace','/elsewhere') WHERE id=?").run(image.id);
  await assert.rejects(plane.submitStandalone(parseStandalone({ ...instruction(), attachments: [image.id] })), /belongs to another workspace/);
  const removed = await uploaded(png(3, 2, 3)); await plane.attachments.remove(removed.id);
  await assert.rejects(plane.submitImplementation(request({ attachments: [removed.id] })), /missing, still uploading/);
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM attachment_refs').get() as { n: number }).n, 0);
});
test('committed work gives the worker and the peer reviewer the same immutable images; they never become project changes', async () => {
  const first = await uploaded(), second = await uploaded(png(4, 4, 9));
  const input = request({ attachments: [second.id, first.id] });
  assert.equal((await plane.submitImplementation(input)).status, 'delivered');
  const work = assignmentOf(input.requestId);
  assert.deepEqual(work.attachments.map((a: { id: string }) => a.id), [second.id, first.id]);
  assert.deepEqual(work.attachments, run(input.requestId).attachments);
  publish(input.requestId, true); await complete(input.requestId);
  const review = run(input.requestId).currentCommandId; assert.notEqual(review, input.requestId);
  const reviewer = assignmentOf(review);
  assert.equal(reviewer.identity.action, 'review_and_improve'); assert.deepEqual(reviewer.attachments, work.attachments);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual((store.db.prepare('SELECT DISTINCT kind, ref_id FROM attachment_refs').all() as { kind: string; ref_id: string }[]), [{ kind: 'run', ref_id: input.requestId }]);
});
test('changed or missing image bytes stop a later dispatch, pause with ownership retained, and are never regenerated', async () => {
  const image = await uploaded(); const input = request({ attachments: [image.id] });
  await plane.submitImplementation(input);
  const [descriptor] = run(input.requestId).attachments!;
  publish(input.requestId, true);
  writeFileSync(descriptor!.path, png(3, 2, 1));
  await complete(input.requestId);
  assert.equal(sent.length, 1);
  const paused = run(input.requestId);
  assert.equal(paused.status, 'paused'); assert.match(paused.reason, /image is missing or changed/);
  assert.equal(plane.workflow.owner(`${root}/.git/index`), input.requestId);
  assert.deepEqual(readFileSync(descriptor!.path), png(3, 2, 1));
});
