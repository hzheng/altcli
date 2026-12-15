import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/server/store.ts';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { MockAdapter, mockPanes, mockSessions } from '../src/server/adapters/mock.ts';
import { recordManagedPanes } from './lib/managed-launch.ts';
import { loadConfig } from '../src/server/config.ts';
import { currentBranch, resolveWorktree, sameWorktree, worktreeFingerprint } from '../src/server/worktree.ts';
import { discoverWorkspaces } from '../src/server/workspaces.ts';
import type { ListedPane } from '../src/server/adapters/terminal.ts';
import { parseHook, parseStart, parseRunAction, parseWorkspaceReset } from '../src/core/workflow-validation.ts';
import { parseRenameSession } from '../src/core/validation.ts';
import { parseGroupSelection } from '../src/core/implementation-validation.ts';
import type { ClearContextInput } from '../src/contracts/api.ts';
import type { HookEvent, ManagedSession, StartInput } from '../src/contracts/workflow.ts';

let directory: string; let store: Store; let adapter: MockAdapter; let plane: ControlPlane;
let sent: { agent: string; text: string }[];
/** The discovered two-member group of the simulated main checkout, where Stage relay runs. */
let projectGroup: string;
const MAIN = { branch: 'main', head: 'a'.repeat(40) };
/** Simulated worktree digest; a test that models an agent editing files changes it between delivery and completion. */
let worktree: () => Promise<string>;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'altcli-workflow-'));
  store = new Store(directory); for (const session of mockSessions()) store.saveSession(session);
  adapter = new MockAdapter(); sent = []; worktree = async () => 'unchanged';
  adapter.send = async (session, text) => { sent.push({ agent: session.id, text }); };
  plane = new ControlPlane(new Controller(loadConfig({ ALTCLI_ADAPTER: 'mock', ALTCLI_ENABLE_LEGACY_RELAY: 'true', ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: directory }), store, adapter), () => worktree());
  projectGroup = (await plane.state()).groups.find((group) => group.cwd === '/demo/project')!.id;
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
/** A Stage relay start on the main checkout's current group: a saved pair replaces the discovered default group. */
const start = (more: Partial<StartInput> = {}): StartInput => ({ requestId: randomUUID(), agentId: 'codex', kind: 'relay', confirmReady: true,
  pairId: store.groups().find((group) => group.repository === '/demo/project')?.id ?? projectGroup, stage: MAIN, ...more });
function pair() { return plane.createPair({ name: 'Main', sessions: ['codex', 'claude'] }); }
function event(commandId: string, more: Partial<HookEvent> = {}): HookEvent {
  const turn = plane.workflow.execution(commandId)!; const run = plane.workflow.run(turn.runId)!;
  const session = run.participants.find((s) => s.id === turn.agentId)!;
  return { event: 'turn_complete', commandId, source: session.agentType, paneId: session.identity.paneId,
    socketPath: session.identity.socketPath, identity: session.identity, sessionId: `session-${session.id}`, sourceTurnId: `turn-${commandId}`,
    prompt: turn.wireText, settled: true, backgroundState: 'clear', outcome: 'accept_and_improve', ...more };
}
async function complete(commandId: string, more: Partial<HookEvent> = {}) {
  const value = event(commandId, more);
  if (value.source === 'claude') await plane.recordEvent({ ...value, event: 'turn_started', outcome: undefined });
  return plane.recordEvent(value);
}
function stopped(runId: string) { plane.action(parseRunAction({ runId, action: 'takeover', confirmReady: true })); }

test('Stage relay replaces the peer draft and deduplicates the initial confirmed request', async () => {
  const options: boolean[] = [];
  adapter.send = async (session, text, consent) => { sent.push({ agent: session.id, text }); options.push(consent?.replaceDraft === true); };
  const input = start({ replaceDraft: true, autoContinue: true });
  assert.deepEqual(parseStart(input), input);
  assert.throws(() => parseStart({ ...input, replaceDraft: 'yes' }), /replaceDraft must be a boolean/);
  await plane.submit(input); await plane.submit(input);
  await assert.rejects(plane.submit({ ...input, replaceDraft: false }), /different work or policy/);
  assert.deepEqual(options, [true]);
  await complete(input.requestId);
  assert.deepEqual(options, [true, true]);
});

for (const missing of [['codex'], ['claude'], ['codex', 'claude']]) test(`Stage relay binds discovered participants at explicit Start: ${missing.join(', ')}`, async () => {
  for (const id of missing) store.removeSession(id);
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  const view = await plane.state(), group = view.groups.find(g => g.repository === '/demo/project')!;
  const target = view.sessions.find(s => s.identity.paneId === '%1')!, peer = view.sessions.find(s => s.identity.paneId === '%0')!;
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before);
  assert.equal(store.sessions().length, 2 - missing.length);
  const input = start({ agentId: target.id, pairId: group.id, autoContinue: true, registrations: { [target.id]: target.registrationId!, [peer.id]: peer.registrationId! } });
  assert.deepEqual(parseStart(input), input);
  // Start binds only the exact instances the human confirmed: an omitted or stale confirmation binds and sends nothing.
  for (const registrations of [undefined, { ...input.registrations, [peer.id]: randomUUID() }, { [target.id]: target.registrationId! }]) {
    await assert.rejects(plane.submit({ ...input, requestId: randomUUID(), registrations }), /instance changed or was not confirmed/);
  }
  assert.equal(store.sessions().length, 2 - missing.length); assert.equal(sent.length, 0); assert.deepEqual(plane.workflow.runs(), []);
  const record = await plane.submit(input);
  assert.equal(record.status, 'delivered');
  const run = plane.workflow.run(input.requestId)!;
  for (const member of [target, peer]) {
    assert.equal((store.sessions().find(s => s.id === member.id) as ManagedSession).registrationId, member.registrationId);
    assert.equal(run.participants.find(s => s.id === member.id)!.registrationId, member.registrationId);
  }
  await plane.submit(input); assert.equal(sent.length, 1);
  await complete(input.requestId);
  assert.deepEqual(sent.map(s => s.agent), [target.id, peer.id]);
});

for (const change of ['identity', 'input mode', 'directory', 'branch'] as const) test(`Stage relay refuses a discovered pair before binding when its ${change} changes`, async () => {
  store.removeSession('codex');
  const view = await plane.state(), group = view.groups.find(g => g.repository === '/demo/project')!;
  const registrations = Object.fromEntries(group.members.map(id => [id, view.sessions.find(s => s.id === id)!.registrationId!]));
  const input = start({ agentId: 'claude', pairId: group.id, registrations, ...(change === 'branch' ? { stage: { ...MAIN, head: 'b'.repeat(40) } } : {}) });
  const inspect = adapter.inspect.bind(adapter);
  adapter.inspect = async id => {
    const pane = await inspect(id);
    return id !== '%0' ? pane : { ...pane, ...(change === 'identity' ? { identity: { ...pane.identity, panePid: '999' } }
      : change === 'input mode' ? { inMode: true } : change === 'directory' ? { cwd: '/demo/other' } : {}) };
  };
  await assert.rejects(plane.submit(input), /identity changed|copy mode|same canonical current directory|branch or commit changed/);
  assert.equal(store.sessions().length, 1); assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});

async function clearInput(agentId = 'codex'): Promise<ClearContextInput> {
  const state = await plane.state(), session = state.sessions.find(s => s.id === agentId)!;
  return { requestId: randomUUID(), agentId, registrationId: session.registrationId, expectedActivityUpdatedAt: state.activities?.find(a => a.agentId === agentId)?.updatedAt ?? null, confirmReady: true };
}
async function interruptInput(expectedCommandId: string | null = null) {
  const { requestId, agentId, registrationId, expectedActivityUpdatedAt } = await clearInput();
  return { requestId, agentId, registrationId, expectedActivityUpdatedAt, expectedCommandId, clientInstanceId: randomUUID(), confirmInterrupt: true };
}
test('Ctrl+C pauses before one key to the exact terminal and retains the owner through late completion', async () => {
  const command = start({ autoContinue: true });
  await plane.submit(command);
  const input = await interruptInput(command.requestId);
  const pressed: string[] = [];
  adapter.press = async (s, key) => {
    assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
    assert.ok(plane.authority.pending()[0]!.inputMayHaveOccurred);
    pressed.push(`${s.id}:${key}`);
  };
  await assert.rejects(plane.interrupt({ ...input, expectedCommandId: null }), /activity changed/);
  await assert.rejects(plane.interrupt({ ...input, registrationId: randomUUID() }), /terminal changed/);
  await assert.rejects(plane.interrupt({ ...input, key: 'Enter' }), /Unexpected terminal field/);
  await assert.rejects(plane.interrupt({ ...input, confirmInterrupt: false }), /Explicitly request/);
  assert.equal(plane.authority.pending().length, 0);
  assert.deepEqual(await plane.interrupt(input), { status: 'delivered' });
  assert.deepEqual(await plane.interrupt(input), { status: 'delivered' });
  assert.deepEqual(pressed, ['codex:C-c']);
  const [period] = plane.authority.pending();
  assert.equal(period!.live, false); assert.equal(period!.bytes, 1); assert.equal(period!.writers[0]!.frames!.confirmed, 1);
  await complete(command.requestId);
  const held = plane.workflow.run(command.requestId)!;
  assert.equal(held.status, 'paused'); assert.equal(plane.workflow.owner(held.lockKey), held.id); assert.equal(sent.length, 1);
});
test('Ctrl+C outside a run retains an uncertain write without replay or a workflow turn', async () => {
  const input = await interruptInput();
  let presses = 0;
  adapter.press = async () => { presses++; throw Error('lost receipt'); };
  plane.config.inputEnabled = false;
  await assert.rejects(plane.interrupt(input), /disabled/);
  plane.config.inputEnabled = true;
  assert.deepEqual(await plane.interrupt(input), { status: 'uncertain' });
  assert.deepEqual(await plane.interrupt(input), { status: 'uncertain' });
  assert.equal(presses, 1); assert.equal(plane.workflow.runs().length, 0);
  assert.equal(plane.authority.pending()[0]!.writers[0]!.frames!.uncertain, 1);
  await assert.rejects(plane.submit(start()), /Manual terminal input/);
});
/** Codex's pane enters copy mode once the Ctrl+C frame is admitted, so only the interrupt's final check sees it. */
function copyModeAfterAdmission() {
  const inspect = adapter.inspect.bind(adapter), frame = plane.authority.frame.bind(plane.authority);
  let admitted = false;
  adapter.inspect = async id => { const pane = await inspect(id); return admitted && id === '%0' ? { ...pane, inMode: true } : pane; };
  plane.authority.frame = (id, connectionId, generation, seq, outcome) => { if (outcome === 'admitted') admitted = true; return frame(id, connectionId, generation, seq, outcome); };
  return () => { adapter.inspect = inspect; plane.authority.frame = frame; };
}
async function keyboardSettled() {
  for (let i = 0; i < 80 && plane.authority.pending().length; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(plane.authority.pending(), []);
}
test('Ctrl+C refused at its final check leaves no lasting hold, so the Stage run still hands off', async () => {
  const command = start({ autoContinue: true });
  await plane.submit(command);
  const input = await interruptInput(command.requestId);
  let presses = 0; adapter.press = async () => { presses++; };
  const restore = copyModeAfterAdmission();
  await assert.rejects(plane.interrupt(input), /copy mode/);
  restore();
  assert.equal(presses, 0);
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'running'); assert.equal(run.interaction?.active ?? false, false); assert.equal(run.interaction?.fault ?? false, false);
  await keyboardSettled();
  await complete(command.requestId);
  assert.equal(sent.length, 2); assert.equal(sent[1]!.agent, 'claude');
});
test('Ctrl+C refused at its final check keeps an earlier Stage update hold and its paused handoff', async () => {
  const command = start({ autoContinue: true });
  await plane.submit(command);
  const id = command.requestId;
  await plane.recordEvent(event(id, { event: 'turn_started', outcome: undefined }));
  const update = { requestId: randomUUID(), runId: id, commandId: id, agentId: 'codex', registrationId: (await clearInput()).registrationId,
    sessionId: 'session-codex', sourceTurnId: `turn-${id}`, expectedRevision: 0, purpose: 'detail', text: 'Check the empty case.', confirmPresent: true } as const;
  assert.equal((await plane.submitInteraction(update)).status, 'delivered');
  const before = plane.workflow.run(id)!.interaction;
  const restore = copyModeAfterAdmission();
  await assert.rejects(plane.interrupt(await interruptInput(id)), /copy mode/);
  restore();
  assert.deepEqual(plane.workflow.run(id)!.interaction, before);
  await keyboardSettled();
  assert.deepEqual(plane.workflow.run(id)!.interaction, before);
  await complete(id);
  assert.equal(plane.workflow.run(id)!.status, 'paused');
  assert.deepEqual(sent.slice(1), [{ agent: 'codex', text: update.text }]);
});
test('a live Stage update requires the acknowledged assignment and prevents a peer handoff', async () => {
  const command = start({ autoContinue: true });
  await plane.submit(command);
  const id = command.requestId;
  const input = { requestId: randomUUID(), runId: id, commandId: id, agentId: 'codex', registrationId: (await clearInput()).registrationId,
    sessionId: 'session-codex', sourceTurnId: `turn-${id}`, expectedRevision: 0, purpose: 'detail', text: 'Check the empty case.', confirmPresent: true } as const;
  await assert.rejects(plane.submitInteraction(input), /assignment or input revision/);
  await plane.recordEvent(event(id, { event: 'turn_started', outcome: undefined }));
  await assert.rejects(plane.submitInteraction({ ...input, purpose: 'answer' }), /assignment or input revision/);
  assert.equal((await plane.submitInteraction(input)).status, 'delivered');
  await complete(id);
  assert.equal(plane.workflow.run(id)!.status, 'paused');
  assert.deepEqual(sent.slice(1), [{ agent: 'codex', text: input.text }]);
});
test('clear context sends only the native command on main and a task checkout, without a workflow or peer handoff', async () => {
  const solo = (await plane.state()).sessions.find(s => s.repository === '/demo/other')!;
  for (const agentId of ['codex', 'claude', solo.id]) {
    const input = await clearInput(agentId), record = await plane.clearContext(input);
    assert.equal(record.status, 'delivered');
    assert.deepEqual(await plane.clearContext(input), record);
    assert.equal(plane.workflow.execution(input.requestId), undefined);
  }
  assert.deepEqual(sent, [{ agent: 'codex', text: '/clear' }, { agent: 'claude', text: '/clear' }, { agent: solo.id, text: '/clear' }]);
  assert.deepEqual(store.reservations(), []); assert.deepEqual((await plane.state()).runs, []);
});
test('clear context pins request identity, refuses changed instances and disabled input', async () => {
  const input = await clearInput();
  await assert.rejects(plane.clearContext({ ...input, registrationId: randomUUID() }), /instance changed/);
  plane.config.inputEnabled = false; await assert.rejects(plane.clearContext(input), /disabled/); plane.config.inputEnabled = true;
  await plane.clearContext(input);
  await assert.rejects(plane.clearContext({ ...await clearInput('claude'), requestId: input.requestId }), /another terminal decision/);
  assert.equal(sent.length, 1);
});
test('clear context preserves active-run, manual-input and uncertain-delivery ownership', async () => {
  const input = await clearInput(); const command = start(); await plane.submit(command);
  await assert.rejects(plane.clearContext(input), /run owns/); stopped(command.requestId);
  const session = (await plane.state()).sessions.find(s => s.id === 'codex')!;
  const manual = await plane.terminals.services.begin({ protocol: 2, target: { agentId: session.id, registrationId: session.registrationId }, clientInstanceId: randomUUID(), cols: 80, rows: 24 }, randomUUID(), randomUUID());
  await assert.rejects(plane.clearContext(input), /Manual terminal input/);
  assert.equal(plane.authority.get(manual.id).live, true);
  assert.equal(sent.length, 1);
});
test('clear context uncertainty survives restart and duplicate requests never resend', async () => {
  const input = await clearInput();
  adapter.send = async () => { sent.push({ agent: 'codex', text: '/clear' }); throw Error('lost after typing'); };
  const record = await plane.clearContext(input); assert.equal(record.status, 'uncertain');
  const session = (await plane.state()).sessions.find(s => s.id === input.agentId)!;
  assert.throws(() => plane.launches.guard(session.worktree!), { code: 'WORKTREE_BUSY', message: /unresolved delivery to Codex.*Control access → Take control/ });
  await assert.rejects(plane.clearContext(await clearInput('claude')), /pending delivery/);
  await assert.rejects(plane.submit(start()), /uncertain delivery/);
  await plane.terminals.shutdown();
  plane = new ControlPlane(new Controller(plane.config, store, adapter));
  assert.equal((await plane.clearContext(input)).status, 'uncertain');
  assert.equal(store.activeFor('/demo/project'), input.requestId);
  assert.equal(sent.length, 1);
});
test('overlapping clear requests cannot deliver twice or open another run during delivery', async () => {
  const input = await clearInput(); let release!: () => void, began!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), sending = new Promise<void>(resolve => { began = resolve; });
  adapter.send = async (s, text) => { sent.push({ agent: s.id, text }); began(); await gate; };
  const first = plane.clearContext(input);
  try {
    await sending;
    assert.equal((await plane.clearContext(input)).status, 'sending');
    const session = (await plane.state()).sessions.find(s => s.id === input.agentId)!;
    assert.throws(() => plane.launches.guard(session.worktree!), { code: 'WORKTREE_BUSY', message: /delivery to Codex is in progress\. Wait for it to finish/ });
    await assert.rejects(plane.clearContext(await clearInput('claude')), /pending delivery/);
    await assert.rejects(plane.submit(start()), /uncertain delivery/);
  } finally { release(); await first; }
  assert.equal(sent.length, 1);
});
test('native working activity and activity changes refuse context reset without marking anything ready', async () => {
  adapter.foregrounds.set('codex', '42'); await plane.register({ paneId: '%0', label: 'Codex' });
  const input = await clearInput(), session = (await plane.state()).sessions.find(s => s.id === 'codex')!;
  const native: HookEvent = { event: 'turn_started', source: 'codex', paneId: '%0', socketPath: session.identity.socketPath, identity: session.identity, cliPid: '42', sessionId: 'native-chat', sourceTurnId: 'native-turn', startedAt: new Date().toISOString() };
  await plane.recordEvent(native);
  await assert.rejects(plane.clearContext(input), /agent is working/);
  await plane.recordEvent({ ...native, event: 'turn_complete', settled: true, backgroundState: 'clear' });
  await assert.rejects(plane.clearContext(input), /activity changed/);
  await plane.clearContext(await clearInput()); assert.equal(sent.length, 1);
});
test('clear context rechecks the CLI immediately before delivery', async () => {
  adapter.foregrounds.set('codex', '42'); await plane.register({ paneId: '%0', label: 'Codex' });
  const input = await clearInput(); let checks = 0;
  adapter.preflight = async () => { if (++checks === 2) adapter.foregrounds.set('codex', '43'); };
  const result = await plane.clearContext(input);
  assert.equal(result.status, 'rejected'); assert.deepEqual(sent, []); assert.deepEqual(store.reservations(), []);
});

test('manual input in another worktree leaves a Stage relay completion and automatic handoff running',async()=>{
  const command=start({pairId:pair().id,autoContinue:true});await plane.submit(command);
  const other=(await plane.state()).sessions.find(s=>s.worktree?.root==='/demo/other')!;
  const manual=await plane.terminals.services.begin({protocol:2,target:{agentId:other.id,registrationId:other.registrationId},clientInstanceId:randomUUID(),cols:80,rows:24},randomUUID(),randomUUID());
  assert.equal(manual.scope?.indexPath,other.worktree!.indexPath);assert.deepEqual(manual.runs,[]);
  await complete(command.requestId);
  const run=plane.workflow.run(command.requestId)!;
  assert.equal(run.status,'running');assert.notEqual(run.currentCommandId,command.requestId);
  assert.deepEqual(sent.map(s=>s.agent),['codex','claude']);assert.equal(plane.authority.get(manual.id).live,true);
});

test('workspace groups and unbound agents are automatic, stable and read-only', async () => {
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  const first = await plane.state(); const second = await plane.state();
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before);
  assert.deepEqual(first.groups, second.groups); assert.equal(first.groups.length, 2);
  assert.deepEqual(first.groups.find((group) => group.cwd === '/demo/project')!.members, ['codex', 'claude']);
  const solo = first.sessions.find((session) => session.identity.paneId === '%3')!;
  assert.ok(solo.registrationId); assert.deepEqual(second.sessions.find((session) => session.id === solo.id), solo);
  assert.deepEqual(first.groups.find((group) => group.cwd === '/demo/other')!.members, [solo.id]);
  assert.equal(store.sessions().length, 2);
  assert.deepEqual(store.groups(), []); assert.deepEqual(sent, []);
  await plane.register({ paneId: '%3', label: 'Solo' });
  assert.deepEqual((await plane.state()).groups.find((group) => group.cwd === '/demo/other')!.members, ['solo']);
  assert.deepEqual(store.groups(), []);
});
for (const flag of ['inMode', 'synchronized'] as const) test(`${flag} retains observed agents and group membership without authorizing input`, async () => {
  const inspect = adapter.inspect.bind(adapter), list = adapter.listPanes.bind(adapter);
  let blocked = false;
  adapter.inspect = async id => ({ ...await inspect(id), [flag]: blocked });
  adapter.listPanes = async () => Promise.all((await list()).map(async pane => ({ ...pane, ...await adapter.inspect(pane.identity.paneId) })));
  const initial = await plane.state();
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  blocked = true;
  const current = await plane.state();
  assert.deepEqual(current.groups, initial.groups);
  assert.deepEqual(current.sessions, initial.sessions, 'unregistered discovery identities also survive copy mode');
  for (const workspace of (await plane.workspaces()).workspaces) for (const agent of workspace.agents) {
    assert.equal(agent.eligible, false);
    if (['codex', 'claude'].includes(agent.kind)) assert.ok(agent.session);
    else assert.equal(agent.session, undefined);
  }
  const solo = current.sessions.find(session => session.identity.paneId === '%3')!;
  assert.equal((await plane.terminalTarget({ agentId: solo.id, registrationId: solo.registrationId })).identity.paneId, '%3');
  const group = current.groups.find(group => group.cwd === '/demo/project')!;
  await assert.rejects(plane.selectGroup(group.id, { members: ['codex', 'claude'], expectedRevision: group.revision,
    registrations: Object.fromEntries(current.sessions.map(session => [session.id, session.registrationId])) }), /copy mode|synchronized/);
  assert.deepEqual(sent, []);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before);
  blocked = false;
  assert.deepEqual((await plane.state()).groups, initial.groups);
});
test('rename changes only the label, rejects stale edits and preserves historical run attribution', async () => {
  const original = store.sessions()[0] as ManagedSession;
  const input = parseRenameSession({ label: 'Primary Codex', expectedLabel: original.label, expectedRegistrationId: original.registrationId });
  const command = start(); await plane.submit(command);
  await assert.rejects(plane.rename(original.id, input), /run owns/);
  await complete(command.requestId, { outcome: 'accept_without_improvement' });
  const renamed = await plane.rename(original.id, input);
  assert.deepEqual(renamed, { ...original, label: 'Primary Codex' });
  assert.equal(plane.workflow.run(command.requestId)!.participants[0]!.label, original.label);
  await assert.rejects(plane.rename(original.id, input), /registration changed/);
  await assert.rejects(plane.rename(original.id, { ...input, expectedLabel: renamed.label, expectedRegistrationId: randomUUID() }), /registration changed/);
  await assert.rejects(plane.rename(original.id, { ...input, expectedLabel: renamed.label, label: 'Claude Code' }), /already uses/);
  assert.throws(() => parseRenameSession({ ...input, id: 'changed' }), /Unknown field/);
  assert.throws(() => parseRenameSession({ ...input, label: '\n' }), /label/);
});
test('reused pane numbers after a tmux restart keep old registrations out of workspace names and the registration picker', async () => {
  const [codex, claude] = store.sessions();
  store.saveSession({ ...codex!, label: 'ac-CC-core', identity: { ...codex!.identity, serverStarted: '90' } });
  store.saveSession({ ...claude!, label: 'quantlab-cc', identity: { ...claude!.identity, serverPid: '19' } });
  const panes = (await adapter.listPanes()).slice(0, 2);
  const names = ['ql-CX-core', 'ql-CC-core'];
  adapter.listPanes = async () => panes.map((p, i) => ({ ...p, location: names[i] + ':1.1' }));

  const { agents } = (await plane.workspaces()).workspaces[0]!;
  assert.deepEqual(agents.map(a => [a.label, a.session?.label, a.eligible]), names.map(name => [name, name, true]));
  assert.deepEqual((await plane.state()).panes.map(p => p.registeredAs), [null, null]);
  const current = agents[0]!.session!;
  await plane.rename(current.id, { label: 'Current Codex', expectedLabel: current.label, expectedRegistrationId: current.registrationId });
  assert.deepEqual((await plane.state()).panes.map(p => p.registeredAs), [current.id, null]);
  assert.equal(store.sessions().find(s => s.id === codex!.id)?.label, 'ac-CC-core');
  // Pane identities belong to one tmux server, so a registration from an earlier server never holds a name. A live agent's name still does.
  const taken = await plane.rename(current.id, { label: 'ac-CC-core', expectedLabel: 'Current Codex', expectedRegistrationId: current.registrationId });
  assert.equal(taken.label, 'ac-CC-core');
  const other = agents[1]!.session!;
  await assert.rejects(plane.rename(other.id, { label: 'ac-CC-core', expectedLabel: other.label, expectedRegistrationId: other.registrationId }), /already uses/);
});
test('inline naming binds an unregistered discovery identity without sending; stale process generations fail closed', async () => {
  const initial = (await plane.state()).sessions.find((session) => session.identity.paneId === '%3')!;
  adapter.foregrounds.set(initial.id, '500');
  const current = (await plane.state()).sessions.find((session) => session.id === initial.id)!;
  assert.notEqual(current.registrationId, initial.registrationId);
  await assert.rejects(plane.rename(initial.id, { label: 'Stale', expectedLabel: initial.label, expectedRegistrationId: initial.registrationId }), /registration changed/);
  assert.equal(store.sessions().length, 2);
  const renamed = await plane.rename(current.id, { label: 'Side worker', expectedLabel: current.label, expectedRegistrationId: current.registrationId });
  assert.deepEqual(renamed, { ...current, label: 'Side worker' });
  assert.equal((await plane.workspaces()).workspaces.find((workspace) => workspace.cwd === '/demo/other')!.agents.find((agent) => agent.eligible)!.label, 'Side worker');
  assert.deepEqual(sent, []); assert.deepEqual(plane.workflow.runs(), []);
});
test('Stage relay binds two checked recipients from a larger group and rejects stale or changed selections', async () => {
  const inspect = adapter.inspect.bind(adapter); const list = adapter.listPanes.bind(adapter);
  adapter.inspect = async id => ({ ...await inspect(id), ...(id === '%3' ? { cwd: '/demo/project' } : {}) });
  adapter.listPanes = async () => Promise.all((await list()).map(async pane => ({ ...pane, ...await adapter.inspect(pane.identity.paneId) })));
  await plane.register({ paneId: '%3', label: 'Third' });
  const group = (await plane.state()).groups.find(g => g.members.includes('third'))!;
  const registrations = Object.fromEntries((await plane.state()).sessions.filter(s => ['codex','third'].includes(s.id)).map(s => [s.id, s.registrationId!]));
  const command = start({ pairId: group.id, groupRevision: group.revision, registrations });
  await assert.rejects(plane.submit({ ...command, groupRevision: group.revision + 1 }), /group/);
  await plane.submit(command); await plane.submit(command);
  const claude = (await plane.state()).sessions.find(s => s.id === 'claude')!;
  await assert.rejects(plane.submit({ ...command, registrations: { codex: registrations.codex!, claude: claude.registrationId! } }), /already bound/);
  assert.deepEqual(plane.workflow.run(command.requestId)!.participants.map(p => p.id).sort(), ['codex','third']);
  assert.equal(sent.length, 1);
});
test('three eligible agents are all selected by default; concurrent edits cannot create two groups', async () => {
  const inspect = adapter.inspect.bind(adapter); const list = adapter.listPanes.bind(adapter);
  adapter.inspect = async (id) => ({ ...await inspect(id), ...(id === '%3' ? { cwd: '/demo/project' } : {}) });
  adapter.listPanes = async () => Promise.all((await list()).map(async (pane) => ({ ...pane, ...await adapter.inspect(pane.identity.paneId) })));
  await plane.register({ paneId: '%3', label: 'Third' });
  const group = (await plane.state()).groups.find((candidate) => candidate.cwd === '/demo/project')!;
  assert.deepEqual(group.members, ['codex', 'claude', 'third']);
  const selection = parseGroupSelection({ members: ['codex', 'third'], expectedRevision: group.revision,
    registrations: Object.fromEntries((store.sessions() as ManagedSession[]).filter((session) => ['codex', 'third'].includes(session.id)).map((session) => [session.id, session.registrationId])) });
  const results = await Promise.allSettled([plane.selectGroup(group.id, selection), plane.selectGroup(group.id, selection)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(store.groups().length, 1); assert.deepEqual(store.groups()[0]!.members, selection.members);
  await assert.rejects(plane.selectGroup(group.id, selection), /group changed|client changed/);
  await assert.rejects(plane.createGroup({ name: 'Another', members: ['codex', 'claude'] }), /already has a group/);
  const three = { members: ['codex', 'claude', 'third'], expectedRevision: store.groups()[0]!.revision, registrations: Object.fromEntries((store.sessions() as ManagedSession[]).map((session) => [session.id, session.registrationId])) };
  assert.deepEqual(parseGroupSelection(three), three);
  const larger = await plane.selectGroup(group.id, three);
  assert.deepEqual((await plane.state()).groups.find((candidate) => candidate.id === group.id)!.members, three.members);
  await assert.rejects(plane.submit(start({ pairId: group.id })), /exactly two selected agents/);
  await plane.selectGroup(group.id, { ...selection, expectedRevision: larger.revision });
  assert.deepEqual(sent, []);
  const command = start({ pairId: group.id }); await plane.submit(command);
  await assert.rejects(plane.selectGroup(group.id, { ...selection, expectedRevision: store.groups()[0]!.revision }), /run owns/);
  assert.throws(() => plane.remove('third'), /run owns/);
  assert.deepEqual(plane.workflow.run(command.requestId)!.participants.map((member) => member.id), ['codex', 'third']);
});
test('checkbox selection can reduce two eligible agents to solo or no members', async () => {
  const group = (await plane.state()).groups.find((candidate) => candidate.cwd === '/demo/project')!;
  const codex = store.sessions()[0] as ManagedSession;
  const solo = await plane.selectGroup(group.id, { members: ['codex'], expectedRevision: group.revision, registrations: { codex: codex.registrationId } });
  assert.deepEqual((await plane.state()).groups.find((candidate) => candidate.id === group.id)!.members, ['codex']);
  await plane.selectGroup(group.id, parseGroupSelection({ members: [], expectedRevision: solo.revision, registrations: {} }));
  assert.deepEqual((await plane.state()).groups.find((candidate) => candidate.id === group.id)!.members, []);
});
test('idle removal updates group references without deleting history or stopping a pane', async () => {
  const group = pair(); const command = start({ pairId: group.id }); await plane.submit(command); await complete(command.requestId, { outcome: 'accept_without_improvement' });
  const run = plane.workflow.run(command.requestId);
  plane.remove('claude');
  assert.deepEqual(store.groups()[0]!.members, ['codex']); assert.deepEqual(store.pairs(), []);
  assert.deepEqual(plane.workflow.run(command.requestId), run); assert.ok(store.get(command.requestId));
  assert.ok((await adapter.listPanes()).some((pane) => pane.identity.paneId === '%1'));
});
test('older overlapping associations remain stored but only one workspace group is offered', async () => {
  const first = pair(); plane.createPair({ name: 'Older alternate', sessions: ['codex', 'claude'] });
  const before = store.groups(); const state = await plane.state();
  assert.equal(state.groups.filter((group) => group.cwd === '/demo/project').length, 1);
  assert.equal(state.groups.find((group) => group.cwd === '/demo/project')!.id, first.id);
  assert.deepEqual(store.groups(), before); assert.equal(store.pairs().length, 2);
});
test('staging fallback cannot resurrect an older pair when its displayed group is now solo', async () => {
  const original = pair(); const inspect = adapter.inspect.bind(adapter); const list = adapter.listPanes.bind(adapter);
  adapter.inspect = async (id) => ({ ...await inspect(id), cwd: id === '%1' ? '/demo/other' : '/demo/project' });
  adapter.listPanes = async () => Promise.all((await list()).map(async (pane) => ({ ...pane, ...await adapter.inspect(pane.identity.paneId) })));
  await plane.register({ paneId: '%3', label: 'Third' });
  const displayed = (await plane.state()).groups.find((group) => group.cwd === '/demo/project')!;
  assert.equal(displayed.id, original.id); assert.deepEqual(displayed.members, ['codex']);
  const command = start({ pairId: displayed.id }); await assert.rejects(plane.submit(command), /exactly two selected agents/);
  assert.deepEqual(sent, []);
  assert.deepEqual(store.pairs()[0]!.sessions, ['codex', 'claude']);
});

test('a clean transport delivery does not release execution ownership', async () => {
  const command = start(); assert.equal((await plane.submit(command)).status, 'delivered');
  assert.equal(store.activeFor('/demo/project'), null);
  assert.equal(plane.workflow.owner('/demo/project/.git/index'), command.requestId);
  await assert.rejects(plane.submit(start({ agentId: 'claude' })), /execution owner/);
  assert.equal(sent.length, 1);
});
test('same request is idempotent; changed handoff policy conflicts', async () => {
  const command = start({ pairId: pair().id }); await plane.submit(command); await plane.submit(command);
  assert.equal(sent.length, 1);
  await assert.rejects(plane.submit({ ...command, autoContinue: true }), /different work or policy/);
  await assert.rejects(plane.submit({ ...command, handoff: true }), /different work or policy/);
});
test('two observers and a repeated completion schedule one server-owned continuation', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  const done = event(command.requestId);
  await Promise.all([plane.recordEvent(done), plane.recordEvent(done)]);
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude']);
  assert.equal(plane.workflow.run(command.requestId)!.automaticTurns, 1);
  await plane.recordEvent(done); assert.equal(sent.length, 2);
});
test('an actionable objection automatically returns to the author for correction and then to the reviewer', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  await complete(command.requestId);
  const review = plane.workflow.run(command.requestId)!.currentCommandId;
  await complete(review, { outcome: 'strong_objection', reason: 'The delete path can remove records outside the selected project.' });
  const run = plane.workflow.run(command.requestId)!;
  const correction = plane.workflow.execution(run.currentCommandId)!;
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude', 'codex']);
  assert.equal(run.status, 'running'); assert.equal(run.automaticTurns, 2);
  assert.equal(correction.input.kind, 'instruction'); assert.equal(correction.input.handoff, true);
  assert.equal(correction.input.text, 'Address objection: The delete path can remove records outside the selected project.\n\nMake the required changes, leave them unstaged, and then return the work for relay review.');
  assert.match(correction.wireText, /\[altcli-command:[0-9a-f-]+\]$/);
  worktree = async () => 'corrected';
  await complete(correction.commandId, { outcome: undefined });
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude', 'codex', 'claude']);
  assert.equal(plane.workflow.execution(plane.workflow.run(command.requestId)!.currentCommandId)!.input.kind, 'relay');
});
test('an objection reason with a line separator still schedules a deliverable correction', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  await complete(command.requestId);
  const review = plane.workflow.run(command.requestId)!.currentCommandId;
  const receipt = await complete(review, { outcome: 'strong_objection', reason: 'The delete path is unscoped.\u2028Scope it to the project.' });
  assert.equal(receipt.accepted, true); assert.equal(plane.workflow.execution(review)!.status, 'finished');
  const run = plane.workflow.run(command.requestId)!; assert.equal(run.status, 'running');
  assert.match(plane.workflow.execution(run.currentCommandId)!.input.text!, /^Address objection: The delete path is unscoped\. Scope it to the project\.\n/);
});
test('an objection without automatic continuation or an actionable reason remains paused', async () => {
  for (const [autoContinue, reason] of [[false, 'The change drops required data.'], [true, undefined]] as const) {
    const command = start({ pairId: store.pairs()[0]?.id ?? pair().id, autoContinue }); await plane.submit(command);
    await complete(command.requestId, { outcome: 'strong_objection', reason });
    const run = plane.workflow.run(command.requestId)!;
    assert.equal(run.status, 'paused'); assert.match(run.reason, /Reviewer objected/); stopped(run.id);
  }
  assert.equal(sent.length, 2);
});
test('explicit pair wins when two pairs share a participant', async () => {
  pair(); const third = { ...(store.sessions()[1] as ManagedSession), id: 'claude-c', label: 'Claude C', registrationId: randomUUID(), identity: { ...store.sessions()[1]!.identity, paneId: '%9' } };
  store.saveSession(third); const second = plane.createPair({ name: 'Second', sessions: ['codex', 'claude-c'] });
  const command = start({ pairId: second.id, autoContinue: true }); await plane.submit(command);
  await complete(command.requestId); assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude-c']);
  assert.equal(plane.workflow.run(command.requestId)!.pairId, second.id);
});
test('late completion of an identical old relay cannot close a newer command', async () => {
  const old = start(); await plane.submit(old); await complete(old.requestId, { outcome: 'accept_without_improvement' });
  const newer = start(); await plane.submit(newer);
  const late = await plane.recordEvent(event(old.requestId, { sourceTurnId: 'late-distinct-delivery' }));
  assert.equal(late.accepted, false); assert.equal(plane.workflow.execution(newer.requestId)!.status, 'delivered');
  assert.equal(plane.workflow.owner('/demo/project/.git/index'), newer.requestId);
});
test('legacy follow-ups and missing identity never advance the current turn', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  assert.equal((await plane.recordEvent({ source: 'claude', event: 'outcome', paneId: '%0', outcome: 'accept_and_improve' })).accepted, false);
  assert.equal((await plane.recordEvent({ ...event(command.requestId), identity: undefined })).accepted, false);
  assert.equal(sent.length, 1); assert.equal(plane.workflow.execution(command.requestId)!.status, 'delivered');
});
test('Claude must acknowledge the specific prompt before completion can advance', async () => {
  const command = start({ agentId: 'claude', pairId: pair().id, autoContinue: true }); await plane.submit(command);
  const receipt = await plane.recordEvent(event(command.requestId));
  assert.equal(receipt.accepted, false); assert.match(plane.workflow.run(command.requestId)!.reason, /UserPromptSubmit/); assert.equal(sent.length, 1);
});
test('changed source turn or CLI session pauses instead of borrowing another completion', async () => {
  const pairId = pair().id;
  for (const mismatch of [{ sourceTurnId: 'unrelated-turn' }, { sessionId: 'unrelated-session' }]) {
    const command = start({ agentId: 'claude', pairId, autoContinue: true }); await plane.submit(command);
    await plane.recordEvent(event(command.requestId, { event: 'turn_started' }));
    await plane.recordEvent(event(command.requestId, mismatch));
    const run = plane.workflow.run(command.requestId)!;
    assert.equal(run.status, 'paused'); assert.match(run.reason, /did not match the acknowledged source turn/); stopped(command.requestId);
  }
  assert.equal(sent.length, 2);
});
test('a new CLI chat between commands (Codex /new, Claude /clear) completes the next command without re-registration', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  await complete(command.requestId); const review = plane.workflow.run(command.requestId)!.currentCommandId; await complete(review);
  const second = plane.workflow.run(command.requestId)!.currentCommandId;
  assert.equal((await complete(second, { sessionId: 'session-codex-after-new' })).accepted, true);
  assert.equal(plane.workflow.execution(second)!.sessionId, 'session-codex-after-new');
  const secondReview = plane.workflow.run(command.requestId)!.currentCommandId;
  assert.equal((await complete(secondReview, { sessionId: 'session-claude-after-clear' })).accepted, true);
  assert.equal(plane.workflow.execution(secondReview)!.sessionId, 'session-claude-after-clear');
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'running'); assert.equal(run.automaticTurns, 4);
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude', 'codex', 'claude', 'codex']);
});
test('unknown or active background work retains ownership', async () => {
  // Unknown from a Claude payload has no server-side substitute; see the Codex process-evidence tests for the one case that does.
  for (const [backgroundState, agentId] of [['unknown', 'claude'], ['active', 'codex']] as const) {
    const command = start({ agentId, pairId: store.pairs()[0]?.id ?? pair().id, autoContinue: true }); await plane.submit(command);
    await complete(command.requestId, { backgroundState });
    assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
    assert.equal(plane.workflow.owner('/demo/project/.git/index'), command.requestId); stopped(command.requestId);
  }
  assert.equal(sent.length, 2);
});
test('a Codex completion without payload evidence continues only when nothing started during the turn survives', async () => {
  const helpers = [{ pid: '101', command: '/opt/codex/codex-code-mode-host' }, { pid: '102', command: '/app/node_repl' }];
  adapter.trees.set('codex', helpers);
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  assert.deepEqual(plane.workflow.execution(command.requestId)!.baselineProcesses, helpers);
  // Long-lived helpers that predate the turn are not background work; a helper that exited is not either; the notify hook posting this is not.
  adapter.trees.set('codex', [helpers[0]!, { pid: '303', command: 'node' }]);
  await complete(command.requestId, { backgroundState: 'unknown', reporterPid: '303' });
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude']);
  assert.equal(plane.workflow.run(command.requestId)!.status, 'running');
});
test('a process started during a Codex turn that is still alive is active background work; the reporting hook and Codex helpers are not', async () => {
  adapter.trees.set('codex', []);
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  adapter.trees.set('codex', [{ pid: '101', command: '/opt/homebrew/Caskroom/codex/0.154.0/bin/codex-code-mode-host' },
    { pid: '102', command: '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl' }, { pid: '303', command: 'node' }, { pid: '202', command: '/usr/bin/tail' }]);
  await complete(command.requestId, { backgroundState: 'unknown', reporterPid: '303' });
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'paused'); assert.match(run.reason, /remains active \(tail pid 202\)/);
  assert.equal(plane.workflow.owner('/demo/project/.git/index'), command.requestId); assert.equal(sent.length, 1);
});
test('process evidence never substitutes for a missing Claude payload, a missing baseline, or an unreadable tree', async () => {
  const command = start({ agentId: 'claude', pairId: pair().id, autoContinue: true }); await plane.submit(command);
  assert.deepEqual(plane.workflow.execution(command.requestId)!.baselineProcesses, []); // An empty host process tree cannot clear Claude's registry.
  await complete(command.requestId, { backgroundState: 'unknown' });
  assert.equal(plane.workflow.run(command.requestId)!.status, 'paused'); stopped(command.requestId);
  adapter.processes = async () => { throw new Error('ps unavailable'); };
  const codex = start({ pairId: store.pairs()[0]!.id, autoContinue: true }); await plane.submit(codex);
  assert.equal(plane.workflow.execution(codex.requestId)!.baselineProcesses, null);
  await complete(codex.requestId, { backgroundState: 'unknown' });
  assert.match(plane.workflow.run(codex.requestId)!.reason, /unknown; inspect the workers/); assert.equal(sent.length, 2);
});
test('a Codex completion buffered during dispatch is judged with evidence gathered after delivery', async () => {
  adapter.trees.set('codex', []);
  const command = start({ pairId: pair().id, autoContinue: true });
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  adapter.send = async (session, text) => { sent.push({ agent: session.id, text }); if (session.id === 'codex') await gate; };
  const submitting = plane.submit(command);
  while (plane.workflow.execution(command.requestId)?.status !== 'dispatching') await new Promise((r) => setTimeout(r, 5));
  const tree = plane.workflow.run(command.requestId)!.participants[0]!.worktree!;
  assert.throws(() => plane.launches.guard(tree), { code: 'WORKTREE_BUSY', message: /running Stage relay run .*Wait for the current delivery to finish/ });
  const receipt = await plane.recordEvent(event(command.requestId, { backgroundState: 'unknown', reporterPid: '303' }));
  assert.equal(receipt.accepted, false); assert.match(receipt.reason, /Buffered/);
  adapter.trees.set('codex', [{ pid: '303', command: 'node' }]);
  release(); await submitting;
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude']);
});
test('a duplicate Codex event from a new hook process stays idempotent', async () => {
  adapter.trees.set('codex', []);
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  const done = event(command.requestId, { backgroundState: 'unknown', reporterPid: '301' });
  await plane.recordEvent(done); await plane.recordEvent({ ...done, reporterPid: '302' });
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'running'); assert.equal(run.automaticTurns, 1); assert.equal(sent.length, 2);
});
test('the automatic turn limit is chosen at start, frozen into the run, and enforced by the server', async () => {
  const command = start({ pairId: pair().id, autoContinue: true, turnLimit: 1 }); await plane.submit(command);
  assert.equal(plane.workflow.run(command.requestId)!.turnLimit, 1);
  await assert.rejects(plane.submit({ ...command, turnLimit: 2 }), /different work or policy/);
  await complete(command.requestId);
  const run = plane.workflow.run(command.requestId)!; assert.equal(run.automaticTurns, 1); assert.equal(run.status, 'running');
  await complete(run.currentCommandId);
  assert.equal(plane.workflow.run(command.requestId)!.reason, 'Automatic turn budget reached.'); assert.equal(sent.length, 2);
  stopped(command.requestId);
  assert.equal(plane.workflow.run((await plane.submit(start())).id)!.turnLimit, 20);
});
test('Stage carries the complete request across objection correction and review, charging only actual turns', async () => {
  const text = 'Fix the import.\nAlso reject duplicate names.';
  const command = start({ kind: 'instruction', text, handoff: true, autoContinue: true });
  await plane.submit(command);
  worktree = async () => 'partial';
  await complete(command.requestId, { outcome: undefined });
  const review = plane.workflow.run(command.requestId)!.currentCommandId;
  assert.ok(sent[1]!.text.startsWith('relay: ')); assert.ok(sent[1]!.text.includes(text));
  await complete(review, { outcome: 'strong_objection', reason: 'Duplicate names still pass.' });
  const correction = plane.workflow.run(command.requestId)!.currentCommandId;
  assert.match(sent[2]!.text, /^Address objection:/);
  worktree = async () => 'fixed';
  await complete(correction, { outcome: undefined });
  assert.ok(sent[3]!.text.includes(text)); assert.equal(plane.workflow.run(command.requestId)!.automaticTurns, 3);
});
test('a direct Stage review passes the original context to the peer correcting the first objection', async () => {
  const text = 'Fix the import.\nAlso reject duplicate names.';
  const command = start({ text, autoContinue: true });
  await plane.submit(command);
  const objection = event(command.requestId, { outcome: 'strong_objection', reason: 'Duplicate names still pass.' });
  await plane.recordEvent(objection); await plane.recordEvent(objection);
  const run = plane.workflow.run(command.requestId)!;
  const correction = plane.workflow.execution(run.currentCommandId)!;
  assert.deepEqual(sent.map(s => s.agent), ['codex', 'claude']);
  assert.equal(correction.input.kind, 'instruction'); assert.equal(correction.input.handoff, true);
  assert.match(sent[1]!.text, /^Address objection: Duplicate names still pass\./);
  assert.match(sent[1]!.text, /leave them unstaged/);
  assert.ok(sent[1]!.text.endsWith(`Original request (context only):\n${text} [altcli-command:${correction.commandId}]`));
  assert.equal(run.automaticTurns, 1);
});
test('a direct Stage correction that cannot fit the original context stays owned without a partial send', async () => {
  const command = start({ text: 'é'.repeat(900), autoContinue: true });
  await plane.submit(command);
  await complete(command.requestId, { outcome: 'strong_objection', reason: 'The import still silently accepts duplicate names.' });
  const run = plane.workflow.run(command.requestId)!;
  assert.match(run.reason, /2,000/);
  assert.equal(run.status, 'paused'); assert.equal(plane.workflow.owner(run.lockKey), run.id);
  assert.equal(run.automaticTurns, 0); assert.equal(sent.length, 1);
});
test('Stage refuses an oversized reviewer prompt even when the worker prompt fits', async () => {
  const command = start({ kind: 'instruction', text: 'é'.repeat(950), handoff: true });
  await assert.rejects(plane.submit(command), /2,000/);
  assert.equal(sent.length, 0); assert.equal(plane.workflow.run(command.requestId), undefined);
});
test('a multi-line instruction correlates with the flattened echo the hooks produce', async () => {
  const command = start({ kind: 'instruction', text: 'check these:\n- one\n- two', handoff: true, pairId: pair().id }); await plane.submit(command);
  const wire = plane.workflow.execution(command.requestId)!.wireText;
  assert.equal(wire, `check these:\n- one\n- two [altcli-command:${command.requestId}]`);
  assert.equal(sent[0]!.text, wire);
  // hooks/protocol.mjs `plain` turns every control character into a space; a CLI that stored CR instead of LF flattens the same way.
  worktree = async () => 'edited';
  await complete(command.requestId, { prompt: wire.replace(/\n/g, '\r').replace(/[\u0000-\u001f]/g, ' ') });
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude']);
  await assert.rejects(plane.submit(start({ kind: 'instruction', text: 'a\tb' })), /control characters/);
});
test('a CLI that exited or restarted in its pane is reported and refused delivery until re-registered', async () => {
  const codex = store.sessions().find((s) => s.id === 'codex') as ManagedSession;
  store.saveSession({ ...codex, cliPid: '500' } as ManagedSession); adapter.foregrounds.set('codex', '500');
  assert.deepEqual((await plane.state()).instances.filter((instance) => ['codex', 'claude'].includes(instance.agentId)), [{ agentId: 'codex', status: 'current' }, { agentId: 'claude', status: 'unknown' }]);
  const first = start(); assert.equal((await plane.submit(first)).status, 'delivered'); stopped(first.requestId);
  adapter.foregrounds.set('codex', '501'); // the shell spawned a new CLI, or is itself in the foreground again
  assert.equal((await plane.state()).instances[0]!.status, 'replaced');
  const second = start(); const record = await plane.submit(second);
  assert.equal(record.status, 'rejected'); assert.match(record.error!, /exited or restarted/);
  assert.equal(plane.workflow.run(second.requestId)!.status, 'paused'); assert.equal(sent.length, 1);
});
test('a real-mode registration without a pinned CLI pid must be renewed', async () => {
  const repo = join(directory, 'repo'); execFileSync('git', ['init', '-q', repo]);
  const worktree = (await resolveWorktree(repo))!;
  const panes = mockPanes().slice(0, 2).map(p => ({ ...p, cwd: worktree.root }));
  adapter.listPanes = async () => panes;
  for (const session of store.sessions() as ManagedSession[]) store.saveSession({ ...session, repository: worktree.root, worktree } as ManagedSession);
  recordManagedPanes(store, worktree, panes);
  plane.transport.config.mode = 'tmux';
  await assert.rejects(plane.submit(start({ pairId: pair().id })), /current CLI process can be pinned/);
  assert.equal(sent.length, 0);
});
test('an auxiliary Codex turn that quotes the command is ignored; the exact completion still advances', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  const wire = plane.workflow.execution(command.requestId)!.wireText;
  const title = await plane.recordEvent(event(command.requestId, { sourceTurnId: 'title-turn', outcome: undefined, prompt: `Generate a concise task title. Do not answer the request.\n\nUser prompt: ${wire}` }));
  assert.equal(title.accepted, false); assert.match(title.reason, /not its completion/);
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'running'); assert.match(run.reason, /still waiting for the exact completion/); assert.equal(sent.length, 1);
  assert.equal(plane.workflow.execution(command.requestId)!.sessionId, null);
  await complete(command.requestId);
  assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude']);
  const other = start({ requestId: randomUUID(), agentId: 'claude' });
  await assert.rejects(plane.submit(other), /execution owner/);
});
test('a prompt that does not contain the delivered command still pauses the run', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  await plane.recordEvent(event(command.requestId, { prompt: `something else [altcli-command:${command.requestId}]` }));
  assert.equal(plane.workflow.run(command.requestId)!.status, 'paused'); assert.equal(sent.length, 1);
});
for (const agentId of ['codex', 'claude']) test(`${agentId} native start with leftover input pauses and retains ownership`, async () => {
  const command = start({ agentId, pairId: pair().id, autoContinue: true }); await plane.submit(command);
  const prompt = `jjjj${plane.workflow.execution(command.requestId)!.wireText}`;
  const receipt = await plane.recordEvent(event(command.requestId, { event: 'turn_started', prompt, outcome: undefined }));
  assert.equal(receipt.accepted, false);
  assert.match(receipt.reason, /CLI prompt differs.*leftover or queued input/);
  assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
  assert.equal(plane.workflow.execution(command.requestId)!.sessionId, null);
  const completion = event(command.requestId, { prompt });
  assert.equal((await plane.recordEvent(completion)).accepted, false);
  assert.equal((await plane.recordEvent(completion)).accepted, false);
  assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
  assert.equal(plane.workflow.run(command.requestId)!.reason, receipt.reason);
  assert.equal(plane.workflow.execution(command.requestId)!.status, 'delivered');
  assert.equal(sent.length, 1);
  await assert.rejects(plane.submit(start({ requestId: randomUUID(), agentId })), /execution owner/);
});
test('history commands carry the run and pair they belonged to, including server continuations', async () => {
  const paired = start({ pairId: pair().id, autoContinue: true }); await plane.submit(paired); await complete(paired.requestId);
  const run = plane.workflow.run(paired.requestId)!; stopped(run.id);
  // Stage relay always runs as the pair: a pairless start is refused rather than recorded without one.
  await assert.rejects(plane.submit(start({ pairId: undefined })), /two-member workspace group/);
  const later = start(); await plane.submit(later);
  const commands = (await plane.state()).commands;
  assert.deepEqual(commands.filter((c) => c.runId === run.id).map((c) => [c.agentId, c.pairId]), [['claude', 'main'], ['codex', 'main']]);
  assert.deepEqual(commands.find((c) => c.id === later.requestId)!.pairId, 'main');
  assert.equal(commands.find((c) => c.id === later.requestId)!.runId, later.requestId);
});
test('contradictory duplicate payload pauses, rather than scheduling twice', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  const done = event(command.requestId); await plane.recordEvent(done);
  await plane.recordEvent({ ...done, outcome: 'strong_objection' });
  assert.equal(plane.workflow.run(command.requestId)!.status, 'paused'); assert.equal(sent.length, 2);
});
test('completion during dispatch is buffered and consumed only after delivery', async () => {
  const command = start({ pairId: pair().id, autoContinue: true });
  adapter.send = async (session, text) => {
    sent.push({ agent: session.id, text });
    if (session.id === 'codex') assert.equal((await plane.recordEvent(event(command.requestId))).reason, 'Buffered until delivery is established.');
  };
  await plane.submit(command); assert.deepEqual(sent.map((s) => s.agent), ['codex', 'claude']);
});
test('an uncertain delivery cannot be completed or automatically retried', async () => {
  adapter.send = async () => { throw new Error('after typing'); };
  const command = start(); const record = await plane.submit(command); assert.equal(record.status, 'uncertain');
  await complete(command.requestId); assert.equal(plane.workflow.execution(command.requestId)!.status, 'uncertain');
  assert.equal((await plane.submit(command)).status, 'uncertain'); stopped(command.requestId);
  assert.equal(store.activeFor('/demo/project'), null);
});
test('pausing is durable and human takeover is explicit', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  plane.action({ runId: command.requestId, action: 'pause' }); await complete(command.requestId);
  assert.equal(sent.length, 1); assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
  assert.throws(() => parseRunAction({ runId: command.requestId, action: 'takeover' }), /Inspect every participant/);
  stopped(command.requestId); assert.equal(plane.workflow.owner('/demo/project/.git/index'), null);
});
test('a takeover confirmed for an earlier command is refused without changing ownership', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  await complete(command.requestId);
  const review = plane.workflow.run(command.requestId)!.currentCommandId; assert.notEqual(review, command.requestId);
  plane.action({ runId: command.requestId, action: 'pause' });
  const stale = parseRunAction({ runId: command.requestId, action: 'takeover', confirmReady: true, expectedCommandId: command.requestId });
  assert.equal(stale.expectedCommandId, command.requestId);
  assert.throws(() => plane.action(stale), /moved to another command/);
  assert.equal(plane.workflow.run(command.requestId)!.status, 'paused'); assert.equal(plane.workflow.run(command.requestId)!.currentCommandId, review);
  assert.ok(plane.workflow.owner('/demo/project/.git/index'));
  plane.action(parseRunAction({ runId: command.requestId, action: 'takeover', confirmReady: true, expectedCommandId: review }));
  assert.equal(plane.workflow.run(command.requestId)!.status, 'stopped'); assert.equal(plane.workflow.owner('/demo/project/.git/index'), null);
});
test('restart pauses durable runs and never replays a delivery', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  store.close(); store = new Store(directory);
  plane = new ControlPlane(new Controller(loadConfig({ ALTCLI_ADAPTER: 'mock', ALTCLI_ENABLE_LEGACY_RELAY: 'true', ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: directory }), store, adapter));
  await complete(command.requestId); assert.equal(sent.length, 1); assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
  assert.match(plane.workflow.run(command.requestId)!.reason, /paused/);
});
test('recovery observes Stage beyond recent history while another checkout stays paused', async () => {
  for (const [i, s] of store.sessions().entries()) {
    const cliPid = String(100 + i);
    adapter.foregrounds.set(s.id, cliPid);
    store.saveSession({ ...s, cliPid } as ManagedSession);
  }
  const long = start({ autoContinue: true }); await plane.submit(long);
  await plane.register({ paneId: '%3', label: 'Other Codex' });
  // Use plain Sends on the other worktree to advance history independently of the active Stage relay.
  for (let i = 0; i < 35; i++) {
    const group = (await plane.state()).groups.find((candidate) => candidate.cwd === '/demo/other')!; const requestId = randomUUID();
    await plane.submitStandalone({ requestId, groupId: group.id, groupRevision: group.revision, agentId: 'other-codex', policy: 'solo', text: `task ${i}`, confirmReady: true,
      registrations: { 'other-codex': (store.sessions().find((session) => session.id === 'other-codex') as ManagedSession).registrationId } });
    await complete(requestId, { outcome: undefined });
  }
  const state = await plane.state(); assert.equal(state.commands.some((c) => c.id === long.requestId), false);
  assert.ok(state.executions.some((e) => e.commandId === long.requestId));
  assert.ok(state.runs.some((r) => r.id === long.requestId && r.status === 'running'));
  const other = state.groups.find(g => g.cwd === '/demo/other')!, paused = randomUUID();
  await plane.submitStandalone({ requestId: paused, groupId: other.id, groupRevision: other.revision, agentId: 'other-codex',
    registrations: { 'other-codex': (store.sessions().find(s => s.id === 'other-codex') as ManagedSession).registrationId },
    policy: 'solo', text: 'Do not replay', confirmReady: true });
  plane.action({ runId: paused, action: 'pause' });
  const config = plane.config, deliveries = sent.length;
  store.close(); store = new Store(directory);
  plane = new ControlPlane(new Controller(config, store, adapter), () => worktree()); await plane.recovered;
  assert.equal(sent.length, deliveries);
  const worker = plane.workflow.run(long.requestId)!;
  assert.equal(worker.status, 'running', worker.reason);
  await complete(long.requestId, { cliPid: worker.participants.find(s => s.id === 'codex')!.cliPid!, startedAt: '2026-12-13T12:00:00.000Z' });
  const next = plane.workflow.run(long.requestId)!;
  assert.equal(sent.length, deliveries + 1, next.recovery?.detail);
  assert.equal(sent.at(-1)?.agent, 'claude');
  await complete(next.currentCommandId, { outcome: 'accept_without_improvement' });
  assert.equal(plane.workflow.run(long.requestId)!.status, 'completed');
  assert.equal(plane.workflow.run(paused)!.pauseCause, 'user');
  assert.equal(plane.workflow.owner('/demo/other/.git/index'), paused);
});
test('budget and immutable participants do not depend on any browser', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  for (let i = 0; i < 21; i++) await complete(plane.workflow.run(command.requestId)!.currentCommandId);
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.automaticTurns, 20); assert.equal(run.status, 'paused'); assert.equal(sent.length, 21);
  assert.match(run.reason, /budget/);
});
test('a plain Send never relays; Send and relay requests one review with preference off', async () => {
  const p = pair(); const plain = start({ kind: 'instruction', text: 'do work', pairId: p.id, autoContinue: true });
  await plane.submit(plain); await complete(plain.requestId, { outcome: undefined }); assert.equal(sent.length, 1);
  const handoff = start({ kind: 'instruction', text: 'do work', pairId: p.id, handoff: true, autoContinue: false });
  await plane.submit(handoff); worktree = async () => 'edited';
  await complete(handoff.requestId, { outcome: undefined }); assert.equal(sent.length, 3);
  const review = plane.workflow.run(handoff.requestId)!.currentCommandId; await complete(review); assert.equal(sent.length, 3);
  assert.equal(plane.workflow.run(handoff.requestId)!.status, 'paused');
});
test('Send and relay does not review a worker that changed nothing, such as one that asked a question instead', async () => {
  const command = start({ kind: 'instruction', text: 'do work', pairId: pair().id, handoff: true, autoContinue: true }); await plane.submit(command);
  assert.equal(plane.workflow.execution(command.requestId)!.baselineWorktree, 'unchanged');
  await complete(command.requestId, { outcome: undefined });
  assert.equal(sent.length, 1);
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'completed'); assert.match(run.reason, /without changing the worktree/);
  // The turn finished cleanly, so the human can answer the worker at once with a plain Send.
  assert.equal(plane.workflow.owner('/demo/project/.git/index'), null);
  assert.equal((await plane.submit(start({ kind: 'instruction', text: 'the answer' }))).status, 'delivered');
  assert.equal(sent.length, 2);
});
test('an unreadable worktree before delivery or at completion pauses a Send and relay instead of reviewing', async () => {
  const p = pair();
  const before = start({ kind: 'instruction', text: 'do work', pairId: p.id, handoff: true }); worktree = async () => { throw new Error('git unavailable'); };
  await plane.submit(before); assert.equal(plane.workflow.execution(before.requestId)!.baselineWorktree, null);
  worktree = async () => 'edited'; await complete(before.requestId, { outcome: undefined });
  assert.equal(plane.workflow.run(before.requestId)!.status, 'paused'); assert.match(plane.workflow.run(before.requestId)!.reason, /could not be read/);
  assert.equal(plane.workflow.owner('/demo/project/.git/index'), before.requestId); stopped(before.requestId);
  const after = start({ kind: 'instruction', text: 'do work', pairId: p.id, handoff: true }); await plane.submit(after);
  worktree = async () => { throw new Error('git unavailable'); }; await complete(after.requestId, { outcome: undefined });
  assert.equal(plane.workflow.run(after.requestId)!.status, 'paused'); assert.equal(sent.length, 2);
  // Plain Send and Relay never read the worktree; only a handoff instruction is judged by it.
  stopped(after.requestId); const relay = start({ pairId: p.id, autoContinue: true }); await plane.submit(relay);
  assert.equal(plane.workflow.execution(relay.requestId)!.baselineWorktree, null);
  await complete(relay.requestId); assert.equal(sent.length, 4);
});
test('the worktree digest changes on edits, staging, untracked files and commits, but not on a touch or an ignored file', async () => {
  const repo = join(directory, 'repo'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args]);
  writeFileSync(join(repo, '.gitignore'), 'ignored\n'); writeFileSync(join(repo, 'example'), 'one\n'); git('add', '.'); git('commit', '-qm', 'fixture');
  const digests = [await worktreeFingerprint(repo)];
  const next = async () => { const digest = await worktreeFingerprint(repo); assert.ok(!digests.includes(digest)); digests.push(digest); return digest; };
  const same = async () => assert.equal(await worktreeFingerprint(repo), digests.at(-1));
  await same();
  const later = new Date(Date.now() + 5000); utimesSync(join(repo, 'example'), later, later); await same();
  writeFileSync(join(repo, 'ignored'), 'scratch'); await same();
  writeFileSync(join(repo, 'example'), 'two\n'); await next();
  git('add', 'example'); await next();
  writeFileSync(join(repo, 'new-file'), 'x'); await next();
  writeFileSync(join(repo, 'new-file'), 'y'); await next();
  git('commit', '-qm', 'second'); await next();
  rmSync(join(repo, 'new-file')); await next();
  await assert.rejects(worktreeFingerprint(directory), /worktree state/);
});
test('a desktop start pauses a run; registration mutations cannot change its participants', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  assert.throws(() => plane.remove('claude'), /run owns/i);
  assert.throws(() => plane.removePair('main'), /run owns/i);
  const input = event(command.requestId, { event: 'turn_started', commandId: undefined });
  await plane.recordEvent(input); assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
  assert.match(plane.workflow.run(command.requestId)!.reason, /without controller correlation/);
});

for (const origin of ['auto-continuation', 'human', 'missing']) test(`Stage relay checks a usage-limit resume with ${origin} provenance`, async () => {
  const member = store.sessions().find(s => s.id === 'claude') as ManagedSession;
  store.saveSession({ ...member, cliPid: '500' } as ManagedSession);
  adapter.foregrounds.set(member.id, '500');
  const command = start({ agentId: member.id, autoContinue: true });
  await plane.submit(command);
  const seen: HookEvent[] = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const input = parseHook(JSON.parse(Buffer.concat(chunks).toString())); seen.push(input);
    res.end(JSON.stringify(await plane.recordEvent(input)));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const bin = join(directory, 'bin'); mkdirSync(bin);
    const { paneId, panePid, serverPid, serverStarted, socketPath } = member.identity;
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho '${[paneId, panePid, serverPid, serverStarted, socketPath].join('\t')}'\n`, { mode: 0o700 });
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\necho 500\n', { mode: 0o700 });
    const envFile = join(directory, 'hook.env'); writeFileSync(envFile, `ALTCLI_TOKEN=${'a'.repeat(64)}\n`);
    const env = { ...process.env, HOME: directory, PATH: `${bin}:${process.env.PATH}`, TMUX_PANE: paneId, TMUX: `${socketPath},${serverPid},0`,
      ALTCLI_ENV: envFile, ALTCLI_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const transcript = join(directory, 'session.jsonl');
    const record = { type: 'user', promptId: 'resumed', sessionId: 'session', isSidechain: false, isMeta: true, origin: { kind: 'auto-continuation' } };
    writeFileSync(transcript, JSON.stringify(record) + '\n'); // A record from before the failure cannot prove this submit.
    function hook(payload: object, onAsync?: () => void) {
      return new Promise<void>((resolve, reject) => {
        const script = fileURLToPath(new URL('../../hooks/altcli-turn-complete.mjs', import.meta.url));
        const child = execFile(process.execPath, [script, 'claude'], { env, timeout: 6000 }, (err, stdout, stderr) => {
          if (err || stderr || stdout !== (onAsync ? '{"async":true}\n' : '')) reject(err ?? Error(stderr || 'Unexpected hook output'));
          else resolve();
        });
        if (onAsync) child.stdout!.once('data', onAsync);
        child.stdin!.end(JSON.stringify({ session_id: 'session', transcript_path: transcript, ...payload }));
      });
    }
    const stop = { hook_event_name: 'Stop', prompt_id: 'resumed', last_assistant_message: 'RELAY-OUTCOME: accept_and_improve', background_tasks: [], session_crons: [] };
    await hook({ hook_event_name: 'UserPromptSubmit', prompt_id: 'original', prompt: sent[0]!.text });
    await hook({ hook_event_name: 'StopFailure', error: 'rate_limit', prompt_id: 'original' });
    await hook({ ...stop, prompt_id: 'original' });
    assert.deepEqual(seen.map(e => e.event), ['turn_started']);
    const submit = { hook_event_name: 'UserPromptSubmit', prompt_id: 'resumed',
      prompt: 'Your claude.ai usage limit has reset. Continue the task you were working on when the limit was reached; do not repeat work that is already complete.' };
    let earlyStop: Promise<void> | undefined;
    await hook(submit, () => {
      earlyStop = hook(stop);
      // The synchronous hook has returned to Claude but its transcript writer has not yet flushed.
      if (origin !== 'missing') setTimeout(() => appendFileSync(transcript, JSON.stringify({ ...record, isMeta: origin !== 'human', origin: { kind: origin } }) + '\n'), 100);
    });
    await earlyStop;
    await hook({ ...stop, prompt_id: 'original' }); await hook(stop);
    if (origin !== 'auto-continuation') {
      assert.equal(plane.workflow.run(command.requestId)!.status, 'paused');
      assert.match(plane.workflow.run(command.requestId)!.reason, /automatic CLI resume/);
      assert.equal(seen[1]?.commandId, undefined); assert.equal(sent.length, 1);
    } else {
      assert.deepEqual(seen.map(e => [e.event, e.commandId, e.sourceTurnId]), [
        ['turn_started', command.requestId, 'original'], ['turn_complete', command.requestId, 'original']]);
      for (let i = 0; i < 40 && sent.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(sent.map(s => s.agent), ['claude', 'codex']);
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
test('protocol parsing refuses ambiguous inputs and retains exact identities', () => {
  assert.throws(() => parseStart({ ...start(), pairId: 'Not a slug' }), /slug/);
  assert.throws(() => parseStart({ ...start(), autoContinue: 'true' }), /boolean/);
  for (const turnLimit of ['20', 0, 201, 2.5]) assert.throws(() => parseStart({ ...start(), turnLimit }), /1 to 200/);
  assert.equal(parseStart({ ...start(), turnLimit: 7 }).turnLimit, 7);
  assert.throws(() => parseHook({ source: 'codex', event: 'turn_complete', paneId: '%0', sourceTurnId: 'bad\nturn' }), /identity/);
  assert.throws(() => parseHook({ source: 'codex', event: 'turn_complete', paneId: '%0', reporterPid: 12 }), /reporter/);
  assert.equal(parseHook({ source: 'codex', event: 'turn_complete', paneId: '%0', reporterPid: '12' }).reporterPid, '12');
});
test('text that only fits without the correlation marker is refused before any durable write', async () => {
  const command = start({ kind: 'instruction', text: 'x'.repeat(1950) });
  await assert.rejects(plane.submit(command), /correlation marker/);
  assert.equal(plane.workflow.execution(command.requestId), undefined); assert.equal(sent.length, 0);
});
test('canonical Git identity handles subdirectories, separate repositories, and worktrees', async () => {
  const repo = join(directory, 'repo'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'web')); const first = await resolveWorktree(repo);
  assert.ok(first); assert.ok(sameWorktree(first, await resolveWorktree(join(repo, 'web'))));
  assert.equal(await resolveWorktree(directory), null);
  const other = join(directory, 'other'); mkdirSync(other); execFileSync('git', ['init', '-q', other]);
  assert.equal(sameWorktree(first, await resolveWorktree(other)), false);
  writeFileSync(join(repo, 'example'), 'test'); execFileSync('git', ['-C', repo, 'add', 'example']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
  const linked = join(directory, 'linked'); execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', '-q', linked]);
  const second = await resolveWorktree(linked); assert.ok(second); assert.notEqual(first.indexPath, second.indexPath); assert.equal(sameWorktree(first, second), false);
});
test('a copied nonce cannot credit a prompt altered by leftover terminal text', async () => {
  const command = start({ pairId: pair().id, autoContinue: true }); await plane.submit(command);
  await complete(command.requestId, { prompt: `leftover${plane.workflow.execution(command.requestId)!.wireText}` });
  // Not credited: no continuation, nothing bound. The run keeps ownership and tells the human why it is still waiting.
  assert.equal(sent.length, 1); assert.equal(plane.workflow.execution(command.requestId)!.status, 'delivered');
  const run = plane.workflow.run(command.requestId)!;
  assert.equal(run.status, 'running'); assert.match(run.reason, /leftover input/);
  assert.equal(plane.workflow.owner('/demo/project/.git/index'), command.requestId);
});
test('mock discovery groups the simulated panes by directory and suggests exactly the two-agent group', async () => {
  const discovery = await plane.workspaces();
  assert.equal(discovery.error, null); assert.deepEqual(discovery.skipped, []);
  assert.deepEqual(discovery.workspaces.map((w) => [w.cwd, w.branch, w.group, w.agents.map((a) => [a.label, a.kind, a.eligible, a.registeredAs])]), [
    ['/demo/other', 'task/other', ['%3'], [['zsh %2', 'shell', false, null], ['demo', 'codex', true, null]]],
    ['/demo/project', 'main', ['%0', '%1'], [['Codex', 'codex', true, 'codex'], ['Claude Code', 'claude', true, 'claude']]]]);
  // Discovery is read-only: nothing registered, started or reserved.
  assert.equal(store.sessions().length, 2); assert.deepEqual(plane.workflow.runs(), []); assert.deepEqual(store.reservations(), []);
});
test('real discovery canonicalizes spellings, separates linked worktrees, reads the branch, and reports subdirectories and non-Git directories', async () => {
  const repo = join(directory, 'repo'); mkdirSync(repo); execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  assert.equal(await currentBranch(repo), 'main'); // unborn branch still has a name
  writeFileSync(join(repo, 'example'), 'test'); execFileSync('git', ['-C', repo, 'add', 'example']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'feature/x']);
  mkdirSync(join(repo, 'web')); symlinkSync(repo, join(directory, 'alias'));
  const linked = join(directory, 'linked'); execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', '-q', linked]);
  assert.equal(await currentBranch(linked), null);
  const plain = join(directory, 'plain'); mkdirSync(plain);
  let n = 0;
  const pane = (command: string, cwd: string): ListedPane => ({ identity: { paneId: `%${n}`, panePid: `${100 + n}`, serverPid: '20', serverStarted: '100', socketPath: '/tmp/tmux-test' },
    command, cwd, dead: false, inMode: false, synchronized: false, location: `w:0.${n++}` });
  const panes = [pane('codex', repo), pane('2.1.272', join(directory, 'alias')), pane('zsh', repo), pane('codex', join(repo, 'web')), pane('codex', linked), pane('codex', plain), pane('codex', join(directory, 'missing'))];
  const listing = new MockAdapter(); listing.listPanes = async () => panes;
  const discovery = await discoverWorkspaces(listing, 'tmux', []);
  const root = (await resolveWorktree(repo))!.root;
  assert.equal(discovery.error, null);
  assert.deepEqual(discovery.workspaces.map((w) => [w.cwd, w.branch, w.agents.map((a) => a.identity.paneId), w.group, w.sharesIndexWith]), [
    [root, 'feature/x', ['%0', '%1', '%2'], ['%0', '%1'], []],
    [(await resolveWorktree(linked))!.root, null, ['%4'], ['%4'], []]].sort((a, b) => (a[0] as string).localeCompare(b[0] as string)));
  // Only a worktree's root is a workspace: an agent started in a subdirectory is reported, not offered for a group.
  assert.deepEqual(discovery.skipped.map((s) => [s.cwd, s.panes, s.reason]), [[join(repo, 'web'), 1, `In a subdirectory of worktree ${root}; only a worktree's root directory is a workspace.`],
    [plain, 1, 'Not inside a Git worktree.'], [join(directory, 'missing'), 1, discovery.skipped[2]!.reason]]);
  assert.match(discovery.skipped[2]!.reason, /ENOENT/);
  listing.listPanes = async () => { throw new Error('no server running'); };
  const failed = await discoverWorkspaces(listing, 'tmux', []);
  assert.deepEqual([failed.workspaces, failed.skipped, failed.error], [[], [], 'no server running']);
});
test('resetting a workspace forgets its groups and registrations at once, keeps history and other checkouts, and refuses while a run owns it', async () => {
  await plane.register({ paneId: '%3', label: 'Other Codex' });
  const main = pair();
  const command = start({ pairId: main.id, agentId: 'codex', kind: 'instruction', text: 'work' }); await plane.submit(command);
  await complete(command.requestId, { outcome: 'accept_without_improvement' });
  // A run that still owns the worktree blocks the reset; nothing is forgotten by a refused attempt.
  const owned = start({ pairId: main.id, autoContinue: true }); await plane.submit(owned);
  assert.throws(() => plane.resetWorkspace({ repository: '/demo/project', confirmReady: true }), /A run owns this worktree/);
  assert.equal(store.pairs().length, 1); assert.equal(store.sessions().length, 3);
  stopped(owned.requestId);
  assert.deepEqual(plane.resetWorkspace({ repository: '/demo/project', confirmReady: true }), { sessions: ['codex', 'claude'], pairs: [main.id], groups: [main.id] });
  assert.deepEqual(store.pairs(), []); assert.deepEqual(store.sessions().map((s) => s.id), ['other-codex']);
  assert.ok(store.get(command.requestId)); assert.equal(plane.workflow.runsOf([command.requestId]).get(command.requestId)?.pairId, main.id);
  // A second reset of an empty workspace is a harmless no-op; an unknown path forgets nothing.
  assert.deepEqual(plane.resetWorkspace({ repository: '/demo/project', confirmReady: true }), { sessions: [], pairs: [], groups: [] });
  assert.deepEqual(plane.resetWorkspace({ repository: '/nowhere', confirmReady: true }), { sessions: [], pairs: [], groups: [] });
  assert.equal(store.sessions().length, 1);
});
test('an uncertain delivery holds a workspace against reset until it is acknowledged', async () => {
  adapter.send = async () => { throw new Error('transport interrupted'); };
  const command = start({ kind: 'instruction', text: 'mock:uncertain' }); await plane.submit(command);
  assert.throws(() => plane.resetWorkspace({ repository: '/demo/project', confirmReady: true }), /uncertain delivery|A run owns/);
  assert.equal(store.sessions().length, 2);
});
test('a Stage relay start names the displayed branch and its full commit, nothing else', () => {
  const base = { requestId: randomUUID(), agentId: 'codex', kind: 'relay', confirmReady: true, pairId: 'main' };
  assert.deepEqual(parseStart({ ...base, stage: MAIN }).stage, MAIN);
  assert.throws(() => parseStart({ ...base, stage: { ...MAIN, head: 'abc' } }), /full Git object ID/);
  assert.throws(() => parseStart({ ...base, stage: { ...MAIN, extra: true } }), /stage must name/);
  assert.throws(() => parseStart({ ...base, stage: { branch: '-main', head: MAIN.head } }), /stage must name/);
  assert.equal(parseStart(base).stage, undefined); // the server refuses a new start without it
});
test('workspace reset input requires an absolute path and explicit confirmation', () => {
  assert.deepEqual(parseWorkspaceReset({ repository: '/demo/project', confirmReady: true }), { repository: '/demo/project', confirmReady: true });
  assert.throws(() => parseWorkspaceReset({ repository: 'demo', confirmReady: true }), /absolute/);
  assert.throws(() => parseWorkspaceReset({ repository: '/demo/project' }), /Confirm/);
  assert.throws(() => parseWorkspaceReset({ repository: '/demo/project', confirmReady: true, force: true }), /Unknown field/);
});

test('unsaved agent names follow tmux session names without changing registration identity or writing configuration', async () => {
  let location = 'altcli-cc:1.1'; const list = adapter.listPanes.bind(adapter);
  adapter.listPanes = async () => (await list()).map((pane) => pane.identity.paneId === '%3' ? { ...pane, location } : pane);
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  const first = (await plane.state()).sessions.find((session) => session.identity.paneId === '%3')!;
  assert.equal(first.label, 'altcli-cc');
  location = 'renamed-session:2.3';
  const next = (await plane.state()).sessions.find((session) => session.id === first.id)!;
  assert.equal(next.label, 'renamed-session'); assert.equal(next.registrationId, first.registrationId);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before);
});
