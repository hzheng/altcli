import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchBatch, LaunchInstance } from '../src/contracts/launches.ts';
import type { TmuxPane } from '../src/server/finish.ts';
import { Store } from '../src/server/store.ts';
import { InputAuthority } from '../src/server/input-authority.ts';
import { ProjectCatalog } from '../src/server/projects.ts';
import { LaunchService } from '../src/server/launches.ts';
import { loadConfig } from '../src/server/config.ts';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { MockAdapter } from '../src/server/adapters/mock.ts';
import type { ManagedSession } from '../src/contracts/workflow.ts';

// Real SQLite, a fixture tmux host. Native launch tests separately exercise private tmux sockets.
let directory: string, store: Store, authority: InputAuthority, service: LaunchService, item: LaunchInstance;
let panes: TmuxPane[] | null, killed: string[], absent: boolean | null, guard: () => void;
let afterKill: () => void;
const config = () => loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: directory, ALTCLI_ENABLE_AGENT_LAUNCH: 'true' });
const host = { sessionPanes: async () => structuredClone(panes), absent: async () => absent,
  kill: async (item: LaunchInstance) => { killed.push(item.sessionId!); afterKill(); } };
const make = () => new LaunchService(config(), store, new ProjectCatalog(store, config()), authority, () => guard(), async () => new Set(), host);
const read = () => service.batches()[0]!.items[0]!;
const confirm = async () => { const p = await service.previewCleanup(item.id); return { requestId: p.requestId, digest: p.digest, confirmInspected: true }; };
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'altcli-cleanup-')); store = new Store(directory); authority = new InputAuthority(store);
  killed = []; absent = false; guard = () => {}; afterKill = () => { panes = null; absent = true; };
  const identity = { paneId: '%9', panePid: '211', serverPid: '12', serverStarted: '123', socketPath: '/tmp/fixture' };
  item = { id: randomUUID(), projectId: 'p', worktreeId: 'w', worktree: { root: '/task', gitDir: '/git/worktrees/task', indexPath: '/git/worktrees/task/index' }, commonDir: '/git', branch: 'task', head: 'a'.repeat(40),
    profile: { id: randomUUID(), revision: 1, label: 'CC', executable: 'claude', args: [], adapterHint: 'claude', enabled: true }, executable: '/bin/claude', sessionName: 'CC-task', environmentDigest: 'x',
    status: 'running', phase: 'observed', message: 'Last observed running.', identity, placeholder: null, sessionId: '$9', windowId: '@9', updatedAt: '2026-09-26T00:00:00Z' };
  panes = [{ ...identity, sessionId: '$9', windowId: '@9', sessionName: 'CC-task', marker: item.id, command: 'exited', cwd: '', dead: true, linked: false }];
  const batch: LaunchBatch = { requestId: randomUUID(), previewDigest: 'x', items: [item], createdAt: item.updatedAt };
  store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?)').run(batch.requestId, JSON.stringify(batch)); service = make();
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

test('confirmed dead-session cleanup retains history, releases its reservation and never repeats a kill', async () => {
  const input = await confirm();
  await assert.rejects(service.confirmCleanup(item.id, { ...input, confirmInspected: false }), /Confirm/);
  assert.deepEqual(killed, []);
  const result = await service.confirmCleanup(item.id, input);
  assert.equal(result.cleanup?.status, 'done'); assert.ok(result.closed); assert.deepEqual(killed, ['$9']);
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(), undefined);
  assert.deepEqual(await service.confirmCleanup(item.id, input), result); assert.deepEqual(killed, ['$9']);
  await assert.rejects(service.target(item.id), /closed/);
});
test('a missing, already reconciled launch can be cleaned without touching a reused session name', async () => {
  await service.reconcile(item.id, { requestId: randomUUID(), confirmInspected: true, note: 'killed' });
  panes = null; absent = true;
  const p = await service.previewCleanup(item.id); assert.equal(p.state, 'missing');
  const result = await service.confirmCleanup(item.id, { requestId: p.requestId, digest: p.digest, confirmInspected: true });
  assert.ok(result.closed); assert.equal(result.humanDecision?.note, 'killed'); assert.deepEqual(killed, []);
});
test('live cleanup requires explicit stop consent and closes the original session once', async () => {
  panes![0]!.dead = false;
  assert.equal((await service.previewCleanup(item.id)).state, 'live');
  const input = await confirm();
  await assert.rejects(service.confirmCleanup(item.id, input), /Confirm stopping/);
  assert.deepEqual(killed, []);
  const stop = { ...input, confirmStop: true };
  assert.ok((await service.confirmCleanup(item.id, stop)).closed);
  assert.equal(read().cleanup?.confirmStop, true);
  await service.confirmCleanup(item.id, stop); assert.deepEqual(killed, ['$9']);
});
for (const change of ['marker', 'server', 'shared', 'extra pane'] as const) test(`cleanup refuses ${change} evidence`, async () => {
  if (change === 'marker') panes![0]!.marker = randomUUID();
  if (change === 'server') panes![0]!.serverStarted = '456';
  if (change === 'shared') panes![0]!.linked = true;
  if (change === 'extra pane') panes!.push({ ...panes![0]!, paneId: '%10' });
  const p = await service.previewCleanup(item.id); assert.ok(p.blockers.length);
  await assert.rejects(service.confirmCleanup(item.id, { requestId: p.requestId, digest: p.digest, confirmInspected: true }));
  assert.deepEqual(killed, []); assert.equal(read().closed, undefined);
});
test('a pane revived after preview is not killed or archived', async () => {
  const input = await confirm(); panes![0]!.dead = false;
  await assert.rejects(service.confirmCleanup(item.id, input), /changed|running/i);
  assert.deepEqual(killed, []); assert.equal(read().closed, undefined);
});
test('unavailable absence evidence cannot clean a missing launch', async () => {
  panes = null; absent = null;
  assert.ok((await service.previewCleanup(item.id)).blockers.length); assert.equal(read().closed, undefined);
});
test('a lost kill result retains ownership across restart; inspection never retries', async () => {
  afterKill = () => { absent = null; throw Error('lost result'); };
  const input = await confirm(), result = await service.confirmCleanup(item.id, input);
  assert.equal(result.cleanup?.status, 'uncertain'); assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
  store.close(); store = new Store(directory); authority = new InputAuthority(store); service = make();
  await service.inspect(item.id); assert.deepEqual(killed, ['$9']);
  await assert.rejects(service.reconcile(item.id, { requestId: randomUUID(), confirmInspected: true, note: 'ignore' }), /cleanup/i);
  panes = null; absent = true;
  assert.ok((await service.inspect(item.id)).closed); assert.deepEqual(killed, ['$9']);
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(), undefined);
});
test('a run owner and a keyboard record involving this pane block cleanup', async () => {
  guard = () => { throw Error('A run owns this checkout.'); };
  assert.match((await service.previewCleanup(item.id)).blockers.join(' '), /run owns/); guard = () => {};
  store.db.prepare('INSERT INTO keyboard_sessions(id,value) VALUES(?,?)').run('keyboard', JSON.stringify({ id: 'keyboard', live: true, target: {launchId:item.id}, targets: [{launchId:item.id}], panes: [{ identity: item.identity }] }));
  assert.match((await service.previewCleanup(item.id)).blockers.join(' '), /keyboard|manual/i);
  assert.deepEqual(killed, []);
});
test('another keyboard can stay active: its inventory and reconciliation barrier are preserved', async () => {
  const manual = { id: 'other', live: true, reconciliationRequired: true, target: {launchId:randomUUID()}, targets: [{launchId:randomUUID()}], panes: [{identity:item.identity}] };
  store.db.prepare('INSERT INTO keyboard_sessions(id,value) VALUES(?,?)').run(manual.id, JSON.stringify(manual));
  assert.ok((await service.confirmCleanup(item.id, await confirm())).closed);
  assert.deepEqual(authority.pending(), [manual]);
});
test('concurrent confirmation claims the launch only once', async () => {
  const input = await confirm();
  await Promise.all([service.confirmCleanup(item.id,input),service.confirmCleanup(item.id,input)]);
  assert.deepEqual(killed, ['$9']); assert.ok(read().closed);
});
test('input being disabled after preview refuses cleanup without claiming it', async () => {
  const input = await confirm(); service.config.inputEnabled = false;
  await assert.rejects(service.confirmCleanup(item.id,input));
  assert.equal(read().cleanup, undefined); assert.deepEqual(killed, []);
});
test('a second launch reservation is preserved and blocks cleanup', async () => {
  store.db.prepare('INSERT INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(item.worktree.indexPath,'other');
  assert.match((await service.previewCleanup(item.id)).blockers.join(' '),/Another launch/);
  assert.equal((store.db.prepare('SELECT launch_id FROM launch_reservations').get() as {launch_id:string}).launch_id,'other');
});

// The console combines discovery with saved registrations. Use its real read model with
// simulated panes; the service above still verifies cleanup against the fixture tmux host.
function consoleFixture() {
  const plane = new ControlPlane(new Controller({ ...config(), mode: 'mock' }, store, new MockAdapter()));
  const session: ManagedSession = { id: 'cleaned-agent', label: 'Saved CC name', agentType: 'claude', repository: item.worktree.root,
    cwd: item.worktree.root, worktree: { root: item.worktree.root, gitDir: `${item.worktree.root}/.git`, indexPath: `${item.worktree.root}/.git/index` },
    identity: item.identity!, expectedCommand: 'claude', relayPrompt: 'relay',
    registrationId: randomUUID(), registeredAt: item.updatedAt, cliPid: null };
  const survivor = { ...session, id: 'survivor', label: 'Keep this name', registrationId: randomUUID(), identity: { ...session.identity, paneId: '%10' } };
  store.saveSession(session); store.saveSession(survivor);
  const batch = service.batches()[0]!;
  batch.items.push({ ...item, id: randomUUID(), identity: survivor.identity, sessionId: '$10', windowId: '@10', sessionName: 'CC-task-2' });
  store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch), batch.requestId);
  store.saveGroup({ id: 'saved-group', name: 'Keep this group', repository: item.worktree.root, cwd: item.worktree.root,
    members: [session.id, survivor.id], revision: 1, createdAt: item.updatedAt, legacyPairId: null });
  return { plane, session, survivor };
}
test('the checkout roster includes only current AltCLI launches after pane numbers and agent names are reused', async () => {
  const { plane, session, survivor } = consoleFixture();
  const batch = service.batches()[0]!;
  for (const current of [session, survivor]) {
    const identity = { ...current.identity, serverStarted: 'old' };
    store.saveSession({ ...current, id: 'old-' + current.id, identity });
    batch.items.push({ ...item, id: randomUUID(), sessionName: current.label, identity });
  }
  store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch), batch.requestId);
  store.saveSession({ ...session, id: 'gone', label: 'quantlab-cc', identity: { ...session.identity, paneId: '%72' } });
  const external = { ...session, id: 'external', label: 'External CLI', identity: { ...session.identity, paneId: '%73' } };
  store.saveSession(external);
  const list = plane.adapter.listPanes.bind(plane.adapter);
  plane.adapter.listPanes = async () => {
    const live = (await list()).filter(p => p.identity.serverStarted !== 'old');
    return [...live, { ...live.find(p => p.identity.paneId === session.identity.paneId)!, identity: external.identity, location: 'external:1.1' }];
  };
  const state = await plane.state();
  const checkout = state.sessions.filter(s => s.repository === session.repository);
  assert.deepEqual(checkout.filter(s => state.liveLaunchSessionIds.includes(s.id)).map(s => s.id).sort(), [session.id, survivor.id].sort());
  assert.ok(checkout.some(s => s.id === 'gone'), 'historical registrations remain available for command attribution');
});
test('unavailable terminal snapshots offer recovery only for the exact launch and report its pending replacement exit', async () => {
  const { newAgent, saveAgent } = await import('../src/server/agent-records.ts');
  const { plane, session, survivor } = consoleFixture();
  const capture = plane.adapter.capture.bind(plane.adapter);
  plane.adapter.capture = async s => {
    if (s.id === survivor.id) return capture(s);
    throw Error('Unexpected tmux metadata. Refusing to infer target identity.');
  };
  store.saveSession({ ...session, id: 'unrelated', identity: { ...session.identity, serverStarted: 'other' } });
  const snapshots = async () => (await plane.state()).snapshots;
  const first = await snapshots();
  const target = { projectId: item.projectId, worktreeId: item.worktreeId, launchId: item.id };
  assert.deepEqual(first.find(s => s.agentId === session.id)?.launch, target);
  assert.equal(first.find(s => s.agentId === 'unrelated')!.launch, undefined);
  const live = first.find(s => s.agentId === survivor.id)!;
  assert.equal(live.status, 'available'); assert.equal(live.launch, undefined);

  const record = newAgent(item, item.updatedAt)!;
  const pending = { ...item, id: randomUUID(), identity: { ...item.identity!, paneId: '%51' }, recreates: { launchId: item.id, digest: 'original' } };
  record.pendingLaunchId = pending.id; record.code = 'replacement-exited';
  record.detail = 'The resumed Claude process exited with status 1 before AltCLI confirmed its conversation.';
  saveAgent(store.db, record);
  const batch = service.batches()[0]!; batch.items.push(pending);
  store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch), batch.requestId);
  const replaced = (await snapshots()).find(s => s.agentId === session.id)!;
  assert.equal(replaced.status, 'unavailable'); assert.equal(replaced.text, ''); assert.equal(replaced.error, record.detail);
  assert.deepEqual(replaced.launch, { ...target, launchId: pending.id });
});
test('verified cleanup removes a saved console agent without resetting surviving names, selection or history', async () => {
  const { plane, session, survivor } = consoleFixture();
  assert.ok((await plane.state()).sessions.some(s => s.id === session.id));
  const saved = { sessions: store.sessions(), groups: store.groups() };
  await service.confirmCleanup(item.id, await confirm());
  for (const reader of [plane, new ControlPlane(new Controller({ ...config(), mode: 'mock' }, store, new MockAdapter()))]) {
    const state = await reader.state();
    assert.deepEqual(state.sessions.filter(s => s.repository === item.worktree.root), [survivor]);
    assert.equal(state.groups.find(g => g.id === 'saved-group')?.name, 'Keep this group');
    assert.deepEqual(state.groups.find(g => g.id === 'saved-group')?.members, [survivor.id]);
  }
  assert.deepEqual({ sessions: store.sessions(), groups: store.groups() }, saved);
  assert.ok(read().closed); assert.deepEqual(killed, ['$9']);
});
test('a cleaned-up agent keeps its registration as history but no longer holds its name', async () => {
  const { plane, session, survivor } = consoleFixture();
  const rename = () => plane.rename(survivor.id, { label: session.label, expectedLabel: survivor.label, expectedRegistrationId: survivor.registrationId });
  await assert.rejects(rename(), /already uses this name/);
  await service.confirmCleanup(item.id, await confirm());
  assert.equal((await rename()).label, session.label);
  assert.equal(store.sessions().find(s => s.id === session.id)?.label, session.label);
});
test('uncertain cleanup keeps the saved console agent until inspection verifies absence, including a respawned pane', async () => {
  const { plane, session } = consoleFixture();
  store.saveSession({ ...session, identity: { ...session.identity, panePid: '999' } });
  afterKill = () => { panes = null; absent = null; };
  await service.confirmCleanup(item.id, await confirm());
  assert.ok((await plane.state()).sessions.some(s => s.id === session.id));
  absent = true; await service.inspect(item.id);
  assert.equal((await plane.state()).sessions.some(s => s.id === session.id), false);
});
for (const field of ['serverPid', 'serverStarted', 'socketPath'] as const) test(`cleanup does not hide a reused pane with a different ${field}`, async () => {
  const { plane, session } = consoleFixture();
  await service.confirmCleanup(item.id, await confirm());
  const replacement = { ...session, identity: { ...session.identity, [field]: `${session.identity[field]}-new` } };
  const adapter = plane.adapter as MockAdapter;
  const list = adapter.listPanes.bind(adapter);
  adapter.listPanes = async () => [...await list(), { identity: replacement.identity, command: 'claude', cwd: item.worktree.root,
    location: `${item.sessionName}:0.0`, dead: false, inMode: false, synchronized: false }];
  const discovered = await plane.state();
  assert.equal(discovered.sessions.some(s => s.id === session.id), false);
  assert.ok(discovered.sessions.some(s => s.identity.paneId === session.identity.paneId && s.identity[field] === replacement.identity[field]));
  store.saveSession(replacement);
  const state = await plane.state();
  assert.ok(state.sessions.some(s => s.id === replacement.id && s.identity[field] === replacement.identity[field]));
  assert.ok(state.groups.some(g => g.id === 'saved-group' && g.members.includes(replacement.id)));
});

function knownRecoveryCheckout(){
  Object.defineProperty(service.projects,'launchWorktree',{value:async()=>({identity:item.worktree,branch:item.branch})});
  Object.defineProperty(service.projects,'record',{value:()=>({commonDir:item.commonDir})});
}

test('inspected dead cleanup keeps the same attempt and ownership until the owner explicitly retires it',async()=>{
  const {agentFor,newAgent,saveAgent}=await import('../src/server/agent-records.ts');
  knownRecoveryCheckout();
  const agent=newAgent(item,item.updatedAt)!;
  saveAgent(store.db,agent);
  await service.runRecovery();
  assert.equal(agentFor(store.db,item)?.code,'generation-unverifiable');
  assert.deepEqual(killed,[]);
  const preview=await service.previewCleanup(item.id,true);
  await service.confirmCleanup(item.id,{requestId:preview.requestId,digest:preview.digest,confirmInspected:true,restore:true});
  assert.equal(agentFor(store.db,item)?.intent,'running');
  assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
  const retire=await confirm();
  await service.confirmCleanup(item.id,retire);
  assert.deepEqual(killed,['$9']);
  assert.equal(agentFor(store.db,item)?.intent,'stopped');
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
});

for(const matches of [true,false])test('independent execution generation gates removal despite PID reuse, match='+matches,async()=>{
  const {agentFor,newAgent,saveAgent}=await import('../src/server/agent-records.ts');
  knownRecoveryCheckout();
  const agent=newAgent(item,item.updatedAt)!;
  agent.executionGeneration={field:'execution_generation',value:'first'};saveAgent(store.db,agent);
  const qualified=new LaunchService({...config(),autoRecovery:true},store,service.projects,authority,()=>guard(),async()=>new Set(),{
    ...host,executionGeneration:async()=>({field:'execution_generation',value:matches?'first':'next'}),
    kill:async (i,generation)=>{assert.deepEqual(generation,agent.executionGeneration);await host.kill(i);},
  });
  await qualified.runRecovery();await qualified.runRecovery();
  assert.equal(killed.length,matches?1:0);
  assert.equal(agentFor(store.db,item)?.intent,'running');
  if(!matches)assert.equal(agentFor(store.db,item)?.code,'execution-changed');
});
