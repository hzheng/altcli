import assert from 'node:assert/strict';
import { before, after, beforeEach, afterEach, test } from 'node:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AttentionService } from '../src/server/attention/service.ts';
import { ProjectCatalog } from '../src/server/projects.ts';
import { Store, STORE_SCHEMA } from '../src/server/store.ts';
import { loadConfig, type Config } from '../src/server/config.ts';
import { resolveWorktree } from '../src/server/worktree.ts';
import { WorkflowStore } from '../src/server/workflow-store.ts';
import { MockAdapter, mockPanes, mockSessions } from '../src/server/adapters/mock.ts';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { assertClean, branchState } from '../src/server/commit-handoff.ts';
import { hostProcessesForPane, processesForPane } from '../src/server/processes.ts';
import type { ListedPane } from '../src/server/adapters/terminal.ts';
import { recordManagedPanes } from './lib/managed-launch.ts';
import { parseDiscard, parseIntegrate, parseWorktreeCreate, parseWorktreePreview } from '../src/core/project-validation.ts';
import { jsonBody } from '../src/server/http.ts';
import { MAX_MESSAGE_JSON_BYTES, messageJsonBytes } from '../src/core/squash-message.ts';
import type { HookEvent, ManagedSession, Workspace } from '../src/contracts/workflow.ts';
import type { WorktreeCreateInput, WorktreeIntegrationPreview, WorktreeRename, WorktreeUpdate, WorktreeUpdatePreview } from '../src/contracts/projects.ts';

// Real Git / SQLite, isolated task-worktree root. No installed agents, actual home or live controller is used.
const gitConfigEnvironment = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
before(() => { process.env.GIT_CONFIG_GLOBAL = '/dev/null'; process.env.GIT_CONFIG_NOSYSTEM = '1'; });
after(() => {
  for (const [key, value] of Object.entries(gitConfigEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
let directory: string; let root: string; let store: Store; let catalog: ProjectCatalog; let config: Config;
function git(path: string, ...args: string[]) {
  return execFileSync('git', ['-C', path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function workspace(path: string): Promise<Workspace> {
  return { cwd: realpathSync(path), socketPath: '/mock/socket', worktree: (await resolveWorktree(path))!, branch: git(path, 'branch', '--show-current') || null, agents: [], group: null, sharesIndexWith: [] };
}
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'altcli-projects-'))); root = join(directory, 'repo'); mkdirSync(root);
  git(root, 'init', '-b', 'main');
  // Application Git calls do not inherit the fixture helper's invocation-local identity.
  git(root, 'config', 'user.name', 'Fixture'); git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, 'app.txt'), 'baseline\n'); git(root, 'add', 'app.txt'); git(root, 'commit', '-m', 'baseline');
  config = { ...loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'metadata'), CLAUDE_CONFIG_DIR: join(directory, 'claude'), CODEX_HOME: join(directory, 'codex') }), worktreeDir: join(directory, 'tasks') };
  store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
async function input(branch = 'feature/login'): Promise<WorktreeCreateInput> {
  const [project] = await catalog.discover([await workspace(root)], []);
  return { ...await catalog.preview({ projectId: project!.id, sourceWorktreeId: project!.worktrees.find((w) => w.path === root)!.id, branch }), confirm: true };
}

test('linked worktrees share one project; separate clones with the same origin stay separate', async () => {
  const linked = join(directory, 'elsewhere'); git(root, 'worktree', 'add', '-b', 'linked', linked);
  const clone = join(directory, 'clone', 'repo'); mkdirSync(join(directory, 'clone')); git(directory, 'clone', root, clone);
  git(root, 'remote', 'add', 'origin', 'https://example.invalid/team/repo.git'); git(clone, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  const projects = await catalog.discover([await workspace(root), await workspace(linked), await workspace(clone)], []);
  assert.equal(projects.length, 2); assert.notEqual(projects[0]!.id, projects[1]!.id);
  assert.equal(new Set(projects.map((p) => p.directoryName)).size, 2);
  assert.deepEqual(projects.find((p) => p.worktrees.some((w) => w.path === root))!.worktrees.map((w) => w.path), [root, linked]);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before); assert.deepEqual(store.projects(), []);
});
test('worktree identity survives branch changes and detached HEAD; empty and missing worktrees stay visible', async () => {
  const linked = join(directory, 'empty worktree'); git(root, 'worktree', 'add', '-b', 'linked', linked);
  const [initial] = await catalog.discover([await workspace(root)], []);
  const id = initial!.worktrees.find((w) => w.path === linked)!.id;
  git(linked, 'switch', '-c', 'renamed-task');
  assert.equal((await catalog.discover([await workspace(root)], []))[0]!.worktrees.find((w) => w.path === linked)!.id, id);
  git(linked, 'checkout', '--detach');
  const detached = (await catalog.discover([], []))[0]!.worktrees.find((w) => w.path === linked)!;
  assert.equal(detached.id, id); assert.equal(detached.branch, null);
  rmSync(linked, { recursive: true });
  assert.match((await catalog.discover([], []))[0]!.worktrees.find((w) => w.path === linked)!.error!, /missing/);
});
test('confirmed creation uses the chosen commit without moving a dirty source; survives restart with no panes', async () => {
  writeFileSync(join(root, 'app.txt'), 'staged\n'); git(root, 'add', 'app.txt'); writeFileSync(join(root, 'app.txt'), 'unstaged\n'); writeFileSync(join(root, 'untracked.txt'), 'local\n');
  const status = git(root, 'status', '--porcelain'); const index = readFileSync(join(root, '.git', 'index'));
  const request = await input(); assert.equal(request.path, join(directory, 'tasks', 'repo', 'feature', 'login'));
  assert.equal(existsSync(config.worktreeDir!), false); // preview never creates directories
  const result = await catalog.create(request); assert.equal(result.status, 'ready', result.message);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), request.sourceHead); assert.equal(git(request.path, 'branch', '--show-current'), request.branch);
  assert.equal(git(request.path, 'status', '--porcelain'), ''); assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'baseline\n');
  assert.equal(existsSync(join(request.path, 'untracked.txt')), false); assert.equal(git(root, 'status', '--porcelain'), status);
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index); assert.equal(git(root, 'branch', '--show-current'), 'main');
  assert.equal((await catalog.create(request)).status, 'ready'); assert.equal(store.worktreeCreations().length, 1);
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  const [project] = await catalog.discover([], []); assert.equal(project!.worktrees.length, 2); assert.equal(project!.creations[0]!.status, 'ready');
});
test('a checkout under the task-worktree root uses its repository directory and saves a corrected name only on use', async () => {
  const nested = join(config.worktreeDir!, 'altcli', 'main'); mkdirSync(nested, { recursive: true });
  git(nested, 'init', '-b', 'main'); writeFileSync(join(nested, 'app.txt'), 'baseline\n'); git(nested, 'add', 'app.txt'); git(nested, 'commit', '-m', 'baseline');
  const [project] = await catalog.discover([await workspace(nested)], []);
  assert.equal(project!.name, 'altcli'); assert.equal(project!.directoryName, 'altcli');
  // A task worktree for it becomes a sibling of that checkout, not a child of a branch directory.
  const preview = await catalog.preview({ projectId: project!.id, sourceWorktreeId: project!.worktrees[0]!.id, branch: 'feature/login' });
  assert.equal(preview.path, join(config.worktreeDir!, 'altcli', 'feature', 'login'));
  catalog.remember(nested);
  store.saveProject({ ...store.projects()[0]!, name: 'main', directoryName: 'main' }); // a record written before the repository directory named projects
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  const before = store.db.prepare('SELECT total_changes() AS count').get();
  const [reloaded] = await catalog.discover([await workspace(nested)], []);
  assert.equal(reloaded!.id, project!.id); assert.equal(reloaded!.name, 'altcli');
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before);
  assert.equal(store.projects()[0]!.directoryName, 'main');
  catalog.remember(nested);
  assert.equal(store.projects()[0]!.directoryName, 'altcli');
});
test('collaboration preferences save per project with compare-and-set, survive restart and write nothing else', async () => {
  const defaults = { automatic: true, turnLimit: 20, pauseOnObjection: false, trackLog: false, logPath: 'RELAY-LOG.jsonl' };
  const [project] = await catalog.discover([await workspace(root)], []); const projectId = project!.id;
  assert.equal(project!.preferences, undefined);
  const others = () => Object.fromEntries((store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'collaboration_preferences' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, store.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  const before = others(); const head = git(root, 'rev-parse', 'HEAD');
  const saved = catalog.savePreferences({ projectId, expectedRevision: 0, plan: defaults, implementation: { ...defaults, automatic: false, turnLimit: 7 } });
  assert.equal(saved.revision, 1); assert.deepEqual(saved.implementation, { ...defaults, automatic: false, turnLimit: 7 }); assert.deepEqual(saved.plan, defaults);
  assert.deepEqual((await catalog.discover([await workspace(root)], []))[0]!.preferences, saved);
  // A stale editor conflicts and the saved values stand.
  assert.throws(() => catalog.savePreferences({ projectId, expectedRevision: 0, plan: defaults, implementation: defaults }), /changed in another window/);
  const valid = { projectId, expectedRevision: 1, plan: defaults, implementation: defaults };
  for (const [change, message] of [
    [{ implementation: { ...defaults, turnLimit: 0 } }, /1 to 200/], [{ implementation: { ...defaults, turnLimit: 201 } }, /1 to 200/], [{ implementation: { ...defaults, turnLimit: 2.5 } }, /1 to 200/],
    [{ implementation: { ...defaults, extra: true } }, /Unknown collaboration setting\./], [{ surprise: 1 }, /Unknown collaboration settings field/],
    [{ plan: { ...defaults, logPath: '../escape.jsonl' } }, /relative file path/], [{ plan: { ...defaults, automatic: 'yes' } }, /true or false/],
    [{ expectedRevision: -1 }, /revision you edited/], [{ projectId: 'project-unknown' }, /no longer known/],
  ] as const) assert.throws(() => catalog.savePreferences({ ...valid, ...change }), message);
  assert.deepEqual(store.collaborationPreferences(projectId), saved);
  // Only the preferences row changed: no project registration, run, group, hold or Git state.
  assert.deepEqual(others(), before); assert.equal(git(root, 'rev-parse', 'HEAD'), head); assert.equal(git(root, 'status', '--porcelain'), '');
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.deepEqual((await catalog.discover([await workspace(root)], []))[0]!.preferences, saved);
  const readOnly = new ProjectCatalog(store, { ...config, inputEnabled: false }); await readOnly.discover([await workspace(root)], []);
  assert.throws(() => readOnly.savePreferences(valid), /disabled/); assert.deepEqual(store.collaborationPreferences(projectId), saved);
});
test('remembering an explicitly used project retains all its worktrees after sessions disappear', async () => {
  await catalog.discover([await workspace(root)], []); catalog.remember(root);
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.equal((await catalog.discover([], []))[0]!.worktrees[0]!.path, root);
});
test('same worktree across subdirectories shares its lock; a linked worktree can run concurrently', async () => {
  mkdirSync(join(root, 'sub')); const linked = join(directory, 'linked'); git(root, 'worktree', 'add', '-b', 'linked', linked);
  const main = await resolveWorktree(root); const sub = await resolveWorktree(join(root, 'sub')); const other = await resolveWorktree(linked);
  assert.deepEqual(main, sub); assert.notEqual(main!.indexPath, other!.indexPath);
  const scheduler = new WorkflowStore(store, join(config.dataDir, 'assignments'));
  const member = { ...mockSessions()[0]!, repository: root, worktree: main, registrationId: randomUUID() } as ManagedSession;
  const start = () => ({ requestId: randomUUID(), agentId: member.id, kind: 'instruction' as const, text: 'Fixture', confirmReady: true as const });
  scheduler.start(start(), [member], null);
  assert.throws(() => scheduler.start(start(), [{ ...member, cwd: join(root, 'sub'), worktree: sub }], null), /execution owner/);
  scheduler.start({ ...start(), agentId: 'second' }, [{ ...member, id: 'second', repository: linked, worktree: other }], null);
  assert.equal(scheduler.runs().length, 2);
});
test('stale source commit and branch require a new preview before any creation', async () => {
  const request = await input(); git(root, 'commit', '--allow-empty', '-m', 'new baseline');
  await assert.rejects(catalog.create(request), /changed/); assert.equal(existsSync(request.path), false); assert.deepEqual(store.worktreeCreations(), []);
  const next = await input(); git(root, 'switch', '-c', 'changed'); await assert.rejects(catalog.create(next), /changed/);
});
test('a source that changes after the setup owner is claimed records the specific reason and releases the hold', async () => {
  const request = await input();
  // The only path to a post-claim failure is a change between the pre-claim preview and the recheck: advance HEAD on that second inspection.
  const source = catalog['source'].bind(catalog); let inspections = 0;
  catalog['source'] = async (candidate) => { if (++inspections === 2) git(root, 'commit', '--allow-empty', '-m', 'raced in'); return source(candidate); };
  const result = await catalog.create(request);
  assert.equal(result.status, 'failed'); assert.match(result.message, /^Setup changed before creation\. .*Nothing was checked out/);
  assert.equal(existsSync(request.path), false); assert.equal(git(root, 'branch', '--list', request.branch), '');
  assert.deepEqual(await catalog.create(request), result); // the consumed request never re-runs Git
  catalog.assertWorktreeReady(request.path);
  assert.equal((await catalog.create(await input())).status, 'ready'); // a fresh preview is not blocked by the failed operation
});
test('existing branches and paths are never overwritten; names cannot escape the destination', async () => {
  await assert.rejects(input('main'), /integration branch/); await assert.rejects(input('master'), /integration branch/); git(root, 'branch', 'task/taken'); await assert.rejects(input('task/taken'), /already exists/);
  for (const name of ['../escape', 'feature/../../escape', '-B', 'a//b', 'a.lock', 'a..b', '@{-1}']) await assert.rejects(input(name));
  const request = await input(); mkdirSync(request.path, { recursive: true }); writeFileSync(join(request.path, 'keep'), 'user file');
  await assert.rejects(catalog.create(request), /already exists/); assert.equal(readFileSync(join(request.path, 'keep'), 'utf8'), 'user file');
});
test('symlink parents, stale destination and read-only host refuse creation', async () => {
  const request = await input(); const outside = join(directory, 'outside'); mkdirSync(outside); mkdirSync(config.worktreeDir!);
  symlinkSync(outside, join(config.worktreeDir!, 'repo'));
  await assert.rejects(catalog.create(request), /symlink/); assert.deepEqual(git(root, 'branch', '--list', 'feature/login'), '');
  const readOnly = new ProjectCatalog(store, { ...config, inputEnabled: false });
  await assert.rejects(readOnly.create(request), /disabled/);
});
test('concurrent project creation has one owner and request IDs cannot change meaning', async () => {
  const first = await input('first'); const second = await input('second');
  const results = await Promise.allSettled([catalog.create(first), catalog.create(second)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const winner = store.worktreeCreations()[0]!; assert.equal(winner.status, 'ready');
  await assert.rejects(catalog.create({ ...winner.input, branch: 'third' }), /different/);
  assert.equal(store.worktreeCreations().length, 1);
});
test('restart retains uncertain ownership; explicit inspection resolves exact success or verified absence', async () => {
  const request = await input(); catalog.remember(root);
  store.saveWorktreeCreation({ input: request, status: 'applying', updatedAt: new Date().toISOString(), message: 'interrupted' });
  catalog = new ProjectCatalog(store, config); assert.equal(store.worktreeCreations()[0]!.status, 'uncertain');
  const inbox=new AttentionService(store.db);
  const issue=inbox.feed().items[0]!;
  assert.equal(issue.key,'setup:creation:'+request.requestId);
  assert.throws(() => catalog.assertWorktreeReady(request.path), /worktree creation/); catalog.assertWorktreeReady(root);
  await assert.rejects(catalog.create({ ...request, requestId: randomUUID() }), /owns this project/);
  assert.equal((await catalog.reconcile(request.requestId)).status, 'failed');
  catalog.assertWorktreeReady(request.path);
  assert.equal(inbox.item(issue.id)!.status,'resolved');
  const second = { ...request, requestId: randomUUID() };
  store.saveWorktreeCreation({ input: second, status: 'uncertain', updatedAt: new Date().toISOString(), message: 'lost response' });
  mkdirSync(join(directory, 'tasks', 'repo', 'feature'), { recursive: true }); git(root, 'worktree', 'add', '-b', second.branch, second.path, second.sourceHead);
  assert.equal((await catalog.reconcile(second.requestId)).status, 'ready');
});
test('simultaneous identical confirmations create one operation and never replay Git', async () => {
  const request = await input(); const results = await Promise.all([catalog.create(request), catalog.create(request)]);
  assert.ok(results.every((result) => ['ready', 'applying'].includes(result.status)));
  assert.equal(store.worktreeCreations().length, 1); assert.equal(store.worktreeCreations()[0]!.status, 'ready');
  assert.equal((await catalog.discover([], []))[0]!.worktrees.length, 2);
});
test('a Git checkout failure is uncertain, retained across restart, and not automatically replayed', async () => {
  writeFileSync(join(root, '.gitattributes'), 'app.txt filter=fixture\n'); git(root, 'add', '.gitattributes'); git(root, 'commit', '-m', 'filter fixture');
  git(root, 'config', 'filter.fixture.smudge', 'false'); git(root, 'config', 'filter.fixture.required', 'true');
  const request = await input(); const result = await catalog.create(request);
  assert.equal(result.status, 'uncertain'); assert.equal((await catalog.create(request)).status, 'uncertain');
  catalog = new ProjectCatalog(store, config); assert.equal((await catalog.reconcile(request.requestId)).status, 'uncertain');
  assert.equal(git(root, 'rev-parse', `refs/heads/${request.branch}`), request.sourceHead);
});
test('partial or changed results remain uncertain; reconciliation never deletes user files or branches', async () => {
  const request = await input(); catalog.remember(root); git(root, 'branch', request.branch);
  store.saveWorktreeCreation({ input: request, status: 'uncertain', updatedAt: new Date().toISOString(), message: 'partial' });
  assert.equal((await catalog.reconcile(request.requestId)).status, 'uncertain');
  assert.equal(git(root, 'rev-parse', `refs/heads/${request.branch}`), request.sourceHead); assert.equal(existsSync(request.path), false);
});
test('worktree creation requires exact confirmation fields, not arbitrary Git arguments', async () => {
  const request = await input(); assert.deepEqual(parseWorktreeCreate(request), request);
  assert.throws(() => parseWorktreeCreate({ ...request, confirm: false }), /Confirm/);
  assert.throws(() => parseWorktreeCreate({ ...request, force: true }), /Unknown/);
  assert.throws(() => parseWorktreePreview({ projectId: request.projectId, sourceWorktreeId: request.sourceWorktreeId, branch: 'task;touch file' }));
});

const noArchive = async () => 0; // ControlPlane supplies the journal archive step; these tests exercise the Git removal alone
async function removalFixture(squash = true) {
  const request = await input('feature/finished'); await catalog.create(request);
  writeFileSync(join(request.path, 'app.txt'), 'one\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'first');
  writeFileSync(join(request.path, 'app.txt'), 'two\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'second');
  if (squash) { git(root, 'merge', '--squash', request.branch); git(root, 'commit', '-m', 'squashed'); }
  else git(root, 'merge', '--no-ff', request.branch, '-m', 'merged');
  const project = (await catalog.discover([await workspace(root)], []))[0]!;
  const tree = project.worktrees.find((w) => w.path === request.path)!;
  return { request, tree, target: { projectId: project.id, worktreeId: tree.id } };
}
for (const squash of [false, true]) test(`confirmed removal verifies ${squash ? 'squash changes' : 'ancestry'}, retains branch and is idempotent`, async () => {
  const { request, target } = await removalFixture(squash);
  const preview = await catalog.previewRemoval(target); assert.equal(preview.integratedBy, squash ? 'squash' : 'ancestry');
  const branchHead = git(request.path, 'rev-parse', 'HEAD'); const input = { ...preview, confirm: true as const };
  let checks = 0; let archived = 0;
  // The journal archive runs after every guard and before anything is deleted, while the commits are still reachable here.
  const removed = await catalog.remove(input, async () => { checks++; }, async (worktree) => { assert.equal(checks, 2); assert.equal(worktree.root, request.path); assert.ok(existsSync(request.path)); archived++; return 2; });
  assert.equal(removed.status, 'removed', removed.message); assert.equal(checks, 2); assert.equal(archived, 1);
  assert.match(removed.message, /2 handoff commits archived in the journal/);
  assert.equal(existsSync(request.path), false); assert.equal(git(root, 'rev-parse', request.branch), branchHead);
  assert.deepEqual(await catalog.remove(input, async () => { throw new Error('must not retry'); }, noArchive), removed);
  assert.equal((await catalog.discover([], []))[0]!.worktrees.length, 1);
  await assert.rejects(catalog.remove({ ...input, head: 'b'.repeat(40) }, async () => {}, noArchive), /different request/);
});
test('squash detection tolerates unrelated later main commits, but rejects later task changes', async () => {
  const { request, target } = await removalFixture();
  writeFileSync(join(root, 'other.txt'), 'later main work\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'later');
  assert.equal((await catalog.previewRemoval(target)).integratedBy, 'squash');
  writeFileSync(join(request.path, 'new.txt'), 'not integrated\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'new');
  await assert.rejects(catalog.previewRemoval(target), /not an ancestor/);
});
for (const dirty of ['tracked', 'untracked']) test(`removal blocks ${dirty} local data`, async () => {
  const { request, target } = await removalFixture();
  const preview = await catalog.previewRemoval(target);
  writeFileSync(join(request.path, dirty === 'tracked' ? 'app.txt' : 'local.txt'), 'keep me\n');
  await assert.rejects(catalog.previewRemoval(target), /modified or untracked/);
  const result = await catalog.remove({ ...preview, confirm: true }, async () => {}, noArchive);
  assert.equal(result.status, 'failed'); assert.match(result.message, /modified or untracked/);
  assert.equal(existsSync(request.path), true);
});
test('confirmed non-force removal permits ignored environment files and generated directories', async () => {
  const { request, target } = await removalFixture();
  git(request.path, 'config', 'core.excludesFile', join(directory, 'ignore'));
  writeFileSync(join(directory, 'ignore'), '.env.local\nnode_modules/\n');
  writeFileSync(join(request.path, '.env.local'), 'FIXTURE=true\n');
  mkdirSync(join(request.path, 'node_modules'));
  writeFileSync(join(request.path, 'node_modules', 'fixture.txt'), 'generated\n');
  const preview = await catalog.previewRemoval(target);
  assert.equal(readFileSync(join(request.path, '.env.local'), 'utf8'), 'FIXTURE=true\n');
  const result = await catalog.remove({ ...preview, confirm: true }, async () => {}, noArchive);
  assert.equal(result.status, 'removed', result.message);
  assert.equal(existsSync(request.path), false);
  assert.equal(git(root, 'rev-parse', request.branch), preview.head);
});
test('stale removal consent, busy guard, read-only host and main checkout never remove files', async () => {
  const { request, target } = await removalFixture(); const preview = await catalog.previewRemoval(target);
  git(root, 'commit', '--allow-empty', '-m', 'advanced main');
  const stale = await catalog.remove({ ...preview, confirm: true }, async () => {}, noArchive);
  assert.equal(stale.status, 'failed'); assert.match(stale.message, /changed/);
  const fresh = { ...await catalog.previewRemoval(target), confirm: true as const };
  const busy = await catalog.remove(fresh, async () => { throw new Error('run owns checkout'); }, noArchive);
  assert.equal(busy.status, 'failed'); assert.match(busy.message, /run owns/);
  await assert.rejects(new ProjectCatalog(store, { ...config, inputEnabled: false }).remove(fresh, async () => {}, noArchive), /disabled/);
  const project = (await catalog.discover([], []))[0]!;
  await assert.rejects(catalog.previewRemoval({ projectId: project.id, worktreeId: project.worktrees.find((w) => w.main)!.id }), /Only an accessible linked/);
  assert.equal(existsSync(request.path), true);
});
test('duplicate concurrent removal dispatches once; project setup holds block creation and binding', async () => {
  const { target } = await removalFixture(); const preview = { ...await catalog.previewRemoval(target), confirm: true as const };
  let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; }); const wait = new Promise<void>((resolve) => { release = resolve; });
  const removing = catalog.remove(preview, async () => { entered(); await wait; }, noArchive); await ready;
  assert.equal((await catalog.remove(preview, async () => { throw new Error('duplicate'); }, noArchive)).status, 'applying');
  assert.throws(() => catalog.assertWorktreeReady(preview.worktree.root), /removal is applying/);
  await assert.rejects(catalog.create(await input('another')), /owns this project/);
  release(); assert.equal((await removing).status, 'removed');
});
test('uncertain removal survives restart and reconciliation never repeats Git mutation', async () => {
  const { request, target } = await removalFixture(); const preview = { ...await catalog.previewRemoval(target), confirm: true as const };
  catalog['removedExactly'] = async () => false;
  assert.equal((await catalog.remove(preview, async () => {}, noArchive)).status, 'uncertain');
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.throws(() => catalog.assertWorktreeReady(request.path), /uncertain/);
  assert.equal((await catalog.reconcileRemoval(preview.requestId)).status, 'removed');
  assert.equal(existsSync(request.path), false); assert.ok(git(root, 'rev-parse', request.branch));
});
test('restart during removal retains ownership until original result is inspected', async () => {
  const { target } = await removalFixture(); const input = { ...await catalog.previewRemoval(target), confirm: true as const };
  store.saveWorktreeRemoval({ input, status: 'applying', message: 'interrupted', updatedAt: new Date().toISOString() });
  catalog = new ProjectCatalog(store, config);
  assert.equal(store.worktreeRemovals()[0]!.status, 'uncertain');
  assert.equal((await catalog.reconcileRemoval(input.requestId)).status, 'failed');
  assert.equal(existsSync(input.worktree.root), true);
});

for (const flag of ['--assume-unchanged', '--skip-worktree']) test(`removal refuses hidden index files (${flag})`, async () => {
  const { request, target } = await removalFixture();
  git(request.path, 'update-index', flag, 'app.txt'); writeFileSync(join(request.path, 'app.txt'), 'hidden local work\n');
  await assert.rejects(catalog.previewRemoval(target), /index hides/);
  assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'hidden local work\n');
});
test('removal rechecks pane occupancy and retained run ownership at the HTTP control boundary', async () => {
  const { Controller } = await import('../src/server/controller.ts');
  const { ControlPlane } = await import('../src/server/control-plane.ts');
  const { MockAdapter } = await import('../src/server/adapters/mock.ts');
  const { request, target } = await removalFixture();
  const adapter = new MockAdapter(); const list = adapter.listPanes.bind(adapter);
  adapter.listPanes = async () => (await list()).map((pane) => ({ ...pane, cwd: request.path }));
  const plane = new ControlPlane(new Controller(config, store, adapter));
  const preview = { ...await catalog.previewRemoval(target), confirm: true as const };
  await assert.rejects(plane.previewRemoval(target), /tmux pane/);
  const result = await plane.removeWorktree(preview); assert.equal(result.status, 'failed'); assert.match(result.message, /tmux pane/);
  adapter.listPanes = async () => [];
  const member = { ...mockSessions()[0]!, repository: request.path, cwd: request.path, worktree: await resolveWorktree(request.path), registrationId: randomUUID() } as ManagedSession;
  plane.workflow.start({ requestId: randomUUID(), agentId: member.id, kind: 'instruction', text: 'fixture', confirmReady: true }, [member], null);
  await assert.rejects(plane.previewRemoval(target), /run or unresolved delivery/);
  assert.equal(existsSync(request.path), true);
  adapter.listPanes = async () => { throw new Error('inventory unavailable'); };
  await assert.rejects(plane.previewRemoval(target), /inventory unavailable/);
});
test('removal and discard refuse a worktree that the host\'s installed hooks or skill links still point into', async () => {
  const { Controller } = await import('../src/server/controller.ts');
  const { ControlPlane } = await import('../src/server/control-plane.ts');
  const { MockAdapter } = await import('../src/server/adapters/mock.ts');
  const { request, target } = await removalFixture();
  const adapter = new MockAdapter(); adapter.listPanes = async () => [];
  const plane = new ControlPlane(new Controller(config, store, adapter));
  const claude = join(directory, 'claude'); const codex = join(directory, 'codex'); mkdirSync(claude); mkdirSync(join(codex, 'skills'), { recursive: true });
  const hook = (checkout: string) => JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: `'${join(checkout, 'hooks', 'altcli-turn-complete.sh')}' claude`, timeout: 10 }] }] } });
  writeFileSync(join(claude, 'settings.json'), hook(request.path));
  await assert.rejects(plane.previewRemoval(target), /settings\.json Stop hook.*Reinstall them from the main checkout/);
  const preview = { ...await catalog.previewRemoval(target), confirm: true as const };
  const result = await plane.removeWorktree(preview); assert.equal(result.status, 'failed'); assert.match(result.message, /Stop hook/);
  assert.equal(existsSync(request.path), true);
  writeFileSync(join(claude, 'settings.json'), hook(root)); // installed from the main checkout: no block
  assert.equal((await plane.previewRemoval(target)).worktree.root, request.path);
  // A Codex trust entry for the worktree is not an installation; its notify command is.
  writeFileSync(join(codex, 'config.toml'), `[projects."${request.path}"]\ntrust_level = "trusted"\n`);
  assert.equal((await plane.previewRemoval(target)).worktree.root, request.path);
  writeFileSync(join(codex, 'config.toml'), `notify = ["${join(request.path, 'hooks', 'altcli-turn-complete.sh')}", "codex"]\n[projects."${request.path}"]\ntrust_level = "trusted"\n`);
  await assert.rejects(plane.previewRemoval(target), /config\.toml notify/);
  // A valid multiline root array is what the installer itself accepts, so it must be read completely; a notify inside a table is not the installer's.
  writeFileSync(join(codex, 'config.toml'), `# host\nmodel = "fixture" # one line\nnotify = [ # installed\n  "${join(request.path, 'hooks', 'altcli-turn-complete.sh')}",\n  'codex',\n]\n[projects."${request.path}"]\ntrust_level = "trusted"\n`);
  await assert.rejects(plane.previewRemoval(target), /config\.toml notify/);
  writeFileSync(join(codex, 'config.toml'), `model = "fixture"\n[tui]\nnotify = ["${join(request.path, 'hooks', 'altcli-turn-complete.sh')}"]\n`);
  assert.equal((await plane.previewRemoval(target)).worktree.root, request.path);
  for (const malformed of [`notify = [\n  "${join(root, 'hooks', 'x.sh')}",\n  "unclosed\n]\n`, `notify = ["""${join(root, 'hooks', 'x.sh')}"""]\n`, `notify = [1]\n`, `other = [\n"x"]\nnotify = ["y"]\n`]) {
    writeFileSync(join(codex, 'config.toml'), malformed);
    await assert.rejects(plane.previewRemoval(target), /notify command cannot be verified/); // fails closed, even with no reference into the worktree
  }
  writeFileSync(join(codex, 'config.toml'), `notify = ["${join(root, 'hooks', 'altcli-turn-complete.sh')}", "codex"]\n`);
  symlinkSync(join(request.path, 'skills', 'review-handoff'), join(codex, 'skills', 'review-handoff'));
  await assert.rejects(plane.previewDiscard(target), /codex\/skills\/review-handoff/);
  await assert.rejects(plane.previewRemoval(target), /codex\/skills\/review-handoff/);
  unlinkSync(join(codex, 'skills', 'review-handoff')); mkdirSync(join(codex, 'skills', 'review-handoff')); // a real directory is the user's own skill
  assert.equal((await plane.previewDiscard(target)).worktree.root, request.path);
  writeFileSync(join(claude, 'settings.json'), '{'); // unreadable configuration fails closed
  await assert.rejects(plane.previewRemoval(target), /not valid JSON/);
  assert.equal(existsSync(request.path), true);
});
test('a pane in a deleted directory elsewhere never blocks removal; a deleted subdirectory of the checkout still fails closed', async () => {
  const { Controller } = await import('../src/server/controller.ts');
  const { ControlPlane } = await import('../src/server/control-plane.ts');
  const { MockAdapter } = await import('../src/server/adapters/mock.ts');
  const { request, target } = await removalFixture();
  const adapter = new MockAdapter(); const list = adapter.listPanes.bind(adapter);
  let cwd = join(directory, 'gone'); adapter.listPanes = async () => (await list()).map((pane) => ({ ...pane, cwd }));
  const plane = new ControlPlane(new Controller(config, store, adapter));
  assert.equal((await plane.previewRemoval(target)).worktree.root, request.path);
  cwd = join(request.path, 'deleted-subdirectory');
  await assert.rejects(plane.previewRemoval(target), /tmux pane/);
  assert.equal(existsSync(request.path), true);
});
test('removal refuses a checkout whose ignored files hold the controller data directory through a symlink', async () => {
  const { request, target } = await removalFixture();
  git(request.path, 'config', 'core.excludesFile', join(directory, 'ignore')); writeFileSync(join(directory, 'ignore'), '.data/\n');
  mkdirSync(join(request.path, '.data')); symlinkSync(join(request.path, '.data'), join(directory, 'data-link'));
  const linked = new ProjectCatalog(store, { ...config, dataDir: join(directory, 'data-link', 'metadata') });
  await assert.rejects(linked.previewRemoval(target), /overlaps controller data/);
  assert.equal(existsSync(request.path), true);
});

// A task worktree with two commits that main does not contain yet: the input for squash integration and discard.
async function taskFixture() {
  const request = await input('feature/finished'); await catalog.create(request);
  writeFileSync(join(request.path, 'app.txt'), 'one\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'first');
  writeFileSync(join(request.path, 'app.txt'), 'two\n'); writeFileSync(join(request.path, 'new.txt'), 'added\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'second');
  const project = (await catalog.discover([await workspace(root)], []))[0]!;
  const tree = project.worktrees.find((w) => w.path === request.path)!;
  return { request, tree, target: { projectId: project.id, worktreeId: tree.id }, mainId: project.worktrees.find((w) => w.main)!.id, projectId: project.id };
}
const noGuard = async () => {};
/** The compact confirmation the browser sends: consent digest plus the (possibly edited) message, never the preview itself. */
const confirmSquash = (preview: WorktreeIntegrationPreview, message = preview.message) => ({ projectId: preview.projectId, worktreeId: preview.worktreeId, through: preview.through, requestId: preview.requestId, consent: preview.consent, message, confirm: true as const });
test('filtered repositories retain status, clean-entry checks, creation and uncertain-creation recovery', async () => {
  // An isolated passthrough filter exercises the same selected-filter path as LFS, without an installed binary or network.
  git(root, 'config', 'filter.fixture.clean', 'cat'); git(root, 'config', 'filter.fixture.smudge', 'cat');
  git(root, 'config', 'filter.fixture.required', 'true');
  writeFileSync(join(root, '.gitattributes'), 'app.txt filter=fixture\n'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'filtered file');
  const head = git(root, 'rev-parse', 'HEAD');
  assert.equal((await branchState(root)).clean, true); await assertClean(root, 'main', head);
  const request = await input(); const result = await catalog.create(request);
  assert.equal(result.status, 'ready', result.message); assert.equal(catalog.projectHeld(request.projectId), false);
  await assertClean(request.path, request.branch, head);
  // A record left uncertain by the previous implementation is recoverable once normal status works again.
  store.saveWorktreeCreation({ ...result, status: 'uncertain', message: 'Earlier verification failed' });
  assert.equal((await catalog.reconcile(request.requestId)).status, 'ready');
  assert.equal(catalog.projectHeld(request.projectId), false);
  const project = (await catalog.discover([await workspace(root)], []))[0]!;
  const target = { projectId: project.id, worktreeId: project.worktrees.find(w => w.path === request.path)!.id };
  await catalog.previewRemoval(target); await catalog.previewDiscard(target);
  writeFileSync(join(request.path, 'app.txt'), 'changed\n');
  assert.equal((await branchState(request.path)).clean, false);
  await assert.rejects(assertClean(request.path, request.branch, head), /must be clean/);
});
/** Real-mode Git and SQLite through the public control plane, with explicitly simulated pane and lifecycle evidence. */
async function squashPlane() {
  const adapter = new MockAdapter(); const panes: ListedPane[] = [{ ...mockPanes()[0]!, cwd: root }];
  adapter.listPanes = async () => panes.map(p => ({ ...p }));
  adapter.inspect = async id => { const pane = panes.find(p => p.identity.paneId === id); if (!pane) throw new Error('pane gone'); return { ...pane }; };
  adapter.foreground = async () => '100';
  adapter.processes = async session => [{ pid: '100', command: session.agentType }];
  const plane = new ControlPlane(new Controller(config, store, adapter));
  let sequence = 0;
  const started = async (pane = panes[0]!) => {
    const event: HookEvent = { source: pane.command === 'codex' ? 'codex' : 'claude', event: 'turn_started', identity: pane.identity,
      paneId: pane.identity.paneId, socketPath: pane.identity.socketPath, cliPid: '100', sessionId: 'fixture', sourceTurnId: randomUUID(),
      startedAt: new Date(Date.now() + ++sequence).toISOString(), prompt: 'fixture external task' };
    await plane.recordEvent(event); return event;
  };
  const settle = async (pane = panes[0]!, backgroundState: HookEvent['backgroundState'] = 'unknown') => {
    const event = await started(pane); await plane.recordEvent({ ...event, event: 'turn_complete', settled: true, backgroundState });
  };
  await settle(); return { plane, adapter, panes, started, settle };
}
test('squash admission checks both checkout scopes and ignores an unrelated manual period', async () => {
  const { target } = await taskFixture(); const { plane } = await squashPlane();
  const preview = await plane.previewIntegration(target);
  const save = (scope: unknown) => store.db.prepare('INSERT OR REPLACE INTO keyboard_sessions(id,value) VALUES (?,?)').run('scope-fixture', JSON.stringify({id:'scope-fixture',revision:1,live:false,reconciliationRequired:true,scope,writers:[]}));
  for (const scope of [preview.worktree, preview.target, null]) {
    save(scope);await assert.rejects(plane.integrateWorktree(confirmSquash(preview)), {code:'MANUAL_INPUT_HELD'});
    assert.equal(store.worktreeIntegrations().length,0);
  }
  save({root:'/elsewhere',gitDir:'/elsewhere/.git',indexPath:'/elsewhere/.git/index'});
  assert.equal((await plane.integrateWorktree(confirmSquash(preview))).status,'integrated');
  assert.equal(plane.authority.pending().length,1);
});
for (const mode of ['idle', 'background', 'foreground', 'unknown', 'interpreter'] as const)
test(`squash checks ${mode} shell process evidence`, async () => {
  const { target, request } = await taskFixture(); const { plane, adapter, panes } = await squashPlane();
  const shell = { ...mockPanes()[2]!, cwd: request.path, command: mode === 'interpreter' ? 'node' : 'zsh' }; panes.push(shell);
  adapter.foreground = async session => session.identity.paneId !== shell.identity.paneId ? '100' : mode === 'unknown' ? null : mode === 'foreground' ? '200' : shell.identity.panePid;
  adapter.processes = async session => session.identity.paneId !== shell.identity.paneId ? [{ pid: '100', command: 'codex' }]
    : mode === 'background' ? [{ pid: '200', command: 'sleep' }] : [];
  if (mode !== 'idle') { await assert.rejects(plane.previewIntegration(target), { code: 'INTEGRATION_WRITERS' }); return; }
  const result = await plane.integrateWorktree(confirmSquash(await plane.previewIntegration(target)));
  assert.equal(result.status, 'integrated', result.message);
});
test('an acknowledged squash proceeds despite unsettled activity, and the acknowledgement is part of its consent', async () => {
  const { target, request } = await taskFixture(); const { plane, adapter, panes } = await squashPlane();
  const shell = { ...mockPanes()[2]!, cwd: request.path, command: 'zsh' }; panes.push(shell);
  adapter.foreground = async session => session.identity.paneId !== shell.identity.paneId ? '100' : shell.identity.panePid;
  adapter.processes = async session => session.identity.paneId !== shell.identity.paneId ? [{ pid: '100', command: 'codex' }] : [{ pid: '200', command: 'sleep' }];
  await assert.rejects(plane.previewIntegration(target), { code: 'INTEGRATION_WRITERS' });
  const preview = await plane.previewIntegration({ ...target, acknowledgeActivity: true });
  assert.equal(preview.acknowledgeActivity, true);
  // Confirming without repeating the acknowledgement re-derives a different preview: the consent no longer matches.
  await assert.rejects(plane.integrateWorktree(confirmSquash(preview)), { code: 'WORKTREE_CHANGED' });
  const result = await plane.integrateWorktree({ ...confirmSquash(preview), requestId: randomUUID(), acknowledgeActivity: true });
  assert.equal(result.status, 'integrated', result.message); assert.equal(result.input.acknowledgeActivity, true);
});
for (const mode of ['clear', 'writer', 'unavailable', 'changed', 'respawned'] as const)
test(`squash checks ${mode} evidence for the exact AltCLI host pane`, async () => {
  const { target, request } = await taskFixture(); const { plane, adapter, panes } = await squashPlane();
  const host = { ...mockPanes()[2]!, cwd: root, command: 'node', identity: { ...mockPanes()[2]!.identity, panePid: '500' } };
  panes.push(host);
  adapter.foreground = async session => session.identity.paneId === host.identity.paneId ? '600' : '100';
  const evidence = { foregroundPid: '600', lineage: [{ pid: '700', command: 'node' }, { pid: '600', command: 'npm run start' }, { pid: '500', command: '-zsh' }], writers: [] as { pid: string; command: string }[], backendChildren: [] as string[] };
  let scans = 0;
  adapter.hostProcesses = async pid => {
    if (pid !== '500') return null;
    scans++;
    if (mode === 'unavailable') throw new Error('ps failed');
    if (mode === 'respawned') host.identity = { ...host.identity, panePid: '501' };
    return { ...evidence, writers: mode === 'writer' || (mode === 'changed' && scans > 1) ? [{ pid: '800', command: 'node' }] : [] };
  };
  if (mode !== 'clear') { await assert.rejects(plane.previewIntegration(target), { code: 'INTEGRATION_WRITERS' }); return; }
  const preview = await plane.previewIntegration(target);
  assert.ok(scans >= 2, 'host evidence is checked again before accepting the pane');
  const result = await plane.integrateWorktree(confirmSquash(preview));
  assert.equal(result.status, 'integrated', result.message);
  assert.ok(scans >= 8, 'the host is checked at preview, confirmation, staging and commit');
  host.cwd = request.path;
  await assert.rejects(plane.previewRemoval(target), { code: 'WORKTREE_IN_USE' });
});
for (const mode of ['transient', 'transient recheck', 'persistent', 'non-child', 'changed host', 'unavailable', 'native activity'] as const)
test(`squash checks a ${mode} backend process after staging`, async () => {
  const { target } = await taskFixture(); const { plane, adapter, panes, started } = await squashPlane();
  const host = { ...mockPanes()[2]!, cwd: root, command: 'node', identity: { ...mockPanes()[2]!.identity, panePid: '500' } };
  panes.push(host);
  adapter.foreground = async session => session.identity.paneId === host.identity.paneId ? '600' : '100';
  const rows = [
    { pid: '500', ppid: '1', state: 'S', tty: 'fixture', command: '-zsh' },
    { pid: '600', ppid: '500', state: 'S', tty: 'fixture', command: 'npm run start' },
    { pid: '700', ppid: '600', state: 'S', tty: 'fixture', command: 'node' },
  ];
  let child: ChildProcess | undefined; let observed = false; let rechecked = false; let stagedReads = 0;
  adapter.hostProcesses = async pid => {
    if (pid !== '500') return null;
    if (!child && git(root, 'diff', '--cached', '--name-only') && ++stagedReads >= (mode === 'transient recheck' ? 2 : 1)) {
      // Real concurrent child lifetime; pane/PID ancestry is simulated like the other squash fixtures.
      child = spawn(process.execPath, ['-e', mode === 'persistent' ? 'setInterval(() => {}, 1000)' : 'setTimeout(() => {}, 150)'], { stdio: 'ignore' });
      await once(child, 'spawn');
    }
    if (observed) {
      rechecked = true;
      if (mode === 'unavailable') throw new Error('ps failed during wait');
      if (mode === 'changed host') return null;
      if (mode === 'native activity') await started();
    }
    const live = child && child.exitCode === null;
    if (live) observed = true;
    return hostProcessesForPane([...rows, ...(live ? [{ pid: String(child!.pid), ppid: mode === 'non-child' ? '500' : '700', state: 'S', tty: 'fixture', command: 'node' }] : [])], '500', '700', '600');
  };
  try {
    const preview = await plane.previewIntegration(target);
    const result = await plane.integrateWorktree(confirmSquash(preview));
    assert.ok(observed, 'a live concurrent process was first observed after staging');
    const transient = mode === 'transient' || mode === 'transient recheck';
    assert.equal(result.status, transient ? 'integrated' : 'uncertain', result.message);
    if (transient) {
      assert.ok(rechecked, 'waited for the concurrent child to exit');
      assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
      assert.equal(plane.projects.projectHeld(target.projectId), false);
    } else {
      assert.equal(git(root, 'rev-parse', 'HEAD'), preview.targetHead);
      assert.ok(git(root, 'diff', '--cached', '--name-only'));
      assert.equal(plane.projects.projectHeld(target.projectId), true);
      assert.equal(rechecked, mode !== 'non-child', 'only backend children get a bounded recheck');
    }
  } finally { if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); } }
});
test('squash accepts Claude sleep prevention but still refuses a task under that helper', async () => {
  const { target } = await taskFixture(); const { plane, adapter, panes, settle } = await squashPlane();
  panes[0]!.command = '2.1.283'; await settle(panes[0], 'clear');
  const rows = [
    { pid: '10', ppid: '1', state: 'S', tty: 'fixture', command: 'zsh' },
    { pid: '100', ppid: '10', state: 'S', tty: 'fixture', command: '/fixture/claude' },
    { pid: '200', ppid: '100', state: 'S', tty: 'fixture', command: '/usr/bin/caffeinate', args: 'caffeinate -i -t 300' },
  ];
  adapter.processes = async () => processesForPane(rows, '10');
  const preview = await plane.previewIntegration(target);
  rows.push({ pid: '201', ppid: '200', state: 'S', tty: 'fixture', command: 'node' });
  await assert.rejects(plane.previewIntegration(target), { code: 'INTEGRATION_WRITERS' }); rows.pop();
  assert.equal((await plane.integrateWorktree(confirmSquash(preview))).status, 'integrated');
});
test('activity after read-only squash verification does not retain a completed operation', async () => {
  const { target } = await taskFixture(); const { plane, started, settle } = await squashPlane();
  const preview = await plane.previewIntegration(target);
  plane.projects['integratedExactly'] = async () => null;
  assert.equal((await plane.integrateWorktree(confirmSquash(preview))).status, 'uncertain');
  await started(); assert.equal((await plane.reconcileIntegration(preview.requestId)).status, 'uncertain');
  await settle();
  const verify = plane.projects['integratedEventually'].bind(plane.projects);
  plane.projects['integratedEventually'] = async (...args) => { const commit = await verify(...args); await started(); return commit; };
  const result = await plane.reconcileIntegration(preview.requestId);
  assert.equal(result.status, 'integrated', result.message); assert.equal(plane.projects.projectHeld(target.projectId), false);
});
for (const entry of ['discovery', 'preview', 'confirmation'] as const) for (const filter of ['clean', 'process'] as const)
test(`public squash ${entry} preserves normal ${filter} status filters but refuses filtered integration`, async () => {
  const { target } = await taskFixture();
  writeFileSync(join(root, '.gitattributes'), 'app.txt filter=fixture\n'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'attributes');
  const { plane } = await squashPlane(); const preview = await plane.previewIntegration(target);
  git(root, 'config', `filter.fixture.${filter}`, `echo ran > ../filter-ran; ${filter === 'process' ? 'exit 1' : 'cat'}`);
  // Optional filter failures may pass through unchanged; require this failure to surface in discovery.
  if (filter === 'process') git(root, 'config', 'filter.fixture.required', 'true');
  const changed = new Date(Date.now() - 60000); utimesSync(join(root, 'app.txt'), changed, changed);
  const head = git(root, 'rev-parse', 'HEAD'); const index = readFileSync((await resolveWorktree(root))!.indexPath);
  if (entry === 'discovery') {
    const discovery = await plane.workspaces();
    if (filter === 'clean') assert.equal(discovery.workspaces[0]!.gitError, undefined);
    else assert.match(discovery.workspaces[0]!.gitError!, /Git inspection failed/); // the sentinel process intentionally does not implement Git's filter protocol
  } else await assert.rejects(entry === 'preview' ? plane.previewIntegration(target) : plane.integrateWorktree(confirmSquash(preview)), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'filter-ran')), true, 'ordinary discovery uses normal Git status semantics');
  assert.equal(git(root, 'rev-parse', 'HEAD'), head); assert.deepEqual(readFileSync((await resolveWorktree(root))!.indexPath), index);
  assert.equal(store.worktreeIntegrations().length, 0);
});
for (const evidence of ['working', 'unknown', 'acknowledged', 'background', 'writer', 'unavailable', 'shell', 'subdirectory', 'replacement', 'restart', 'inventory', 'racing activity', 'new pane'] as const)
test(`squash confirmation refuses ${evidence} writer evidence without changing Git`, async () => {
  const { target, request } = await taskFixture(); const { plane, adapter, panes, started, settle } = await squashPlane();
  const preview = await plane.previewIntegration(target); const index = readFileSync((await resolveWorktree(root))!.indexPath);
  let confirming = plane;
  if (evidence === 'working') await started();
  if (evidence === 'unknown' || evidence === 'acknowledged') {
    if (evidence === 'acknowledged') recordManagedPanes(store, (await resolveWorktree(root))!, panes);
    const session = (await plane.state()).sessions[0]!;
    const fresh = new ControlPlane(new Controller(config, store, adapter)); confirming = fresh;
    if (evidence === 'acknowledged') {
      const current = (await fresh.state()).sessions.find(s => s.identity.paneId === session.identity.paneId)!;
      await fresh.resetActivity({ agentId: current.id, registrationId: current.registrationId, expectedUpdatedAt: null, confirmReady: true });
    }
  }
  if (evidence === 'background') await settle(panes[0], 'active');
  if (evidence === 'writer') adapter.processes = async () => [{ pid: '200', command: 'node writer.js' }];
  if (evidence === 'unavailable') adapter.processes = async () => { throw new Error('process evidence unavailable'); };
  if (evidence === 'shell') panes.push({ ...mockPanes()[2]!, cwd: request.path });
  if (evidence === 'subdirectory') { const cwd = join(request.path, 'nested'); mkdirSync(cwd); panes.push({ ...mockPanes()[1]!, cwd }); }
  if (evidence === 'replacement') adapter.foreground = async () => '101';
  if (evidence === 'restart') confirming = new ControlPlane(new Controller(config, store, adapter));
  if (evidence === 'inventory') adapter.listPanes = async () => { throw new Error('inventory unavailable'); };
  if (evidence === 'racing activity') adapter.processes = async () => { await started(); return [{ pid: '100', command: 'codex' }]; };
  if (evidence === 'new pane') adapter.processes = async () => { panes.push({ ...mockPanes()[2]!, cwd: request.path }); return [{ pid: '100', command: 'codex' }]; };
  const result = await confirming.integrateWorktree(confirmSquash(preview));
  assert.equal(result.status, 'failed', result.message); assert.match(result.message, /writer|activity|process|pane/i);
  assert.equal(git(root, 'rev-parse', 'HEAD'), preview.targetHead); assert.deepEqual(readFileSync((await resolveWorktree(root))!.indexPath), index);
});
test('squash refuses initialized submodule filters after ordinary discovery', async () => {
  const { target } = await taskFixture(); const dependency = join(directory, 'dependency'); mkdirSync(dependency);
  git(dependency, 'init', '-b', 'main'); writeFileSync(join(dependency, 'file.txt'), 'dependency\n');
  writeFileSync(join(dependency, '.gitattributes'), 'file.txt filter=fixture\n'); git(dependency, 'add', '.'); git(dependency, 'commit', '-qm', 'dependency');
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'dependency'); git(root, 'commit', '-qam', 'submodule');
  const checkout = join(root, 'dependency');
  git(checkout, 'config', 'filter.fixture.clean', 'echo ran > ../../submodule-filter-ran; cat');
  const changed = new Date(Date.now() - 60000); utimesSync(join(checkout, 'file.txt'), changed, changed);
  const { plane } = await squashPlane();
  await assert.rejects(plane.previewIntegration(target), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'submodule-filter-ran')), true);
  unlinkSync(join(directory, 'submodule-filter-ran'));
  await assert.rejects(plane.projects.previewIntegration(target), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'submodule-filter-ran')), false, 'squash-specific status is preflighted');
});
test('squash refuses an external filesystem monitor after ordinary discovery', async () => {
  const { target } = await taskFixture(); const hook = join(directory, 'monitor.sh');
  writeFileSync(hook, '#!/bin/sh\necho ran > ../monitor-ran\nprintf "token\\0"\n'); chmodSync(hook, 0o700);
  git(root, 'config', 'core.fsmonitor', hook); git(root, 'config', 'core.fsmonitorHookVersion', '2');
  const { plane } = await squashPlane();
  await assert.rejects(plane.previewIntegration(target), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'monitor-ran')), true);
  unlinkSync(join(directory, 'monitor-ran'));
  await assert.rejects(plane.projects.previewIntegration(target), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'monitor-ran')), false, 'squash-specific status is preflighted');
});
test('squash allows settled agents in both checkouts, including subdirectories and copy mode, and duplicate confirmations never mutate twice', async () => {
  const { target, request } = await taskFixture(); const { plane, adapter, panes, settle } = await squashPlane();
  const cwd = join(request.path, 'nested'); mkdirSync(cwd);
  panes.push({ ...mockPanes()[1]!, cwd, inMode: true }); await settle(panes[1], 'clear');
  let scans = 0;
  adapter.processes = async session => { scans++; return [{ pid: '100', command: session.agentType }, ...(session.agentType === 'codex' ? [{ pid: '200', command: 'codex-code-mode-host' }] : [])]; };
  const preview = await plane.previewIntegration(target); const input = confirmSquash(preview);
  const result = await plane.integrateWorktree(input); assert.equal(result.status, 'integrated', result.message); assert.ok(scans >= 8);
  const head = git(root, 'rev-parse', 'HEAD');
  assert.deepEqual(await plane.integrateWorktree(input), result); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});
for (const step of ['staging', 'commit'] as const) test(`a writer appearing immediately before ${step} blocks squash and preserves the appropriate owner`, async () => {
  const { target } = await taskFixture(); const { plane, adapter } = await squashPlane();
  const preview = await plane.previewIntegration(target); const input = confirmSquash(preview);
  let scans = 0;
  adapter.processes = async () => [{ pid: '100', command: 'codex' }, ...(++scans >= (step === 'staging' ? 2 : 3) ? [{ pid: '200', command: 'node writer.js' }] : [])];
  const result = await plane.integrateWorktree(input);
  assert.equal(result.status, step === 'staging' ? 'failed' : 'uncertain', result.message);
  assert.equal(git(root, 'rev-parse', 'HEAD'), preview.targetHead);
  assert.equal(!!git(root, 'diff', '--cached', '--name-only'), step === 'commit');
  assert.equal(plane.projects.projectHeld(target.projectId), step !== 'staging');
  const restarted = new ControlPlane(new Controller(config, store, adapter));
  assert.deepEqual(await restarted.integrateWorktree(input), result);
  assert.equal(restarted.projects.projectHeld(target.projectId), step !== 'staging');
});
for (const step of ['staging', 'verification'] as const) test(`native activity during ${step} ${step === 'staging' ? 'blocks mutation' : 'does not undo a verified squash'}`, async () => {
  const { target } = await taskFixture(); const { plane, settle } = await squashPlane();
  const preview = await plane.previewIntegration(target);
  if (step === 'staging') {
    const inspect = plane.projects.previewIntegration.bind(plane.projects); let checks = 0;
    plane.projects.previewIntegration = async input => { const result = await inspect(input); if (++checks === 2) await settle(); return result; };
  } else {
    const verify = plane.projects['integratedExactly'].bind(plane.projects);
    plane.projects['integratedExactly'] = async input => { const result = await verify(input); await settle(); return result; };
  }
  const result = await plane.integrateWorktree(confirmSquash(preview));
  assert.equal(result.status, step === 'staging' ? 'failed' : 'integrated', result.message);
  assert.equal(git(root, 'rev-parse', 'HEAD') === preview.targetHead, step === 'staging');
  assert.equal(plane.projects.projectHeld(target.projectId), false);
});
for (const kind of ['attribute', 'default', 'clean', 'smudge', 'process'] as const) test(`squash preview refuses configured ${kind} commands before they can run`, async () => {
  const { request, target } = await taskFixture();
  const merge = kind === 'attribute' || kind === 'default';
  writeFileSync(join(root, 'app.txt'), 'main changed too\n');
  if (kind !== 'default') writeFileSync(join(root, '.gitattributes'), `app.txt ${merge ? 'merge' : 'filter'}=fixture\n`);
  git(root, 'add', '.'); git(root, 'commit', '-m', 'diverge main');
  const command = merge ? 'echo ran > ../driver-ran; cp %B %A' : `echo ran > ../driver-ran; ${kind === 'process' ? 'exit 1' : 'cat'}`;
  if (kind === 'attribute') {
    // Includes are part of effective config, including a driver selected through attributes.
    const included = join(directory, 'drivers.config');
    writeFileSync(included, `[merge "fixture"]\n\tdriver = ${command}\n`);
    git(root, 'config', 'include.path', included);
  } else if (kind === 'default') {
    // A target-only worktree config and merge.default need no merge attribute at all.
    git(root, 'config', 'extensions.worktreeConfig', 'true');
    git(root, 'config', '--worktree', 'merge.fixture.driver', command);
    git(root, 'config', '--worktree', 'merge.default', 'fixture');
  } else {
    git(root, 'config', `filter.fixture.${kind}`, command);
    git(root, 'config', 'merge.renormalize', 'true');
  }
  const head = git(root, 'rev-parse', 'HEAD'); const taskHead = git(request.path, 'rev-parse', 'HEAD');
  const index = readFileSync((await resolveWorktree(root))!.indexPath);
  let failure: unknown;
  try { await catalog.previewIntegration(target); } catch (error) { failure = error; }
  assert.equal(existsSync(join(directory, 'driver-ran')), false, 'preview executed a configured command');
  assert.equal((failure as { code?: string })?.code, 'INTEGRATION_CONFIG');
  assert.equal(git(root, 'rev-parse', 'HEAD'), head); assert.equal(git(request.path, 'rev-parse', 'HEAD'), taskHead);
  assert.deepEqual(readFileSync((await resolveWorktree(root))!.indexPath), index);
  assert.equal(readFileSync(join(root, 'app.txt'), 'utf8'), 'main changed too\n');
  assert.equal(store.worktreeIntegrations().length, 0);
});
test('squash preview allows unused filter definitions but refuses a filter present only in a merge input tree', async () => {
  const { request, target } = await taskFixture();
  git(root, 'config', 'filter.fixture.clean', 'echo ran > ../driver-ran; cat');
  assert.ok((await catalog.previewIntegration(target)).tree);
  assert.equal(existsSync(join(directory, 'driver-ran')), false);
  // A nested attribute macro in the selected task commit still matters after it is removed from the dirty checkout.
  mkdirSync(join(request.path, 'nested'));
  writeFileSync(join(request.path, '.gitattributes'), '[attr]converted filter=fixture\n');
  writeFileSync(join(request.path, 'nested', '.gitattributes'), '*.txt converted\n');
  writeFileSync(join(request.path, 'nested', 'file.txt'), 'task content\n');
  // Configure the command after committing, so fixture setup never invokes it.
  git(root, 'config', '--unset', 'filter.fixture.clean');
  git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'filtered task file');
  git(request.path, 'rm', '.gitattributes', 'nested/.gitattributes');
  git(root, 'config', 'filter.fixture.clean', 'echo ran > ../driver-ran; cat');
  git(root, 'config', 'merge.renormalize', 'true');
  await assert.rejects(catalog.previewIntegration(target), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'driver-ran')), false);
  assert.equal(existsSync(join(dirname(request.path), 'driver-ran')), false);
});
test('squash preview inspects the attributes of a large checkout instead of failing on a fixed output buffer', async () => {
  const { target } = await taskFixture();
  // More than 2 MiB of tracked path names, which ls-files, ls-tree and check-attr each print in full.
  const deep = join(root, 'd'.repeat(200), 'e'.repeat(200), 'f'.repeat(200));
  mkdirSync(deep, { recursive: true });
  for (let i = 0; i < 3000; i++) writeFileSync(join(deep, `${String(i).padStart(4, '0')}-${'g'.repeat(150)}.txt`), `${i}\n`);
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'many long paths');
  git(root, 'config', 'filter.unused.clean', 'cat'); // an unused definition, as a global Git LFS install adds
  assert.ok((await catalog.previewIntegration(target)).tree);
});
test('squash confirmation rechecks drivers added after preview without creating an operation', async () => {
  const { target } = await taskFixture();
  const preview = await catalog.previewIntegration(target);
  git(root, 'config', 'merge.fixture.driver', 'echo ran > ../driver-ran; cp %B %A');
  git(root, 'config', 'merge.default', 'fixture');
  await assert.rejects(catalog.integrate(confirmSquash(preview), noGuard), { code: 'INTEGRATION_CONFIG' });
  assert.equal(existsSync(join(directory, 'driver-ran')), false);
  assert.equal(store.worktreeIntegrations().length, 0);
  assert.equal(git(root, 'rev-parse', 'HEAD'), preview.targetHead);
});
test('squash integration previews the exact merge result, commits once on the main checkout with normal hooks, and is idempotent', async () => {
  const { request, target } = await taskFixture(); const mainHead = git(root, 'rev-parse', 'HEAD'); const base = mainHead;
  const preview = await catalog.previewIntegration(target);
  assert.equal(preview.targetRef, 'refs/heads/main'); assert.equal(preview.targetHead, mainHead); assert.equal(preview.target.root, root);
  assert.equal(preview.branch, 'feature/finished'); assert.equal(preview.head, git(request.path, 'rev-parse', 'HEAD')); assert.equal(preview.dirty, false);
  assert.equal(preview.mergeBase, base); assert.equal(preview.commitCount, 2); assert.deepEqual(preview.commits.map((c) => c.subject), ['second', 'first']);
  assert.notEqual(preview.tree, git(root, 'rev-parse', 'HEAD^{tree}'));
  assert.match(preview.message, /^Squash feature\/finished\n\nSquash of feature\/finished \([0-9a-f]{7}\.\.[0-9a-f]{7}, 2 commits\)\.\n\n- first\n- second\n$/);
  assert.deepEqual(preview.commands, [`git -C ${root} diff --binary --full-index --no-renames --no-ext-diff --no-textconv --ignore-submodules=none --no-relative --src-prefix=a/ --dst-prefix=b/ ${preview.targetHead} ${preview.tree} -- | git -C ${root} apply --index --binary --whitespace=nowarn`, `git -C ${root} commit -m <message>`]);
  assert.equal(git(root, 'status', '--porcelain'), ''); assert.equal(git(root, 'rev-parse', 'HEAD'), mainHead); // preview touched nothing
  let guards = 0;
  assert.match(preview.consent, /^[0-9a-f]{64}$/); assert.equal((await catalog.previewIntegration(target)).consent, preview.consent); // consent is stable for an unchanged operation
  const confirmed = confirmSquash(preview, 'feat: finished\n\nSquash of feature/finished.\n');
  const result = await catalog.integrate(confirmed, async (t, s) => { guards++; assert.equal(t.root, root); assert.equal(s.root, request.path); });
  assert.equal(result.status, 'integrated', result.message); assert.equal(guards, 3);
  assert.deepEqual({ ...result.input, requestId: preview.requestId, message: preview.message }, { ...preview, confirm: true }); // the record is the re-derived preview with the confirmed message
  const commit = git(root, 'rev-parse', 'HEAD'); assert.equal(result.commit, commit); assert.match(result.message, /use Check removal/);
  assert.equal(git(root, 'rev-parse', 'HEAD^'), mainHead); assert.equal(git(root, 'rev-parse', 'HEAD^{tree}'), preview.tree);
  assert.equal(git(root, 'log', '-1', '--format=%B'), 'feat: finished\n\nSquash of feature/finished.'); assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(root, 'app.txt'), 'utf8'), 'two\n'); assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'added\n');
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), preview.head); assert.equal(git(request.path, 'status', '--porcelain'), ''); // the task worktree is untouched
  const removal = await catalog.previewRemoval(target); assert.equal(removal.integratedBy, 'squash'); assert.equal(removal.integratedCommit, commit);
  assert.deepEqual(await catalog.integrate(confirmed, async () => { throw new Error('must not retry'); }), result); assert.equal(git(root, 'rev-parse', 'HEAD'), commit);
  await assert.rejects(catalog.integrate({ ...confirmed, message: 'other' }, noGuard), /different request/);
  await assert.rejects(catalog.previewIntegration(target), /already integrated.*Check removal/);
});
test('squash integration refuses conflicts, dirty or missing integration checkouts, the main worktree, stale consent, busy guards and read-only hosts', async () => {
  const { request, target, mainId } = await taskFixture();
  writeFileSync(join(root, 'app.txt'), 'main edit\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'conflicting main change');
  await assert.rejects(catalog.previewIntegration(target), /would conflict in app\.txt/);
  git(root, 'reset', '-q', '--hard', 'HEAD~1');
  writeFileSync(join(root, 'dirty.txt'), 'dirty\n'); // not a name any host-global ignore rule is likely to hide
  await assert.rejects(catalog.previewIntegration(target), /modified or untracked files/);
  rmSync(join(root, 'dirty.txt'));
  git(root, 'checkout', '-q', '--detach');
  await assert.rejects(catalog.previewIntegration(target), /No checkout has main checked out/);
  git(root, 'switch', '-q', 'main');
  await assert.rejects(catalog.previewIntegration({ ...target, worktreeId: mainId }), /Only an accessible linked/);
  writeFileSync(join(request.path, 'wip.txt'), 'unfinished\n');
  const preview = await catalog.previewIntegration(target); assert.equal(preview.dirty, true); // reported, not part of the squash
  git(root, 'commit', '--allow-empty', '-m', 'advanced main');
  await assert.rejects(catalog.integrate(confirmSquash(preview), noGuard), /changed/); // a stale consent digest never claims the project
  assert.deepEqual(store.worktreeIntegrations(), []);
  const fresh = confirmSquash(await catalog.previewIntegration(target));
  const busy = await catalog.integrate(fresh, async () => { throw new Error('run owns checkout'); });
  assert.equal(busy.status, 'failed'); assert.match(busy.message, /run owns/);
  await assert.rejects(new ProjectCatalog(store, { ...config, inputEnabled: false }).integrate(fresh, noGuard), /disabled/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), busy.input.targetHead); assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(request.path, 'wip.txt'), 'utf8'), 'unfinished\n');
});
test('a rejecting repository hook leaves the squash uncertain; inspection releases it only after the checkout is restored', async () => {
  const { target } = await taskFixture(); const mainHead = git(root, 'rev-parse', 'HEAD');
  const hooks = join(directory, 'hooks'); mkdirSync(hooks); writeFileSync(join(hooks, 'commit-msg'), '#!/bin/sh\nexit 1\n'); chmodSync(join(hooks, 'commit-msg'), 0o755);
  git(root, 'config', 'core.hooksPath', hooks); // final integration honours the repository's hook policy, unlike handoff commits
  const preview = await catalog.previewIntegration(target);
  const result = await catalog.integrate(confirmSquash(preview), noGuard);
  assert.equal(result.status, 'uncertain'); assert.match(result.message, /rejecting hook/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), mainHead); assert.notEqual(git(root, 'status', '--porcelain'), ''); // the staged squash is left for the human
  assert.throws(() => catalog.assertWorktreeReady(root), /squash integration/);
  assert.equal((await catalog.reconcileIntegration(preview.requestId, noGuard)).status, 'uncertain');
  git(root, 'reset', '-q', '--hard', mainHead);
  assert.equal((await catalog.reconcileIntegration(preview.requestId, noGuard)).status, 'failed');
  git(root, 'config', '--unset', 'core.hooksPath');
  const retry = await catalog.integrate(confirmSquash(await catalog.previewIntegration(target)), noGuard);
  assert.equal(retry.status, 'integrated', retry.message);
});
test('restart or a failed verification keeps a squash uncertain; read-only inspection recognises the actual commit', async () => {
  const { target, projectId } = await taskFixture();
  const interrupted = { ...await catalog.previewIntegration(target), confirm: true as const };
  store.saveWorktreeIntegration({ input: interrupted, status: 'applying', message: 'interrupted', updatedAt: new Date().toISOString(), commit: null });
  catalog = new ProjectCatalog(store, config);
  assert.equal(store.worktreeIntegrations()[0]!.status, 'uncertain');
  await assert.rejects(catalog.create(await input('another')), /owns this project/);
  assert.equal((await catalog.reconcileIntegration(interrupted.requestId, noGuard)).status, 'failed');
  const preview = await catalog.previewIntegration(target);
  const verify = catalog['integratedExactly'].bind(catalog); catalog['integratedExactly'] = async () => null;
  assert.equal((await catalog.integrate(confirmSquash(preview), noGuard)).status, 'uncertain');
  catalog['integratedExactly'] = verify;
  const reconciled = await catalog.reconcileIntegration(preview.requestId, noGuard);
  assert.equal(reconciled.status, 'integrated'); assert.equal(reconciled.commit, git(root, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'rev-parse', 'HEAD^'), preview.targetHead);
  assert.equal((await catalog.discover([], []))[0]!.integrations!.length, 2); assert.equal(projectId, (await catalog.discover([], []))[0]!.id);
});
test('inspection says why it keeps a squash uncertain; Clear hold records the verified commit without gates or Git changes', async () => {
  const { target } = await taskFixture();
  const preview = await catalog.previewIntegration(target);
  const verify = catalog['integratedExactly'].bind(catalog); catalog['integratedExactly'] = async () => null;
  assert.equal((await catalog.integrate(confirmSquash(preview), noGuard)).status, 'uncertain'); catalog['integratedExactly'] = verify;
  const squash = git(root, 'rev-parse', 'HEAD');
  // Later, unrelated work is staged on main: inspection cannot settle the squash and says so, naming the commit it found.
  writeFileSync(join(root, 'later.txt'), 'new work\n'); git(root, 'add', 'later.txt');
  const dirty = await catalog.reconcileIntegration(preview.requestId, noGuard);
  assert.equal(dirty.status, 'uncertain'); assert.match(dirty.message, /1 uncommitted change,/); assert.match(dirty.message, new RegExp(`commit ${squash.slice(0, 12)} is already on main`));
  const writers = await catalog.reconcileIntegration(preview.requestId, async () => { throw new Error('Agents are still working.'); });
  assert.equal(writers.status, 'uncertain'); assert.match(writers.message, /^Inspection kept this squash uncertain: Agents are still working\./);
  assert.throws(() => catalog.assertWorktreeReady(root), /squash integration/);
  await assert.rejects(new ProjectCatalog(store, { ...config, inputEnabled: false }).releaseIntegration(preview.requestId), /disabled/);
  const cleared = await catalog.releaseIntegration(preview.requestId);
  assert.equal(cleared.status, 'integrated'); assert.equal(cleared.commit, squash); assert.match(cleared.message, /^You cleared the hold\./);
  catalog.assertWorktreeReady(root); assert.equal(git(root, 'rev-parse', 'HEAD'), squash); assert.equal(git(root, 'status', '--porcelain'), 'A  later.txt');
  // A settled record stands against a later clear or inspection.
  assert.deepEqual(await catalog.releaseIntegration(preview.requestId), cleared);
  assert.deepEqual(await catalog.reconcileIntegration(preview.requestId, noGuard), cleared);
});
test('Clear hold without the previewed commit releases a squash as failed and leaves its staged squash to the human', async () => {
  const { target } = await taskFixture(); const mainHead = git(root, 'rev-parse', 'HEAD');
  const hooks = join(directory, 'hooks'); mkdirSync(hooks); writeFileSync(join(hooks, 'commit-msg'), '#!/bin/sh\nexit 1\n'); chmodSync(join(hooks, 'commit-msg'), 0o755);
  git(root, 'config', 'core.hooksPath', hooks);
  const preview = await catalog.previewIntegration(target);
  assert.equal((await catalog.integrate(confirmSquash(preview), noGuard)).status, 'uncertain');
  const staged = git(root, 'status', '--porcelain');
  assert.match((await catalog.reconcileIntegration(preview.requestId, noGuard)).message, /staged squash without a commit means the commit step failed/);
  // An inspection racing the clear cannot turn the released record back into an uncertain one.
  let resume!: () => void; const paused = new Promise<void>((resolve) => { resume = resolve; });
  const racing = catalog.reconcileIntegration(preview.requestId, () => paused);
  const cleared = await catalog.releaseIntegration(preview.requestId);
  assert.equal(cleared.status, 'failed'); assert.equal(cleared.commit, null); assert.match(cleared.message, /without a verified squash commit on main/);
  resume(); assert.deepEqual(await racing, cleared);
  assert.equal(git(root, 'rev-parse', 'HEAD'), mainHead); assert.equal(git(root, 'status', '--porcelain'), staged); // nothing in Git changed
  catalog.assertWorktreeReady(root);
});
test('discard previews the work that would be lost, requires the typed branch, archives first, then deletes the worktree and its branch', async () => {
  const { request, target } = await taskFixture(); writeFileSync(join(request.path, 'wip.txt'), 'unfinished\n');
  const preview = await catalog.previewDiscard(target);
  assert.equal(preview.dirty, true); assert.equal(preview.changeCount, 1); assert.equal(preview.unmergedCommits, 2); assert.equal(preview.targetRef, 'refs/heads/main');
  assert.throws(() => parseDiscard({ ...preview, confirmBranch: 'feature/other', confirm: true }), /exact branch name/);
  assert.throws(() => parseDiscard({ ...preview, confirmBranch: preview.branch }), /Confirm/);
  const confirmed = { ...preview, confirmBranch: preview.branch, confirm: true as const };
  let guards = 0; let archived = 0;
  const result = await catalog.discard(confirmed, async () => { guards++; }, async (worktree) => { assert.equal(guards, 2); assert.ok(existsSync(worktree.root)); archived++; return 1; });
  assert.equal(result.status, 'discarded', result.message); assert.equal(archived, 1); assert.match(result.message, /1 handoff commit archived/);
  assert.equal(existsSync(request.path), false); assert.equal(git(root, 'branch', '--list', 'feature/finished'), '');
  assert.equal((await catalog.discover([], []))[0]!.worktrees.length, 1);
  assert.deepEqual(await catalog.discard(confirmed, async () => { throw new Error('must not retry'); }, noArchive), result);
  await assert.rejects(catalog.discard({ ...confirmed, dirty: false }, noGuard, noArchive), /different request/);
});
test('discard refuses stale consent, busy guards, read-only hosts and the main checkout; uncertain results are inspected without retry', async () => {
  const { request, target, mainId } = await taskFixture();
  const preview = await catalog.previewDiscard(target); writeFileSync(join(request.path, 'late.txt'), 'appeared after preview\n');
  const stale = await catalog.discard({ ...preview, confirmBranch: preview.branch, confirm: true }, noGuard, noArchive);
  assert.equal(stale.status, 'failed'); assert.match(stale.message, /changed/); assert.equal(existsSync(request.path), true);
  const fresh = { ...await catalog.previewDiscard(target), confirmBranch: preview.branch, confirm: true as const };
  const busy = await catalog.discard(fresh, async () => { throw new Error('run owns checkout'); }, noArchive);
  assert.equal(busy.status, 'failed'); assert.match(busy.message, /run owns/);
  await assert.rejects(new ProjectCatalog(store, { ...config, inputEnabled: false }).discard(fresh, noGuard, noArchive), /disabled/);
  await assert.rejects(catalog.previewDiscard({ ...target, worktreeId: mainId }), /Only an accessible linked/);
  store.saveWorktreeDiscard({ input: fresh, status: 'applying', message: 'interrupted', updatedAt: new Date().toISOString() });
  catalog = new ProjectCatalog(store, config);
  assert.equal(store.worktreeDiscards().find((op) => op.input.requestId === fresh.requestId)!.status, 'uncertain'); assert.throws(() => catalog.assertWorktreeReady(request.path), /discard/);
  assert.equal((await catalog.reconcileDiscard(fresh.requestId)).status, 'failed'); assert.equal(existsSync(request.path), true);
  const again = { ...await catalog.previewDiscard(target), confirmBranch: preview.branch, confirm: true as const };
  catalog['discardedExactly'] = async () => false;
  const unverified = await catalog.discard(again, noGuard, noArchive); assert.equal(unverified.status, 'uncertain', unverified.message);
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.equal((await catalog.reconcileDiscard(again.requestId)).status, 'discarded');
  assert.equal(existsSync(request.path), false); assert.equal(git(root, 'branch', '--list', 'feature/finished'), '');
});
test('a discard interrupted between worktree removal and branch deletion reports that state, refuses a moved branch, and finishes only on confirmation', async () => {
  const { request, target } = await taskFixture();
  const confirmed = { ...await catalog.previewDiscard(target), confirmBranch: 'feature/finished', confirm: true as const };
  // The backend died after `git worktree remove --force` and before `git branch -D`.
  store.saveWorktreeDiscard({ input: confirmed, status: 'applying', message: 'interrupted', updatedAt: new Date().toISOString() });
  git(root, 'worktree', 'remove', '--force', '--', request.path);
  catalog = new ProjectCatalog(store, config);
  const inspected = await catalog.reconcileDiscard(confirmed.requestId);
  assert.equal(inspected.status, 'uncertain'); assert.equal(inspected.branchRemains, true);
  assert.match(inspected.message, /^The worktree directory is gone, its Git worktree entry is gone and the branch feature\/finished still exists at [0-9a-f]{12}\. Only the branch deletion is left: confirm it below/);
  assert.equal(git(root, 'rev-parse', 'feature/finished'), confirmed.head); // inspection deleted nothing
  assert.throws(() => catalog.assertWorktreeReady(request.path), /discard/);
  await assert.rejects(new ProjectCatalog(store, { ...config, inputEnabled: false }).finishDiscard({ requestId: confirmed.requestId, confirm: true }), /disabled/);
  await assert.rejects(catalog.finishDiscard({ requestId: randomUUID(), confirm: true }), /not found/);
  // A branch that moved is not the deletion that was consented to.
  git(root, 'branch', '-f', 'feature/finished', `${confirmed.head}~1`);
  await assert.rejects(catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true }), /not at the branch-only step/);
  const moved = await catalog.reconcileDiscard(confirmed.requestId);
  assert.equal(moved.status, 'uncertain'); assert.equal(moved.branchRemains, undefined); assert.match(moved.message, /The branch moved from the confirmed [0-9a-f]{12}, so the app will not delete it/);
  git(root, 'branch', '-f', 'feature/finished', confirmed.head);
  assert.equal((await catalog.reconcileDiscard(confirmed.requestId)).branchRemains, true);
  const stored = () => store.worktreeDiscards().find((op) => op.input.requestId === confirmed.requestId)!;
  const evidence = catalog['discardEvidence'].bind(catalog);
  // An inspection that read the uncertain record while a finish then took the applying owner leaves that owner alone.
  catalog['discardEvidence'] = async (op) => { const found = await evidence(op); store.saveWorktreeDiscard({ ...op, status: 'applying', updatedAt: new Date().toISOString() }); return found; };
  assert.equal((await catalog.reconcileDiscard(confirmed.requestId)).status, 'applying'); assert.equal(stored().status, 'applying');
  const restored = { ...stored(), status: 'uncertain' as const, updatedAt: new Date().toISOString() }; store.saveWorktreeDiscard(restored);
  // A finish that lost the owner race after its evidence check records nothing.
  catalog['discardEvidence'] = async (op) => { const found = await evidence(op); store.saveWorktreeDiscard({ ...op, status: 'applying' }); return found; };
  await assert.rejects(catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true }), /already being finished/);
  store.saveWorktreeDiscard(restored); assert.equal(git(root, 'rev-parse', 'feature/finished'), confirmed.head);
  // An inspection whose evidence predates a concurrent finish must not restore the hold over the finished record.
  let interleaved = false;
  catalog['discardEvidence'] = async (op) => { const found = await evidence(op); if (!interleaved) { interleaved = true; await catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true }); } return found; };
  const finished = await catalog.reconcileDiscard(confirmed.requestId); catalog['discardEvidence'] = evidence;
  assert.equal(finished.status, 'discarded', finished.message); assert.equal(finished.branchRemains, undefined); assert.match(finished.message, /branch is deleted after the worktree/);
  assert.deepEqual(stored(), finished); assert.equal(git(root, 'branch', '--list', 'feature/finished'), '');
  assert.deepEqual(await catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true }), finished);
  assert.deepEqual(await catalog.reconcileDiscard(confirmed.requestId), finished);
  assert.doesNotThrow(() => catalog.assertWorktreeReady(request.path));
});
test('discard inspection describes a changed worktree, a stale Git entry and an unverified branch deletion instead of returning the record unchanged', async () => {
  const { request, target } = await taskFixture();
  const confirmed = { ...await catalog.previewDiscard(target), confirmBranch: 'feature/finished', confirm: true as const };
  store.saveWorktreeDiscard({ input: confirmed, status: 'uncertain', message: 'interrupted', updatedAt: new Date().toISOString() });
  writeFileSync(join(request.path, 'late.txt'), 'appeared after the confirmed preview\n');
  const changed = await catalog.reconcileDiscard(confirmed.requestId);
  assert.equal(changed.status, 'uncertain'); assert.match(changed.message, /still present but its files or branch changed since the confirmed preview/); assert.equal(changed.branchRemains, undefined);
  await assert.rejects(catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true }), /not at the branch-only step/);
  assert.equal(existsSync(join(request.path, 'late.txt')), true);
  // Directory deleted by hand while Git still lists the worktree: nothing is pruned or deleted by the app.
  rmSync(request.path, { recursive: true });
  const stale = await catalog.reconcileDiscard(confirmed.requestId);
  assert.equal(stale.status, 'uncertain'); assert.equal(stale.branchRemains, undefined);
  assert.match(stale.message, /^The worktree directory is gone, its Git worktree entry remains and the branch feature\/finished still exists at [0-9a-f]{12}\. Inspect the host by hand \(a stale entry needs `git worktree prune`\)/);
  await assert.rejects(catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true }), /not at the branch-only step/);
  git(root, 'worktree', 'prune');
  assert.equal((await catalog.reconcileDiscard(confirmed.requestId)).branchRemains, true);
  catalog['discardedExactly'] = async () => false;
  const unverified = await catalog.finishDiscard({ requestId: confirmed.requestId, confirm: true });
  assert.equal(unverified.status, 'uncertain'); assert.match(unverified.message, /Branch deletion or its verification is uncertain/); assert.equal(unverified.branchRemains, undefined);
  assert.equal(git(root, 'branch', '--list', 'feature/finished'), '');
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  const settled = await catalog.reconcileDiscard(confirmed.requestId);
  assert.equal(settled.status, 'discarded'); assert.match(settled.message, /Discard verified/);
});
test('integration and discard recheck run ownership at the HTTP control boundary; discard also requires no pane in the checkout', async () => {
  const { request, target } = await taskFixture();
  const { plane, adapter, panes } = await squashPlane();
  assert.equal((await plane.previewIntegration(target)).target.root, root); // settled panes with current process evidence are allowed
  const member = { ...mockSessions()[0]!, repository: root, cwd: root, worktree: await resolveWorktree(root), registrationId: randomUUID() } as ManagedSession;
  const run = plane.workflow.start({ requestId: randomUUID(), agentId: member.id, kind: 'instruction', text: 'fixture', confirmReady: true }, [member], null);
  await assert.rejects(plane.previewIntegration(target), /owns the integration checkout/);
  plane.workflow.takeover(run.runId);
  const preview = await plane.previewIntegration(target);
  const other = { ...mockSessions()[1]!, repository: request.path, cwd: request.path, worktree: await resolveWorktree(request.path), registrationId: randomUUID() } as ManagedSession;
  const owning = plane.workflow.start({ requestId: randomUUID(), agentId: other.id, kind: 'instruction', text: 'fixture', confirmReady: true }, [other], null);
  const blocked = await plane.integrateWorktree(confirmSquash(preview)); assert.equal(blocked.status, 'failed'); assert.match(blocked.message, /owns the task worktree/);
  await assert.rejects(plane.previewDiscard(target), /run or unresolved delivery/);
  plane.workflow.takeover(owning.runId);
  panes[0] = { ...panes[0]!, cwd: request.path };
  await assert.rejects(plane.previewDiscard(target), /tmux pane/);
  adapter.listPanes = async () => [];
  const integrated = await plane.integrateWorktree(confirmSquash(await plane.previewIntegration(target))); assert.equal(integrated.status, 'integrated', integrated.message);
  const discard = await plane.previewDiscard(target); assert.equal(discard.unmergedCommits, 2); // squash does not make the task commits ancestors of main
  const discarded = await plane.discardWorktree({ ...discard, confirmBranch: discard.branch, confirm: true });
  assert.equal(discarded.status, 'discarded', discarded.message); assert.equal(existsSync(request.path), false);
});
test('discard consent binds to the exact dirty content: editing an already dirty file after the preview, even inside the archive step, refuses deletion', async () => {
  const { request, target } = await taskFixture(); writeFileSync(join(request.path, 'wip.txt'), 'unfinished\n');
  const preview = await catalog.previewDiscard(target); assert.equal(preview.changeCount, 1); assert.match(preview.fingerprint, /^[0-9a-f]{64}$/);
  writeFileSync(join(request.path, 'wip.txt'), 'edited after preview\n'); // same file count, different content
  const stale = await catalog.discard({ ...preview, confirmBranch: preview.branch, confirm: true }, noGuard, noArchive);
  assert.equal(stale.status, 'failed'); assert.match(stale.message, /changed/); assert.equal(existsSync(request.path), true);
  const fresh = await catalog.previewDiscard(target); assert.notEqual(fresh.fingerprint, preview.fingerprint); assert.equal(fresh.changeCount, 1);
  const raced = await catalog.discard({ ...fresh, confirmBranch: fresh.branch, confirm: true }, noGuard, async () => { writeFileSync(join(request.path, 'wip.txt'), 'edited during archive\n'); return 0; });
  assert.equal(raced.status, 'failed'); assert.match(raced.message, /after the archive step/);
  assert.equal(existsSync(request.path), true); assert.equal(readFileSync(join(request.path, 'wip.txt'), 'utf8'), 'edited during archive\n'); assert.ok(git(root, 'branch', '--list', 'feature/finished'));
  const current = await catalog.previewDiscard(target);
  assert.equal((await catalog.discard({ ...current, confirmBranch: current.branch, confirm: true }, noGuard, noArchive)).status, 'discarded');
});
test('the store version advances for the new operation owners: unresolved integrations and discards survive reopen, and newer databases are refused', async () => {
  const { target, request } = await taskFixture();
  const integration = { ...await catalog.previewIntegration(target), confirm: true as const };
  store.saveWorktreeIntegration({ input: integration, status: 'uncertain', message: 'fixture', updatedAt: new Date().toISOString(), commit: null });
  const discard = { ...await catalog.previewDiscard(target), confirmBranch: 'feature/finished', confirm: true as const };
  store.saveWorktreeDiscard({ input: discard, status: 'uncertain', message: 'fixture', updatedAt: new Date().toISOString() });
  assert.equal(store.db.pragma('user_version', { simple: true }), STORE_SCHEMA);
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.equal(store.db.pragma('user_version', { simple: true }), STORE_SCHEMA);
  assert.deepEqual(store.worktreeIntegrations().map((op) => [op.input.requestId, op.status]), [[integration.requestId, 'uncertain']]);
  assert.deepEqual(store.worktreeDiscards().map((op) => [op.input.requestId, op.status]), [[discard.requestId, 'uncertain']]);
  assert.throws(() => catalog.assertWorktreeReady(root), /squash integration/); assert.throws(() => catalog.assertWorktreeReady(request.path), /discard/);
  await assert.rejects(catalog.create(await input('another')), /owns this project/);
  store.db.pragma(`user_version = ${STORE_SCHEMA + 1}`); store.close();
  assert.throws(() => new Store(config.dataDir), /Unsupported database version/);
  store = new Store(join(directory, 'fresh-metadata')); // afterEach closes this one
});
test('a long-history preview confirms unedited within the HTTP body limit, and the worst-case accepted message round-trips too', async () => {
  const request = await input('feature/long'); await catalog.create(request);
  for (let i = 0; i < 100; i++) { writeFileSync(join(request.path, 'app.txt'), `${i}\n`); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', `commit ${i}: ${'a fairly ordinary subject line that describes the change'.repeat(2)}`); }
  writeFileSync(join(request.path, 'app.txt'), 'newest\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', `newest: ${'s'.repeat(500)}`);
  const project = (await catalog.discover([await workspace(root)], []))[0]!; const tree = project.worktrees.find((w) => w.path === request.path)!;
  const preview = await catalog.previewIntegration({ projectId: project.id, worktreeId: tree.id });
  assert.equal(preview.commitCount, 101); assert.equal(preview.commits.length, 100); assert.ok(JSON.stringify(preview).length > 16384); // the preview itself is far over the limit
  // The generated default obeys the confirmation budget: the oldest listed subjects first (the list holds the newest 100), cut with a count of what was left out, long subjects shortened.
  assert.ok(messageJsonBytes(preview.message) <= MAX_MESSAGE_JSON_BYTES); assert.match(preview.message, /^Squash feature\/long\n\nSquash of feature\/long \([0-9a-f]{7}\.\.[0-9a-f]{7}, 101 commits\)\.\n\n- commit 1: /);
  assert.match(preview.message, /\n- … and \d+ more commits\n$/); assert.doesNotMatch(preview.message, /s{200}/);
  const body = JSON.stringify(confirmSquash(preview)); assert.ok(Buffer.byteLength(body, 'utf8') <= 16384);
  const parse = (json: string) => jsonBody(new Request('http://127.0.0.1:8787/api/v1/projects/worktrees/integration', { method: 'POST', headers: { 'content-type': 'application/json' }, body: json }));
  const parsed = parseIntegrate(await parse(body)); assert.equal(parsed.message, preview.message);
  const result = await catalog.integrate(parsed, noGuard); assert.equal(result.status, 'integrated', result.message);
  assert.equal(git(root, 'log', '-1', '--format=%B'), preview.message.trimEnd()); assert.equal(result.input.commits.length, 100);
  // Worst case for the serialized form: a message of double quotes doubles when JSON-encoded, and still fits the request bound.
  const other = await input('feature/other'); await catalog.create(other);
  writeFileSync(join(other.path, 'other.txt'), 'x\n'); git(other.path, 'add', '.'); git(other.path, 'commit', '-m', 'other');
  const second = (await catalog.discover([await workspace(root)], []))[0]!; const otherTree = second.worktrees.find((w) => w.path === other.path)!;
  const quotes = '"'.repeat(4095); assert.equal(messageJsonBytes(quotes), MAX_MESSAGE_JSON_BYTES);
  const quoted = await catalog.previewIntegration({ projectId: second.id, worktreeId: otherTree.id });
  const worst = JSON.stringify(confirmSquash(quoted, quotes)); assert.ok(Buffer.byteLength(worst, 'utf8') <= 16384);
  const integrated = await catalog.integrate(parseIntegrate(await parse(worst)), noGuard); assert.equal(integrated.status, 'integrated', integrated.message);
  assert.equal(git(root, 'log', '-1', '--format=%B'), quotes);
  // One more escaped byte, or an oversized plain message, is refused by the same rule the browser shows.
  assert.throws(() => parseIntegrate(confirmSquash(quoted, `${quotes}"`)), /8 KiB/);
  assert.throws(() => parseIntegrate(confirmSquash(quoted, 'x'.repeat(8191))), /8 KiB/); assert.equal(parseIntegrate(confirmSquash(quoted, 'x'.repeat(8190))).message.length, 8190);
  assert.throws(() => parseIntegrate({ ...confirmSquash(quoted), consent: 'nope' }), /consent digest/);
  assert.throws(() => parseIntegrate({ ...confirmSquash(quoted), projectId: 'p'.repeat(201) }), /identifiers/);
  assert.throws(() => parseIntegrate({ ...quoted, message: quoted.message, confirm: true }), /Unknown worktree field/); // the preview echo is no longer a request
});

test('three squash batches resume after the selected endpoint, preserve intervening main edits, survive restart and allow removal only at HEAD', async () => {
  const request = await input('feature/batches'); await catalog.create(request);
  writeFileSync(join(request.path, 'app.txt'), 'first batch\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'first');
  const first = git(request.path, 'rev-parse', 'HEAD');
  writeFileSync(join(request.path, 'second.txt'), 'second batch\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'second');
  const second = git(request.path, 'rev-parse', 'HEAD');
  writeFileSync(join(request.path, 'third.bin'), Buffer.from([0, 255, 128, 1])); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'third');
  const head = git(request.path, 'rev-parse', 'HEAD');
  const project = (await catalog.discover([await workspace(root)], []))[0]!;
  const target = { projectId: project.id, worktreeId: project.worktrees.find((w) => w.path === request.path)!.id };
  const preview = await catalog.previewIntegration({ ...target, through: first.slice(0, 12) });
  assert.equal(preview.through, first); assert.equal(preview.head, head); assert.equal(preview.commitCount, 1); assert.equal(preview.previousCommit, null);
  await assert.rejects(catalog.integrate({ ...confirmSquash(preview), through: second }, noGuard), /changed/);
  assert.equal(store.worktreeIntegrations().length, 0);
  const one = await catalog.integrate(confirmSquash(preview, 'batch one'), noGuard); assert.equal(one.status, 'integrated', one.message);
  assert.equal(readFileSync(join(root, 'app.txt'), 'utf8'), 'first batch\n'); assert.equal(existsSync(join(root, 'second.txt')), false);
  await assert.rejects(catalog.previewRemoval(target), /not an ancestor/);
  await assert.rejects(catalog.previewIntegration({ ...target, through: first }), /already integrated/);
  await assert.rejects(catalog.previewIntegration({ ...target, through: preview.mergeBase }), /after the previous squash batch/);
  assert.deepEqual(await catalog.integrate(confirmSquash(preview, 'batch one'), noGuard), one);
  await assert.rejects(catalog.integrate({ ...confirmSquash(preview, 'batch one'), through: second }, noGuard), /different request/);
  // A later main edit to an earlier batch must survive; replaying the original merge base would conflict here.
  writeFileSync(join(root, 'app.txt'), 'improved on main\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'main improvement');
  const twoPreview = await catalog.previewIntegration({ ...target, through: second });
  assert.equal(twoPreview.mergeBase, first); assert.equal(twoPreview.previousCommit, one.commit); assert.equal(twoPreview.commitCount, 1);
  const two = await catalog.integrate(confirmSquash(twoPreview, 'batch two'), noGuard); assert.equal(two.status, 'integrated', two.message);
  assert.equal(readFileSync(join(root, 'app.txt'), 'utf8'), 'improved on main\n'); assert.equal(existsSync(join(root, 'third.bin')), false);
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  const last = await catalog.previewIntegration(target); assert.equal(last.through, head); assert.equal(last.mergeBase, second); assert.equal(last.commitCount, 1);
  const three = await catalog.integrate(confirmSquash(last, 'batch three'), noGuard); assert.equal(three.status, 'integrated', three.message);
  assert.deepEqual(readFileSync(join(root, 'third.bin')), Buffer.from([0, 255, 128, 1]));
  assert.equal(readFileSync(join(root, 'app.txt'), 'utf8'), 'improved on main\n');
  assert.equal((await catalog.previewRemoval(target)).integratedCommit, three.commit);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), head); assert.equal(git(request.path, 'status', '--porcelain'), '');
  assert.deepEqual(store.worktreeIntegrations().map((op) => op.input.message), ['batch one', 'batch two', 'batch three']);
});
test('batch previews reject foreign endpoints and stale consent, and ignore checkpoints outside current history', async () => {
  const { request, target } = await taskFixture();
  git(root, 'commit', '--allow-empty', '-m', 'main only'); const foreign = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(catalog.previewIntegration({ ...target, through: foreign }), /on this task branch/);
  const first = git(request.path, 'rev-parse', 'HEAD~1');
  const preview = await catalog.previewIntegration({ ...target, through: first });
  git(request.path, 'commit', '--allow-empty', '-m', 'task advanced');
  await assert.rejects(catalog.integrate(confirmSquash(preview), noGuard), /changed/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), foreign); assert.equal(store.worktreeIntegrations().length, 0);
  const fresh = await catalog.previewIntegration({ ...target, through: first });
  const result = await catalog.integrate(confirmSquash(fresh), noGuard); assert.equal(result.status, 'integrated');
  const taskHead = git(request.path, 'rev-parse', 'HEAD');
  git(request.path, 'reset', '--hard', fresh.mergeBase);
  await assert.rejects(catalog.previewIntegration(target), /already integrated/);
  git(request.path, 'reset', '--hard', taskHead);
  git(root, 'reset', '--hard', foreign);
  const reset = await catalog.previewIntegration(target);
  assert.equal(reset.previousCommit, null); assert.equal(reset.mergeBase, fresh.mergeBase);
  assert.equal(git(root, 'status', '--porcelain'), '');
});
for (const action of ['discard', 'remove'] as const) for (const reconcile of [false, true]) test(`${action} retires squash checkpoints before same-path recreation${reconcile ? ' after uncertain-result inspection' : ''}`, async () => {
  const { request, target } = await taskFixture();
  const through = git(request.path, 'rev-parse', action === 'discard' ? 'HEAD~1' : 'HEAD');
  const preview = await catalog.previewIntegration({ ...target, through });
  const integrated = await catalog.integrate(confirmSquash(preview), noGuard); assert.equal(integrated.status, 'integrated');
  if (action === 'discard') {
    const input = await catalog.previewDiscard(target);
    const original = catalog['discardedExactly'].bind(catalog);
    if (reconcile) catalog['discardedExactly'] = async () => false;
    let result = await catalog.discard({ ...input, confirm: true, confirmBranch: input.branch }, noGuard, noArchive);
    if (reconcile) {
      assert.equal(result.status, 'uncertain'); catalog['discardedExactly'] = original;
      result = await catalog.reconcileDiscard(input.requestId);
    }
    assert.equal(result.status, 'discarded');
  } else {
    const input = await catalog.previewRemoval(target);
    const original = catalog['removedExactly'].bind(catalog);
    if (reconcile) catalog['removedExactly'] = async () => false;
    let result = await catalog.remove({ ...input, confirm: true }, noGuard, noArchive);
    if (reconcile) {
      assert.equal(result.status, 'uncertain'); catalog['removedExactly'] = original;
      result = await catalog.reconcileRemoval(input.requestId);
    }
    assert.equal(result.status, 'removed'); git(root, 'branch', '-D', request.branch);
  }
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  const historical = store.worktreeIntegrations()[0]!;
  assert.ok('retired' in historical && historical.retired === true);
  assert.equal(historical.status, 'integrated'); assert.equal(historical.commit, integrated.commit);
  assert.deepEqual(await catalog.integrate(confirmSquash(preview), noGuard), historical); // Retain request dedup and audit history.
  const recreated = await input(request.branch); assert.equal(recreated.path, request.path);
  assert.equal((await catalog.create(recreated)).status, 'ready');
  writeFileSync(join(recreated.path, 'fresh.txt'), 'new task\n'); git(recreated.path, 'add', '.'); git(recreated.path, 'commit', '-m', 'new task');
  const next = await catalog.previewIntegration(target); // Same path-derived worktree ID.
  assert.equal(next.previousCommit, null); assert.equal(next.mergeBase, recreated.sourceHead);
  await assert.rejects(catalog.previewRemoval(target), /not an ancestor/);
  const result = await catalog.integrate(confirmSquash(next), noGuard); assert.equal(result.status, 'integrated', result.message);
  const removal = await catalog.previewRemoval(target); assert.equal(removal.integratedCommit, result.commit);
  assert.equal((await catalog.remove({ ...removal, confirm: true }, noGuard, noArchive)).status, 'removed');
});
for (const mode of ['confirmed', 'manual', 'manual after pruning'] as const) test(`resetting main permits a fresh ${mode} full squash and removal`, async () => {
  const { request, target } = await taskFixture(); const base = git(root, 'rev-parse', 'HEAD');
  const preview = await catalog.previewIntegration({ ...target, through: git(request.path, 'rev-parse', 'HEAD~1') });
  assert.equal((await catalog.integrate(confirmSquash(preview), noGuard)).status, 'integrated');
  git(root, 'reset', '--hard', base);
  if (mode === 'manual after pruning') {
    const old = store.worktreeIntegrations()[0]!.commit!;
    git(root, 'reflog', 'expire', '--expire=now', '--all'); git(root, 'gc', '--prune=now');
    assert.throws(() => git(root, 'cat-file', '-e', old));
  }
  await assert.rejects(catalog.previewRemoval(target), /not an ancestor/);
  const fresh = await catalog.previewIntegration(target);
  assert.equal(fresh.previousCommit, null); assert.equal(fresh.mergeBase, base); assert.equal(fresh.commitCount, 2);
  if (mode !== 'confirmed') { git(root, 'merge', '--squash', request.branch); git(root, 'commit', '-m', 'manual full squash'); }
  else assert.equal((await catalog.integrate(confirmSquash(fresh), noGuard)).status, 'integrated');
  const removal = await catalog.previewRemoval(target);
  assert.equal(removal.integratedCommit, git(root, 'rev-parse', 'HEAD'));
  assert.equal((await catalog.remove({ ...removal, confirm: true }, noGuard, noArchive)).status, 'removed');
});
test('a rejecting hook keeps a partial batch uncertain until the exact staged result is committed and inspected', async () => {
  const { request, target } = await taskFixture(); const first = git(request.path, 'rev-parse', 'HEAD~1');
  const hooks = join(directory, 'hooks'); mkdirSync(hooks); writeFileSync(join(hooks, 'commit-msg'), '#!/bin/sh\nexit 1\n'); chmodSync(join(hooks, 'commit-msg'), 0o755); git(root, 'config', 'core.hooksPath', hooks);
  const preview = await catalog.previewIntegration({ ...target, through: first });
  const result = await catalog.integrate(confirmSquash(preview), noGuard); assert.equal(result.status, 'uncertain');
  assert.throws(() => catalog.assertWorktreeReady(root), /squash integration/);
  git(root, 'commit', '-m', 'manually completed first batch');
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.equal((await catalog.reconcileIntegration(preview.requestId, noGuard)).status, 'integrated');
  const next = await catalog.previewIntegration(target); assert.equal(next.mergeBase, first); assert.equal(next.commitCount, 1);
});
test('staging a batch preserves ignored target files that obstruct its changes', async () => {
  const { target } = await taskFixture();
  git(root, 'config', 'core.excludesFile', join(directory, 'ignore')); writeFileSync(join(directory, 'ignore'), 'new.txt\n');
  writeFileSync(join(root, 'new.txt'), 'local ignored data\n');
  const preview = await catalog.previewIntegration(target);
  const result = await catalog.integrate(confirmSquash(preview), noGuard);
  assert.equal(result.status, 'uncertain');
  assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'local ignored data\n');
  assert.equal(git(root, 'rev-parse', 'HEAD'), preview.targetHead);
});
test('v10 full-branch squash records remain valid batch boundaries after upgrade', async () => {
  const { request, target } = await taskFixture();
  const preview = await catalog.previewIntegration(target);
  const result = await catalog.integrate(confirmSquash(preview), noGuard); assert.equal(result.status, 'integrated');
  const legacy = JSON.parse(JSON.stringify(result)); delete legacy.input.through; delete legacy.input.previousCommit;
  store.saveWorktreeIntegration(legacy); store.db.pragma('user_version = 10'); store.close();
  store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  assert.equal(store.db.pragma('user_version', { simple: true }), STORE_SCHEMA);
  assert.equal((await catalog.previewRemoval(target)).integratedCommit, result.commit);
  writeFileSync(join(request.path, 'later.txt'), 'later batch\n'); git(request.path, 'add', '.'); git(request.path, 'commit', '-m', 'later');
  const next = await catalog.previewIntegration(target);
  assert.equal(next.mergeBase, preview.head); assert.equal(next.previousCommit, result.commit); assert.equal(next.commitCount, 1);
  assert.equal((await catalog.integrate(confirmSquash(next), noGuard)).status, 'integrated');
});
test('inspection settles an uncertain squash from the branch history: a buried expected commit completes it, a tip moved on without it releases the hold, a dirty checkout keeps it', async () => {
  const { request, target } = await taskFixture();
  const preview = await catalog.previewIntegration({ ...target, through: git(request.path, 'rev-parse', 'HEAD~1') });
  const verify = catalog['integratedExactly'].bind(catalog); catalog['integratedExactly'] = async () => null;
  assert.equal((await catalog.integrate(confirmSquash(preview), noGuard)).status, 'uncertain'); catalog['integratedExactly'] = verify;
  const squash = git(root, 'rev-parse', 'HEAD');
  // The human sees the commit landed and keeps working on main; inspection must still find the commit under the later work.
  writeFileSync(join(root, 'later.txt'), 'later main work\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'later main work');
  writeFileSync(join(root, 'scratch-in-progress.txt'), 'not yet\n'); git(root, 'add', '.'); // dirty: nothing is settled yet
  assert.equal((await catalog.reconcileIntegration(preview.requestId, noGuard)).status, 'uncertain');
  git(root, 'reset', '-q', '--hard', 'HEAD');
  const settled = await catalog.reconcileIntegration(preview.requestId, noGuard);
  assert.equal(settled.status, 'integrated'); assert.equal(settled.commit, squash); assert.match(settled.message, /moved on since/);
  const next = await catalog.previewIntegration(target); assert.equal(next.previousCommit, squash); assert.equal(next.mergeBase, preview.through); // the batch boundary is usable
  // A second attempt goes uncertain and the human resolves it another way: reset and integrate the rest by hand as two commits.
  const interrupted = { ...next, requestId: randomUUID(), confirm: true as const };
  store.saveWorktreeIntegration({ input: interrupted, status: 'applying', message: 'interrupted', updatedAt: new Date().toISOString(), commit: null });
  catalog = new ProjectCatalog(store, config); assert.throws(() => catalog.assertWorktreeReady(root), /squash integration/);
  writeFileSync(join(root, 'by-hand.txt'), 'integrated some other way\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'hand-made part one'); git(root, 'commit', '--allow-empty', '-m', 'hand-made part two');
  const released = await catalog.reconcileIntegration(interrupted.requestId, noGuard);
  assert.equal(released.status, 'failed'); assert.match(released.message, new RegExp(`main moved from ${next.targetHead.slice(0, 12)} to ${git(root, 'rev-parse', 'HEAD').slice(0, 12)} without the previewed squash commit`)); assert.equal(released.commit, null);
  catalog.assertWorktreeReady(root); await catalog.create(await input('another')); // the hold is gone
  assert.equal((await catalog.reconcileIntegration(interrupted.requestId, noGuard)).status, 'failed'); // settled records are not re-inspected
  // Removal and the next batch judge the current history on their own evidence; the failed record is not a checkpoint, the verified first batch still is.
  await assert.rejects(catalog.previewRemoval(target), /not an ancestor/);
  const resumed = await catalog.previewIntegration(target); assert.equal(resumed.previousCommit, squash); assert.equal(resumed.mergeBase, preview.through);
});

test('the directory browser lists only immediate folders, bounded and read-only; Git alone classifies the listed directory', async () => {
  const { listDirectory, DIRECTORY_LIMITS } = await import('../src/server/directories.ts');
  const linked = join(directory, 'linked'); git(root, 'worktree', 'add', '-b', 'task', linked);
  mkdirSync(join(directory, '.hidden')); writeFileSync(join(directory, 'file.txt'), 'not a folder');
  symlinkSync(root, join(directory, 'link-to-repo'));
  // A `.git` file does not mean a linked worktree: a separate Git directory is still a main checkout, and a bogus one is nothing.
  execFileSync('git', ['init', '-q', '-b', 'main', `--separate-git-dir=${join(directory, 'sep.git')}`, join(directory, 'separate')]);
  mkdirSync(join(directory, 'fake')); writeFileSync(join(directory, 'fake', '.git'), 'gitdir: /nowhere\n');
  const before = store.db.prepare('SELECT total_changes() AS count').get(); const status = git(root, 'status', '--porcelain');
  const listing = await listDirectory({ path: directory }, 'tmux');
  const names = listing.entries.map((e) => e.name);
  for (const name of ['fake', 'link-to-repo', 'linked', 'repo', 'separate']) assert.ok(names.includes(name), name);
  assert.ok(!names.includes('.hidden') && !names.includes('file.txt')); assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(listing.entries.find((e) => e.name === 'link-to-repo'), { name: 'link-to-repo', path: root, gitCandidate: true, linkedFrom: join(directory, 'link-to-repo') });
  assert.equal(listing.entries.find((e) => e.name === 'fake')!.gitCandidate, true); assert.equal(listing.checkout, null); assert.equal(listing.parent, dirname(directory));
  assert.ok((await listDirectory({ path: directory, hidden: true }, 'tmux')).entries.some((e) => e.name === '.hidden'));
  const main = (await listDirectory({ path: root }, 'tmux')).checkout!;
  assert.deepEqual({ ...main, commonDir: undefined, head: undefined }, { root, commonDir: undefined, kind: 'main', branch: 'main', head: undefined, defaultBranch: null, mainCheckout: null, mainCheckoutNote: null });
  assert.equal((await listDirectory({ path: join(directory, 'separate') }, 'tmux')).checkout!.kind, 'main');
  assert.equal((await listDirectory({ path: join(directory, 'fake') }, 'tmux')).checkout, null);
  const task = (await listDirectory({ path: linked }, 'tmux')).checkout!;
  assert.equal(task.kind, 'linked'); assert.equal(task.branch, 'task'); assert.equal(task.mainCheckout, root); assert.equal(task.commonDir, main.commonDir);
  // The recorded default branch is reported, and a main checkout on another branch says so rather than being assumed on main.
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'); git(root, 'switch', '-q', '-c', 'feature');
  assert.deepEqual((({ branch, defaultBranch }) => ({ branch, defaultBranch }))((await listDirectory({ path: root }, 'tmux')).checkout!), { branch: 'feature', defaultBranch: 'main' });
  git(root, 'switch', '-q', 'main');
  // A linked worktree of a bare repository has no main checkout to offer.
  git(directory, 'clone', '-q', '--bare', root, join(directory, 'bare.git')); git(join(directory, 'bare.git'), 'worktree', 'add', '-q', '-b', 'from-bare', join(directory, 'from-bare'), 'main');
  const bare = (await listDirectory({ path: join(directory, 'from-bare') }, 'tmux')).checkout!;
  assert.equal(bare.kind, 'linked'); assert.equal(bare.mainCheckout, null); assert.match(bare.mainCheckoutNote!, /bare/);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS count').get(), before); assert.deepEqual(store.projects(), []); assert.equal(git(root, 'status', '--porcelain'), status);
  await assert.rejects(listDirectory({ path: join(directory, 'missing') }, 'tmux'), /does not exist or cannot be read/);
  await assert.rejects(listDirectory({ path: join(directory, 'file.txt') }, 'tmux'), /does not exist or cannot be read/);
  await assert.rejects(listDirectory({ path: 'relative/path' }, 'tmux'), /absolute/);
  await assert.rejects(listDirectory({ path: `${directory}/bad\nname` }, 'tmux'), /single-line/);
  await assert.rejects(listDirectory({ path: directory, recursive: true }, 'tmux'), /Unknown/);
  if (process.getuid?.() !== 0) { const locked = join(directory, 'locked'); mkdirSync(locked); chmodSync(locked, 0o000);
    try { await assert.rejects(listDirectory({ path: locked }, 'tmux'), /cannot be read/); } finally { chmodSync(locked, 0o700); } }
  // Enumeration and output are bounded: a large directory returns a sorted page and says more exist.
  const many = join(directory, 'many'); mkdirSync(many); for (let i = 0; i < DIRECTORY_LIMITS.entries + 40; i++) mkdirSync(join(many, `d${String(i).padStart(4, '0')}`));
  const page = await listDirectory({ path: many }, 'tmux');
  assert.equal(page.entries.length, DIRECTORY_LIMITS.entries); assert.equal(page.truncated, true);
});
test('adding the checkout the browser showed refuses a retargeted symlink, a replaced repository or a switched branch', async () => {
  const { listDirectory } = await import('../src/server/directories.ts');
  const other = join(directory, 'other'); mkdirSync(other); git(other, 'init', '-q', '-b', 'main'); writeFileSync(join(other, 'x'), 'x'); git(other, 'add', 'x'); git(other, 'commit', '-q', '-m', 'x');
  const chosen = join(directory, 'chosen'); symlinkSync(root, chosen);
  const shown = (await listDirectory({ path: chosen }, 'tmux')).checkout!;
  const expected = { root: shown.root, commonDir: shown.commonDir, branch: shown.branch };
  unlinkSync(chosen); symlinkSync(other, chosen);
  await assert.rejects(catalog.add({ path: chosen, expected }), /changed since you selected it/);
  git(root, 'switch', '-q', '-c', 'moved');
  await assert.rejects(catalog.add({ path: root, expected }), /changed since you selected it/);
  git(root, 'switch', '-q', 'main');
  await assert.rejects(catalog.add({ path: root, expected: { ...expected, commonDir: join(other, '.git') } }), /changed since you selected it/);
  assert.deepEqual(store.projects(), []);
  const added = await catalog.add({ path: root, expected });
  assert.equal(added.commonDir, shown.commonDir); assert.deepEqual(store.projects().map((p) => p.id), [added.id]);
  // Path-only entry stays compatible for existing callers and deduplicates by the common directory.
  assert.deepEqual(await catalog.add({ path: root }), added);
  await assert.rejects(catalog.add({ path: root, expected: { ...expected, extra: 1 } }), /Unknown/);
});

/** Update from main and branch rename: real Git and SQLite in disposable directories. */
const confirmUpdate = (preview: WorktreeUpdatePreview) => ({ projectId: preview.projectId, worktreeId: preview.worktreeId, requestId: preview.requestId, consent: preview.consent, confirm: true as const });
const excludeLocally = (pattern: string) => writeFileSync(join(root, '.git', 'info', 'exclude'), `${pattern}\n`); // shared by every worktree of the repository
function commitOnMain(file: string, content: string) { writeFileSync(join(root, file), content); git(root, 'add', file); git(root, 'commit', '-qm', `main ${file}`); return git(root, 'rev-parse', 'HEAD'); }
test('update fast-forwards a branch main already contains, keeping its directory and ignored environment', async () => {
  const { request, target } = await taskFixture(); const old = git(request.path, 'rev-parse', 'HEAD');
  git(root, 'merge', '--ff-only', '-q', 'feature/finished'); const main = commitOnMain('later.txt', 'later\n');
  excludeLocally('local.env'); writeFileSync(join(request.path, 'local.env'), 'SECRET_FIXTURE=1\n');
  const marker = join(directory, 'hook-ran');
  for (const hook of ['reference-transaction', 'post-checkout']) { writeFileSync(join(root, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`); chmodSync(join(root, '.git', 'hooks', hook), 0o755); }
  const preview = await catalog.previewUpdate(target);
  assert.deepEqual([preview.boundaryBy, preview.boundary, preview.replay, preview.fastForward, preview.targetHead], ['ancestry', old, [], true, main]);
  const result = await catalog.update(confirmUpdate(preview), noGuard, noArchive);
  assert.equal(result.status, 'updated', result.message); assert.equal(result.commit, main);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), main); assert.equal(git(request.path, 'symbolic-ref', 'HEAD'), 'refs/heads/feature/finished');
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), old);
  assert.equal(readFileSync(join(request.path, 'local.env'), 'utf8'), 'SECRET_FIXTURE=1\n'); assert.equal((await branchState(request.path)).clean, true);
  assert.equal(existsSync(marker), false); // hooks are disabled for the recovery ref and the checkout
  assert.equal(catalog.projectHeld(target.projectId), false);
});
test('update after a full squash moves the branch to main, keeps the old tip and retires the squash boundary', async () => {
  const { request, target } = await taskFixture(); const old = git(request.path, 'rev-parse', 'HEAD');
  assert.equal((await catalog.integrate(confirmSquash(await catalog.previewIntegration(target)), noGuard)).status, 'integrated');
  const preview = await catalog.previewUpdate(target); const main = git(root, 'rev-parse', 'HEAD');
  assert.deepEqual([preview.boundaryBy, preview.boundary, preview.replay.length, preview.fastForward], ['squash', old, 0, false]);
  let archived = 0;
  const result = await catalog.update(confirmUpdate(preview), noGuard, async () => { archived++; return 2; });
  assert.equal(result.status, 'updated', result.message); assert.equal(archived, 1); assert.match(result.message, /2 handoff commits were archived/);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), main); assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), old);
  assert.deepEqual(store.worktreeIntegrations().map((op) => op.retired), [true]);
  await assert.rejects(catalog.previewIntegration(target), /already integrated/); // the next batch starts from the updated baseline
  await assert.rejects(catalog.previewUpdate(target), { code: 'ALREADY_CURRENT' });
});
test('update replays the commits after a squash batch onto main, keeping authors, dates and messages', async () => {
  const { request, target } = await taskFixture();
  const [second, first] = git(request.path, 'rev-list', '-2', 'HEAD').split('\n');
  assert.equal((await catalog.integrate(confirmSquash(await catalog.previewIntegration({ ...target, through: first! })), noGuard)).status, 'integrated');
  const main = commitOnMain('unrelated.txt', 'main work\n');
  writeFileSync(join(request.path, 'third.txt'), 'third\n'); git(request.path, 'add', 'third.txt');
  git(request.path, 'commit', '-qm', 'third task commit\n\nWith a body.', '--author', 'Ann Author <ann@example.invalid>', '--date', '2001-02-03T04:05:06+05:30');
  const third = git(request.path, 'rev-parse', 'HEAD');
  const preview = await catalog.previewUpdate(target);
  assert.deepEqual([preview.boundaryBy, preview.boundary, preview.replay.map((step) => [step.sha, step.subject])], ['squash', first, [[second, 'second'], [third, 'third task commit']]]);
  const result = await catalog.update(confirmUpdate(preview), noGuard, noArchive);
  assert.equal(result.status, 'updated', result.message);
  const [newThird, newSecond] = git(request.path, 'rev-list', '-2', 'HEAD').split('\n');
  assert.equal(git(request.path, 'rev-parse', `${newSecond}^`), main);
  assert.equal(git(request.path, 'log', '-1', '--format=%an|%ae|%ad|%B', '--date=raw', newThird!), git(request.path, 'log', '-1', '--format=%an|%ae|%ad|%B', '--date=raw', third));
  assert.deepEqual(['app.txt', 'new.txt', 'third.txt', 'unrelated.txt'].map((file) => readFileSync(join(request.path, file), 'utf8')), ['two\n', 'added\n', 'third\n', 'main work\n']);
  const next = await catalog.previewIntegration(target); // retired boundary: the next batch covers exactly the replayed commits
  assert.deepEqual([next.mergeBase, next.commitCount, next.previousCommit], [main, 2, null]);
});
test('update rebases an unintegrated branch onto a newer main', async () => {
  const { request, target } = await taskFixture(); const main = commitOnMain('unrelated.txt', 'main work\n');
  const preview = await catalog.previewUpdate(target);
  assert.deepEqual([preview.boundaryBy, preview.replay.length, preview.fastForward], ['base', 2, false]);
  assert.equal((await catalog.update(confirmUpdate(preview), noGuard, noArchive)).status, 'updated');
  assert.equal(git(request.path, 'rev-parse', 'HEAD~2'), main); assert.equal(readFileSync(join(request.path, 'unrelated.txt'), 'utf8'), 'main work\n');
});
test('update refuses conflicts, redundant and merge commits, dirty checkouts, obstructions and published copies without changing anything', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  const unchanged = () => { assert.equal(git(request.path, 'rev-parse', 'HEAD'), head); assert.equal(store.worktreeUpdates().length, 0); };
  commitOnMain('app.txt', 'main disagrees\n');
  await assert.rejects(catalog.previewUpdate(target), (error: { code?: string; message: string }) => error.code === 'REPLAY_CONFLICT' && /app\.txt/.test(error.message)); unchanged();
  git(root, 'reset', '-q', '--hard', 'HEAD~1'); commitOnMain('app.txt', 'one\n'); // main already has the first task commit's change
  await assert.rejects(catalog.previewUpdate(target), { code: 'REPLAY_REDUNDANT' }); unchanged();
  git(root, 'reset', '-q', '--hard', 'HEAD~1'); commitOnMain('unrelated.txt', 'main work\n');
  writeFileSync(join(request.path, 'app.txt'), 'dirty\n'); await assert.rejects(catalog.previewUpdate(target), { code: 'WORKTREE_DIRTY' });
  git(request.path, 'checkout', '-q', '--', 'app.txt');
  git(root, 'update-ref', 'refs/remotes/origin/feature/finished', head);
  await assert.rejects(catalog.previewUpdate(target), { code: 'UPDATE_PUBLISHED' }); git(root, 'update-ref', '-d', 'refs/remotes/origin/feature/finished');
  excludeLocally('unrelated.txt'); writeFileSync(join(request.path, 'unrelated.txt'), 'local copy\n');
  await assert.rejects(catalog.previewUpdate(target), (error: { code?: string; message: string }) => error.code === 'LOCAL_OBSTRUCTION' && /unrelated\.txt/.test(error.message));
  assert.equal(readFileSync(join(request.path, 'unrelated.txt'), 'utf8'), 'local copy\n'); unlinkSync(join(request.path, 'unrelated.txt'));
  git(request.path, 'switch', '-q', '-c', 'side', 'HEAD~1'); writeFileSync(join(request.path, 'side.txt'), 'side\n'); git(request.path, 'add', 'side.txt'); git(request.path, 'commit', '-qm', 'side');
  git(request.path, 'switch', '-q', 'feature/finished'); git(request.path, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  await assert.rejects(catalog.previewUpdate(target), { code: 'REPLAY_MERGE' });
  assert.equal(store.worktreeUpdates().length, 0);
});
test('update refuses a replay whose combined attributes select a configured filter that neither input selects alone', async () => {
  const { request, target } = await taskFixture(); const marker = join(directory, 'filter-ran');
  // The task defines a macro nobody uses; main uses it in a nested file without defining it. Only the replayed tree selects the filter.
  writeFileSync(join(request.path, '.gitattributes'), '[attr]reviewfilter filter=reviewfixture\n'); git(request.path, 'add', '.gitattributes'); git(request.path, 'commit', '-qm', 'define macro');
  mkdirSync(join(root, 'sub')); writeFileSync(join(root, 'sub', '.gitattributes'), 'doc.txt reviewfilter\n'); writeFileSync(join(root, 'sub', 'doc.txt'), 'main doc\n');
  git(root, 'add', 'sub'); git(root, 'commit', '-qm', 'use macro'); const head = git(request.path, 'rev-parse', 'HEAD');
  const preview = await catalog.previewUpdate(target); // no command is configured for the filter yet
  assert.equal(preview.boundaryBy, 'base');
  // Configure the command after the fixture commits, so setup never invokes it.
  git(root, 'config', 'filter.reviewfixture.smudge', `echo ran >> '${marker}'; cat`); git(root, 'config', 'filter.reviewfixture.clean', 'cat');
  await assert.rejects(catalog.previewUpdate(target), { code: 'INTEGRATION_CONFIG' });
  await assert.rejects(catalog.update(confirmUpdate(preview), noGuard, noArchive), { code: 'INTEGRATION_CONFIG' }); // confirmation re-derives the same check
  assert.equal(existsSync(marker), false); assert.equal(git(request.path, 'rev-parse', 'HEAD'), head);
  assert.equal(git(request.path, 'for-each-ref', 'refs/altcli/'), ''); assert.equal(store.worktreeUpdates().length, 0);
});
test('update confirmation refuses stale consent, is idempotent, and keeps an unverified result owned until read-only inspection', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  commitOnMain('unrelated.txt', 'main work\n'); const stale = await catalog.previewUpdate(target); commitOnMain('later.txt', 'later\n');
  await assert.rejects(catalog.update(confirmUpdate(stale), noGuard, noArchive), { code: 'WORKTREE_CHANGED' }); assert.equal(store.worktreeUpdates().length, 0);
  const preview = await catalog.previewUpdate(target);
  const exact = catalog['updatedExactly'].bind(catalog);
  catalog['updatedExactly'] = async (operation: WorktreeUpdate, fresh: boolean) => fresh ? false : exact(operation, fresh);
  const uncertain = await catalog.update(confirmUpdate(preview), noGuard, noArchive);
  assert.equal(uncertain.status, 'uncertain', uncertain.message);
  assert.deepEqual(await catalog.update(confirmUpdate(preview), noGuard, noArchive), uncertain); // a lost response is never replayed
  await assert.rejects(catalog.update({ ...confirmUpdate(preview), consent: 'f'.repeat(64) }, noGuard, noArchive), { code: 'ID_CONFLICT' });
  assert.equal(catalog.projectHeld(target.projectId), true); assert.throws(() => catalog.assertWorktreeReady(request.path), /update or branch rename/);
  assert.equal(store.worktreeChangeHeld(request.path), true);
  catalog = new ProjectCatalog(store, config); // restart keeps the owner; inspection verifies the recorded result
  const inspected = await catalog.reconcileUpdate(preview.requestId, noGuard);
  assert.equal(inspected.status, 'updated', inspected.message); assert.equal(git(request.path, 'rev-parse', 'HEAD~2'), git(root, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), head); assert.equal(catalog.projectHeld(target.projectId), false);
});
test('an update whose checkout is refused after the recovery ref is inspected, released and keeps that ref', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  commitOnMain('unrelated.txt', 'main work\n'); excludeLocally('unrelated.txt');
  const preview = await catalog.previewUpdate(target); let calls = 0;
  // A local file appears after the last check: the guarded checkout refuses to overwrite it.
  const result = await catalog.update(confirmUpdate(preview), async () => { if (++calls === 3) writeFileSync(join(request.path, 'unrelated.txt'), 'appeared\n'); }, noArchive);
  assert.equal(result.status, 'uncertain', result.message); assert.equal(git(request.path, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(request.path, 'unrelated.txt'), 'utf8'), 'appeared\n');
  const inspected = await catalog.reconcileUpdate(preview.requestId, noGuard);
  assert.equal(inspected.status, 'failed', inspected.message); assert.match(inspected.message, /recovery ref .* is kept/);
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), head);
});
const confirmReset = (preview: WorktreeUpdatePreview) => ({ ...confirmUpdate(preview), mode: 'reset' as const });
for (const advanced of [false, true]) test(`reset inspection cannot prove a reset from ancestry already present before it, advanced=${advanced}`, async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  writeFileSync(join(request.path, 'app.txt'), 'unfinished work\n');
  const preview = await catalog.previewUpdate({ ...target, mode: 'reset' });
  const recoveryRef = `refs/altcli/preserved/${preview.requestId}`;
  // Restart after preserving the old tip, before either reset command ran. Main was already an ancestor of HEAD.
  git(root, 'update-ref', recoveryRef, head);
  store.saveWorktreeUpdate({ input: { ...preview, recoveryRef, confirm: true }, status: 'applying', message: 'fixture', updatedAt: new Date().toISOString(), commit: preview.targetHead });
  store.close(); store = new Store(config.dataDir); catalog = new ProjectCatalog(store, config);
  if (advanced) { git(request.path, 'add', 'app.txt'); git(request.path, 'commit', '-qm', 'more task work without reset'); }
  const inspected = await catalog.reconcileUpdate(preview.requestId, noGuard);
  assert.equal(inspected.status, advanced ? 'uncertain' : 'failed', inspected.message);
  assert.equal(catalog.projectHeld(target.projectId), advanced);
  assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'unfinished work\n');
  assert.equal(git(root, 'rev-parse', recoveryRef), head);
});
test('reset inspection does not take a hand merge of main after an interrupted reset for the reset, but verifies a reset that moved on', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD'); const main = commitOnMain('unrelated.txt', 'main work\n');
  const preview = await catalog.previewUpdate({ ...target, mode: 'reset' }); const recoveryRef = `refs/altcli/preserved/${preview.requestId}`;
  assert.equal(preview.lost?.commits, 2); // main was not in the old history, so the candidate's ancestry rule alone does not apply
  git(root, 'update-ref', recoveryRef, head);
  store.saveWorktreeUpdate({ input: { ...preview, recoveryRef, confirm: true }, status: 'uncertain', message: 'fixture', updatedAt: new Date().toISOString(), commit: preview.targetHead });
  git(request.path, 'merge', '-q', '--no-edit', 'main'); // the human merged main by hand instead: the dropped commits are still there
  const merged = await catalog.reconcileUpdate(preview.requestId, noGuard);
  assert.equal(merged.status, 'uncertain', merged.message); assert.equal(catalog.projectHeld(target.projectId), true);
  // Had the reset run, the old tip is gone from the branch; later task work on top of main is still verified from history.
  git(request.path, 'reset', '-q', '--hard', main); writeFileSync(join(request.path, 'later.txt'), 'later\n'); git(request.path, 'add', 'later.txt'); git(request.path, 'commit', '-qm', 'later');
  const verified = await catalog.reconcileUpdate(preview.requestId, noGuard);
  assert.equal(verified.status, 'updated', verified.message); assert.match(verified.message, /has moved on since/);
});
test('reset refuses an ignored obstruction at a restored path that appears during archiving', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  git(request.path, 'rm', '-q', 'new.txt'); excludeLocally('new.txt');
  const preview = await catalog.previewUpdate({ ...target, mode: 'reset' });
  const result = await catalog.update(confirmReset(preview), noGuard, async () => { writeFileSync(join(request.path, 'new.txt'), 'local ignored work\n'); return 0; });
  assert.equal(readFileSync(join(request.path, 'new.txt'), 'utf8'), 'local ignored work\n');
  assert.equal(result.status, 'failed', result.message); assert.match(result.message, /obstruction|restored|changed/i);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), head); assert.equal(git(root, 'for-each-ref', 'refs/altcli/'), '');
});
test('confirmed reset accepts a native turn starting before its final content inspection', async () => {
  const { request, target } = await taskFixture(); const { plane, started } = await squashPlane();
  writeFileSync(join(request.path, 'app.txt'), 'unfinished work\n');
  const preview = await plane.previewUpdate({ ...target, mode: 'reset' });
  const guard = plane['changeGuard'].bind(plane); let calls = 0;
  plane['changeGuard'] = async (...args: Parameters<typeof guard>) => { await guard(...args); if (++calls === 3) await started(); };
  const result = await plane.updateWorktree(confirmReset(preview));
  assert.equal(result.status, 'updated', result.message);
  assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'baseline\n');
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), preview.targetHead);
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), preview.head);
});
for (const mode of ['update', 'rebase', 'reset'] as const)
for (const evidence of ['unknown', 'acknowledged', 'working', 'background', 'unavailable'] as const)
test(`confirmed ${mode} proceeds with ${evidence} agent evidence`, async () => {
  const { request, target } = await taskFixture(); const { plane, adapter, panes, started } = await squashPlane();
  commitOnMain('unrelated.txt', 'main work\n');
  const pane = { ...mockPanes()[1]!, cwd: request.path }; panes.push(pane);
  if (evidence === 'acknowledged') {
    recordManagedPanes(store, (await resolveWorktree(request.path))!, [pane], join(root, '.git'));
    const session = (await plane.state()).sessions.find(s => s.identity.paneId === pane.identity.paneId)!;
    await plane.resetActivity({ agentId: session.id, registrationId: session.registrationId, expectedUpdatedAt: null, confirmReady: true });
  }
  if (evidence === 'working') await started(pane);
  if (evidence === 'background') adapter.processes = async () => [{ pid: '200', command: 'node writer.js' }];
  if (evidence === 'unavailable') adapter.processes = async () => { throw new Error('process evidence unavailable'); };
  const preview = await plane.previewUpdate({ ...target, mode });
  const result = await plane.updateWorktree({ ...confirmUpdate(preview), mode });
  assert.equal(result.status, 'updated', result.message);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), result.commit);
  assert.equal(readFileSync(join(request.path, 'unrelated.txt'), 'utf8'), 'main work\n');
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), preview.head);
});
test('rebase replays every commit since the branch left main, fast-forwards a contained branch, and refuses squashed commits that update skips', async () => {
  const { request, target } = await taskFixture(); const [second, first] = git(request.path, 'rev-list', '-2', 'HEAD').split('\n');
  writeFileSync(join(request.path, 'app.txt'), 'dirty\n');
  await assert.rejects(catalog.previewUpdate({ ...target, mode: 'rebase' }), (error: { code?: string; message: string }) => error.code === 'WORKTREE_DIRTY' && /before rebasing.*Reset to main discards them/.test(error.message));
  git(request.path, 'checkout', '-q', '--', 'app.txt');
  const main = commitOnMain('unrelated.txt', 'main work\n');
  const preview = await catalog.previewUpdate({ ...target, mode: 'rebase' });
  assert.deepEqual([preview.mode, preview.boundaryBy, preview.replay.map((step) => step.sha), preview.equivalent, preview.lost], ['rebase', 'base', [first, second], 'git rebase main', null]);
  const result = await catalog.update({ ...confirmUpdate(preview), mode: 'rebase' }, noGuard, noArchive);
  assert.equal(result.status, 'updated', result.message); assert.match(result.message, /^Rebased feature\/finished by replaying 2 commits onto main/);
  assert.equal(git(request.path, 'rev-parse', 'HEAD~2'), main);
  // After a squash batch, rebase meets a commit main already has and refuses; update knows the squash boundary and skips it.
  assert.equal((await catalog.integrate(confirmSquash(await catalog.previewIntegration({ ...target, through: git(request.path, 'rev-parse', 'HEAD~1') })), noGuard)).status, 'integrated');
  commitOnMain('later.txt', 'later\n');
  await assert.rejects(catalog.previewUpdate({ ...target, mode: 'rebase' }), (error: { code?: string; message: string }) => error.code === 'REPLAY_REDUNDANT' && /Update from main skips commits squashed into main/.test(error.message));
  const update = await catalog.previewUpdate(target);
  assert.deepEqual([update.mode, update.boundaryBy, update.replay.length, update.equivalent], ['update', 'squash', 1, `git rebase --onto main ${git(request.path, 'rev-parse', '--short=12', 'HEAD~1')}`]);
  git(root, 'reset', '-q', '--hard', 'feature/finished'); commitOnMain('forward.txt', 'ahead\n'); // main contains the whole branch: rebase fast-forwards, like git rebase
  const forward = await catalog.previewUpdate({ ...target, mode: 'rebase' });
  assert.deepEqual([forward.boundaryBy, forward.fastForward, forward.replay, forward.equivalent], ['ancestry', true, [], 'git rebase main']);
});
test('reset drops the branch commits and uncommitted tracked changes after one confirmation, keeping untracked and ignored files', async () => {
  const { request, target } = await taskFixture(); const old = git(request.path, 'rev-parse', 'HEAD'); const main = commitOnMain('unrelated.txt', 'main work\n');
  writeFileSync(join(request.path, 'app.txt'), 'edited\n'); writeFileSync(join(request.path, 'staged.txt'), 'staged\n'); git(request.path, 'add', 'staged.txt');
  writeFileSync(join(request.path, 'notes.txt'), 'untracked\n'); excludeLocally('local.env'); writeFileSync(join(request.path, 'local.env'), 'SECRET_FIXTURE=1\n');
  const marker = join(directory, 'hook-ran');
  for (const hook of ['reference-transaction', 'post-checkout']) { writeFileSync(join(root, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`); chmodSync(join(root, '.git', 'hooks', hook), 0o755); }
  await assert.rejects(catalog.previewUpdate({ ...target, mode: 'hard' as 'reset' }), { code: 'INVALID_WORKTREE' });
  const preview = await catalog.previewUpdate({ ...target, mode: 'reset' });
  assert.deepEqual([preview.mode, preview.boundaryBy, preview.replay, preview.fastForward, preview.equivalent], ['reset', 'reset', [], false, 'git reset --hard main']);
  assert.deepEqual([preview.lost?.commits, preview.lost?.recent.map((commit) => commit.subject), preview.lost?.changes, preview.lost?.paths.sort()], [2, ['second', 'first'], 2, ['app.txt', 'staged.txt']]);
  assert.ok(preview.commands.some((command) => command.includes('reset --hard HEAD'))); assert.ok(preview.commands.at(-1)!.includes('checkout --no-overwrite-ignore'));
  await assert.rejects(catalog.update({ ...confirmReset(preview), confirm: false as true }, noGuard, noArchive), { code: 'CONFIRM_REQUIRED' });
  await assert.rejects(catalog.update({ ...confirmReset(preview), confirmBranch: 'feature/finishe' }, noGuard, noArchive), { code: 'CONFIRM_REQUIRED' });
  assert.equal(store.worktreeUpdates().length, 0); assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'edited\n');
  const result = await catalog.update(confirmReset(preview), noGuard, noArchive);
  assert.equal(result.status, 'updated', result.message); assert.match(result.message, /^Reset feature\/finished to main at .*, discarding 2 uncommitted changes\./);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), main); assert.equal(git(request.path, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'baseline\n'); assert.equal(existsSync(join(request.path, 'staged.txt')), false);
  assert.equal(readFileSync(join(request.path, 'notes.txt'), 'utf8'), 'untracked\n'); assert.equal(readFileSync(join(request.path, 'local.env'), 'utf8'), 'SECRET_FIXTURE=1\n');
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), old); // the dropped commits stay reachable
  assert.equal(existsSync(marker), false); // hooks are disabled for the recovery ref, the in-place discard and the checkout
  await assert.rejects(catalog.previewUpdate({ ...target, mode: 'reset' }), { code: 'ALREADY_CURRENT' });
  writeFileSync(join(request.path, 'app.txt'), 'again\n'); // at main, a reset still discards uncommitted changes
  const discard = await catalog.previewUpdate({ ...target, mode: 'reset' });
  assert.deepEqual([discard.lost?.commits, discard.lost?.changes, discard.fastForward], [0, 1, true]);
});
test('reset refuses to overwrite untracked or ignored content, and never discards edits made after its preview', async () => {
  const { request, target } = await taskFixture();
  // The case plain `git reset --hard main` gets wrong: main starts tracking a path that holds an ignored local file.
  excludeLocally('local.json'); writeFileSync(join(request.path, 'local.json'), '{"secret":1}\n');
  writeFileSync(join(root, 'local.json'), '{"from":"main"}\n'); git(root, 'add', '-f', 'local.json'); git(root, 'commit', '-qm', 'main tracks local.json');
  await assert.rejects(catalog.previewUpdate({ ...target, mode: 'reset' }), (error: { code?: string; message: string }) => error.code === 'LOCAL_OBSTRUCTION' && /local\.json/.test(error.message));
  assert.equal(readFileSync(join(request.path, 'local.json'), 'utf8'), '{"secret":1}\n'); unlinkSync(join(request.path, 'local.json'));
  git(request.path, 'rm', '-q', '--cached', 'new.txt'); // still on disk, untracked, where the restored tracked file would go
  await assert.rejects(catalog.previewUpdate({ ...target, mode: 'reset' }), (error: { code?: string; message: string }) => error.code === 'LOCAL_OBSTRUCTION' && /restored: new\.txt/.test(error.message));
  git(request.path, 'add', 'new.txt');
  writeFileSync(join(request.path, 'app.txt'), 'edited\n');
  const preview = await catalog.previewUpdate({ ...target, mode: 'reset' });
  writeFileSync(join(request.path, 'app.txt'), 'edited again\n');
  await assert.rejects(catalog.update(confirmReset(preview), noGuard, noArchive), { code: 'WORKTREE_CHANGED' });
  const fresh = await catalog.previewUpdate({ ...target, mode: 'reset' });
  const result = await catalog.update(confirmReset(fresh), noGuard, async () => { writeFileSync(join(request.path, 'app.txt'), 'during archive\n'); return 0; });
  assert.equal(result.status, 'failed', result.message); assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'during archive\n');
  assert.equal(git(request.path, 'for-each-ref', 'refs/altcli/'), ''); assert.equal(catalog.projectHeld(target.projectId), false);
});
test('a reset whose checkout is refused after discarding changes is inspected and released, keeping the recovery ref', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  commitOnMain('unrelated.txt', 'main work\n'); excludeLocally('unrelated.txt'); writeFileSync(join(request.path, 'app.txt'), 'edited\n');
  const preview = await catalog.previewUpdate({ ...target, mode: 'reset' }); let calls = 0;
  // An ignored file appears after the last check: the in-place discard runs, then the guarded checkout refuses to overwrite it.
  const result = await catalog.update(confirmReset(preview), async () => { if (++calls === 3) writeFileSync(join(request.path, 'unrelated.txt'), 'appeared\n'); }, noArchive);
  assert.equal(result.status, 'uncertain', result.message); assert.match(result.message, /^The reset or its verification is uncertain/);
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), head); assert.equal(readFileSync(join(request.path, 'unrelated.txt'), 'utf8'), 'appeared\n');
  assert.equal(catalog.projectHeld(target.projectId), true);
  const inspected = await catalog.reconcileUpdate(preview.requestId, noGuard);
  assert.equal(inspected.status, 'failed', inspected.message); assert.match(inspected.message, /uncommitted changes were discarded, but the branch did not move.*is kept/);
  assert.equal(git(root, 'rev-parse', `refs/altcli/preserved/${preview.requestId}`), head); assert.equal(catalog.projectHeld(target.projectId), false);
});
test('update and rename accept background work, while controller ownership still blocks them', async () => {
  const { request, target } = await taskFixture(); commitOnMain('unrelated.txt', 'main work\n');
  const { plane, adapter, panes } = await squashPlane();
  const shell = { ...mockPanes()[2]!, cwd: request.path }; panes.push(shell);
  let background = true;
  adapter.foreground = async (session) => session.identity.paneId === shell.identity.paneId ? shell.identity.panePid : '100';
  adapter.processes = async (session) => session.identity.paneId !== shell.identity.paneId ? [{ pid: '100', command: 'codex' }] : background ? [{ pid: '200', command: 'npm' }] : [];
  assert.equal((await plane.previewUpdate(target)).mode, 'update');
  const rename = await plane.previewRename({ ...target, newBranch: 'feature/next' });
  background = false;
  const preview = await plane.previewUpdate(target);
  plane.workflow.store.db.prepare('INSERT INTO workflow_owners(lock_key, run_id) VALUES (?, ?)').run(preview.worktree.indexPath, 'fixture-run');
  await assert.rejects(plane.updateWorktree(confirmUpdate(preview)), { code: 'WORKTREE_BUSY' }); // claimed with the run ledger in one transaction
  await assert.rejects(plane.renameWorktree({ ...rename, confirm: true }), { code: 'WORKTREE_BUSY' });
  plane.workflow.store.db.prepare('DELETE FROM workflow_owners WHERE run_id=?').run('fixture-run');
  assert.equal((await plane.updateWorktree(confirmUpdate(preview))).status, 'updated');
});
test('update refuses hidden index flags, installed hook or skill links and the running host checkout; rename refuses only the flags', async () => {
  const { request, target } = await taskFixture(); commitOnMain('unrelated.txt', 'main work\n');
  git(request.path, 'update-index', '--skip-worktree', 'app.txt'); // the file's local state is hidden from status
  await assert.rejects(catalog.previewUpdate(target), /assume-unchanged or skip-worktree/);
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'feature/next' }), /assume-unchanged or skip-worktree/);
  git(request.path, 'update-index', '--no-skip-worktree', 'app.txt');
  const { plane } = await squashPlane(); const codex = join(directory, 'codex', 'skills'); mkdirSync(codex, { recursive: true });
  symlinkSync(join(request.path, 'skills', 'review-handoff'), join(codex, 'review-handoff'));
  await assert.rejects(plane.previewUpdate(target), (error: { code?: string; message: string }) => error.code === 'WORKTREE_INSTALLED' && /codex\/skills\/review-handoff/.test(error.message));
  assert.equal((await plane.previewRename({ ...target, newBranch: 'feature/next' })).branch, 'feature/finished'); // a rename changes no file a link reads
  unlinkSync(join(codex, 'review-handoff'));
  const cwd = process.cwd(); mkdirSync(join(request.path, 'web'));
  try { process.chdir(join(request.path, 'web')); await assert.rejects(plane.previewUpdate(target), { code: 'WORKTREE_HOST' }); }
  finally { process.chdir(cwd); }
  assert.equal((await plane.previewUpdate(target)).branch, 'feature/finished'); assert.equal(store.worktreeUpdates().length, 0);
});
for (const evidence of ['unknown', 'background', 'unavailable'] as const) test(`confirmed rename proceeds with ${evidence} agent evidence`, async () => {
  const { request, target } = await taskFixture(); const { plane, adapter, panes } = await squashPlane();
  panes.push({ ...mockPanes()[1]!, command: 'codex', cwd: request.path });
  if (evidence === 'background') adapter.processes = async () => [{ pid: '200', command: 'node writer.js' }];
  if (evidence === 'unavailable') adapter.processes = async () => { throw new Error('process evidence unavailable'); };
  writeFileSync(join(request.path, 'app.txt'), 'unfinished work\n');
  const preview = await plane.previewRename({ ...target, newBranch: 'feature/next' });
  const result = await plane.renameWorktree({ ...preview, confirm: true });
  assert.equal(result.status, 'renamed', result.message);
  assert.equal(git(request.path, 'branch', '--show-current'), 'feature/next');
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), preview.head);
  assert.equal(readFileSync(join(request.path, 'app.txt'), 'utf8'), 'unfinished work\n');
});
test('confirmed rename accepts a native turn starting during the final inspection', async () => {
  const { request, target } = await taskFixture(); const { plane, started } = await squashPlane();
  const preview = await plane.previewRename({ ...target, newBranch: 'feature/review-next' });
  const inspect = plane.projects.previewRename.bind(plane.projects); let calls = 0;
  plane.projects.previewRename = async (raw: Parameters<typeof inspect>[0]) => { const result = await inspect(raw); if (++calls === 2) await started(); return result; };
  const result = await plane.renameWorktree({ ...preview, confirm: true });
  assert.equal(calls, 2); assert.equal(result.status, 'renamed', result.message);
  assert.equal(git(request.path, 'branch', '--show-current'), 'feature/review-next'); assert.equal(git(root, 'branch', '--list', 'feature/finished'), '');
  assert.equal(git(request.path, 'rev-parse', 'HEAD'), preview.head);
  assert.equal(plane.projects.projectHeld(target.projectId), false);
});
test('a run cannot start on a worktree whose update is unresolved', async () => {
  const { request, target } = await taskFixture(); commitOnMain('unrelated.txt', 'main work\n');
  const preview = await catalog.previewUpdate(target);
  store.saveWorktreeUpdate({ input: { ...preview, recoveryRef: `refs/altcli/preserved/${preview.requestId}`, confirm: true }, status: 'uncertain', message: 'fixture', updatedAt: new Date().toISOString(), commit: null });
  const workflow = new WorkflowStore(store, join(directory, 'assignments'));
  const session = { ...mockSessions()[0]!, repository: request.path, worktree: await resolveWorktree(request.path), registrationId: randomUUID() } as ManagedSession;
  assert.throws(() => workflow.start({ requestId: randomUUID(), agentId: session.id, kind: 'instruction', text: 'work', confirmReady: true }, [session], null), { code: 'WORKTREE_SETUP_BUSY' });
});
test('rename keeps the directory and uncommitted work and carries the squash boundary to the new name', async () => {
  const { request, target } = await taskFixture(); const [, first] = git(request.path, 'rev-list', '-2', 'HEAD').split('\n');
  const squash = await catalog.integrate(confirmSquash(await catalog.previewIntegration({ ...target, through: first! })), noGuard);
  writeFileSync(join(request.path, 'new.txt'), 'uncommitted edit\n'); writeFileSync(join(request.path, 'notes.txt'), 'untracked\n');
  const status = git(request.path, 'status', '--porcelain');
  const preview = await catalog.previewRename({ ...target, newBranch: 'feature/renamed' });
  assert.deepEqual([preview.branch, preview.dirty, preview.checkpoints], ['feature/finished', true, 1]);
  const result = await catalog.rename({ ...preview, confirm: true }, noGuard);
  assert.equal(result.status, 'renamed', result.message);
  assert.equal(git(request.path, 'symbolic-ref', 'HEAD'), 'refs/heads/feature/renamed'); assert.equal(git(root, 'branch', '--list', 'feature/finished'), '');
  assert.equal(git(request.path, 'status', '--porcelain'), status); assert.equal(readFileSync(join(request.path, 'notes.txt'), 'utf8'), 'untracked\n');
  const next = await catalog.previewIntegration(target); // same worktree identity; the recorded batch still bounds the next one
  assert.deepEqual([next.branch, next.previousCommit, next.mergeBase], ['feature/renamed', squash.commit, first]);
});
test('rename refuses collisions, integration names, published branches and content that changed after preview', async () => {
  const { request, target } = await taskFixture(); const head = git(request.path, 'rev-parse', 'HEAD');
  git(root, 'branch', 'feature/taken'); git(root, 'branch', 'team'); git(root, 'branch', 'Feature/Other');
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'feature/taken' }), /already exists/);
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'main' }), { code: 'INTEGRATION_BRANCH' });
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'team/x' }), { code: 'RENAME_CONFLICT' });
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'feature' }), /already exists|conflicts with the existing branch/); // a/b and a cannot coexist
  // Case-only duplicates collide: Git itself reports one on a case-insensitive disk, the name check on any other.
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'feature/other' }), /already exists|conflicts with the existing branch/);
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'feature/finished' }), { code: 'RENAME_SAME' });
  git(root, 'update-ref', 'refs/remotes/origin/feature/finished', head);
  await assert.rejects(catalog.previewRename({ ...target, newBranch: 'feature/next' }), { code: 'RENAME_PUBLISHED' }); git(root, 'update-ref', '-d', 'refs/remotes/origin/feature/finished');
  const preview = await catalog.previewRename({ ...target, newBranch: 'feature/next' });
  writeFileSync(join(request.path, 'app.txt'), 'edited after preview\n');
  const result = await catalog.rename({ ...preview, confirm: true }, noGuard);
  assert.equal(result.status, 'failed'); assert.match(result.message, /changed/);
  assert.equal(git(request.path, 'symbolic-ref', 'HEAD'), 'refs/heads/feature/finished'); assert.equal(catalog.projectHeld(target.projectId), false);
});
test('an unverified rename stays owned until inspection and is never repeated', async () => {
  const { request, target } = await taskFixture();
  const preview = await catalog.previewRename({ ...target, newBranch: 'feature/next' });
  const exact = catalog['renamedExactly'].bind(catalog); let first = true;
  catalog['renamedExactly'] = async (operation: WorktreeRename) => { if (first) { first = false; return false; } return exact(operation); };
  const result = await catalog.rename({ ...preview, confirm: true }, noGuard);
  assert.equal(result.status, 'uncertain'); assert.deepEqual(await catalog.rename({ ...preview, confirm: true }, noGuard), result);
  assert.equal(catalog.projectHeld(target.projectId), true);
  assert.equal((await catalog.reconcileRename(preview.requestId)).status, 'renamed'); assert.equal(git(request.path, 'symbolic-ref', 'HEAD'), 'refs/heads/feature/next');
});
