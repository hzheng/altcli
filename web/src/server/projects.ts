import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SessionRegistration } from '../contracts/api.ts';
import { FINISH_HOLDING } from '../contracts/projects.ts';
import type { CollaborationPreferences, FinishGit, Project, ProjectRecord, ProjectWorktree, WorktreeCreateInput, WorktreeCreation, WorktreeDiscard, WorktreeDiscardConfirm, WorktreeDiscardFinish, WorktreeDiscardInput, WorktreeDiscardPreview, WorktreeIntegrateInput, WorktreeIntegrateRequest, WorktreeIntegration, WorktreeIntegrationInput, WorktreeIntegrationPreview, WorktreePreview, WorktreePreviewInput, WorktreeRemoval, WorktreeRemovalInput, WorktreeRemovalPreview, WorktreeRemoveInput, WorktreeRename, WorktreeRenameConfirm, WorktreeRenameInput, WorktreeRenamePreview, WorktreeUpdate, WorktreeUpdateConfirm, WorktreeUpdateInput, WorktreeUpdatePreview, WorktreeUpdateRequest } from '../contracts/projects.ts';
import type { Workspace, WorktreeIdentity } from '../contracts/workflow.ts';
import { AppError, messageOf } from '../core/errors.ts';
import { parseCollaborationPreferences, parseDiscard, parseDiscardFinish, parseDiscardPreview, parseIntegrate, parseIntegrationPreview, parseProjectAdd, parseRename, parseRepositorySettings, parseRenamePreview, parseUpdate, parseUpdatePreview, parseWorktreeCreate, parseWorktreePreview, parseRemoval, parseRemovalPreview } from '../core/project-validation.ts';
import { defaultSquashMessage } from '../core/squash-message.ts';
import { branchState, defaultBranch, integrationNames, validateNewBranch } from './commit-handoff.ts';
import { assertGitInspection, gitListing, hasSubmodules } from './git-inspection.ts';
import { spawnPath, type Config } from './config.ts';
import type { Store } from './store.ts';
import { currentBranch, gitEnvironment, resolveWorktree, sameWorktree, worktreeFingerprint } from './worktree.ts';
import { idOf } from './ids.ts';
import { retireCheckout } from './agent-records.ts';
import { pendingSettings } from './upgrade.ts';
import { observationProcess } from './observation.ts';

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
/** What a squash confirmation consents to: every pinned preview field except the per-preview request ID and the editable message. */
const integrationConsent = (preview: Omit<WorktreeIntegrationPreview, 'requestId' | 'message' | 'consent'>) => createHash('sha256').update(JSON.stringify(canonical(preview))).digest('hex');
const contains = (parent: string, path: string) => { const part = relative(parent, path); return !part || (!part.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && part !== '..' && !isAbsolute(part)); };
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
/** Bounded Git calls, with no inherited custom index or worktree. Never expose raw stderr (which may contain remote credentials). */
function git(args: string[]): Promise<string> {
  return observationProcess(() => new Promise((done, fail) => execFile(spawnPath('git'), ['--no-replace-objects', ...args], { encoding: 'utf8', shell: false, timeout: 60000, maxBuffer: 2 * 1024 * 1024, env: gitEnvironment() },
    (error, stdout) => error ? fail(new AppError('PROJECT_GIT', 'Git could not complete the project operation. Inspect the host; nothing will be retried automatically.', 409)) : done(stdout))));
}
/** Like `git`, but exit status 1 is an answer (merge-tree reports conflicts that way), not a failure. */
function gitAnswer(args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((done, fail) => execFile(spawnPath('git'), ['--no-replace-objects', ...args], { encoding: 'utf8', shell: false, timeout: 60000, maxBuffer: 2 * 1024 * 1024, env: gitEnvironment() },
    (error, stdout) => !error ? done({ code: 0, stdout }) : error.code === 1 ? done({ code: 1, stdout }) : fail(new AppError('PROJECT_GIT', 'Git could not complete the project operation. Inspect the host; nothing will be retried automatically.', 409))));
}
/** Git with standard input and environment overrides: replayed commits and create-only ref transactions. */
function gitWith(args: string[], options: { input?: string; env?: Record<string, string> } = {}): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile(spawnPath('git'), ['--no-replace-objects', ...args], { encoding: 'utf8', shell: false, timeout: 60000, maxBuffer: 2 * 1024 * 1024, env: { ...gitEnvironment(), ...options.env } },
      (error, stdout) => error ? fail(new AppError('PROJECT_GIT', 'Git could not complete the project operation. Inspect the host; nothing will be retried automatically.', 409)) : done(stdout));
    child.stdin?.on('error', () => {}); // execFile reports an early exit.
    child.stdin?.end(options.input);
  });
}
const short = (sha: string) => sha.slice(0, 12);
/** A worktree's open app-launched tmux sessions, with their names for the new branch; they follow a confirmed branch rename. */
export type SessionRenames = (worktreeId: string, newBranch: string) => Promise<{ from: string; to: string }[]>;
const SESSION_RENAME = 'tmux rename-session -t ';
/** What an update confirmation consents to: every pinned preview field except the per-preview request ID. */
const updateConsent = (preview: Omit<WorktreeUpdatePreview, 'requestId' | 'consent'>) => createHash('sha256').update(JSON.stringify(canonical(preview))).digest('hex');
/** The Git operation a worktree is in the middle of (a stopped merge, rebase, cherry-pick, revert or bisect), or null. */
async function operationInProgress(path: string): Promise<string | null> {
  for (const [name, label] of [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['sequencer', 'cherry-pick or revert'], ['BISECT_LOG', 'bisect']] as const) {
    const location = (await git(['-C', path, 'rev-parse', '--git-path', name])).trim();
    if (await exists(isAbsolute(location) ? location : join(path, location))) return label;
  }
  return null;
}
/** Tracked changes, staged and unstaged, that a reset discards. Untracked files are not listed: they stay. */
async function trackedChanges(path: string): Promise<{ code: string; path: string; original: string | null }[]> {
  const entries = (await gitListing(path, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=none'])).split('\0');
  const changes: { code: string; path: string; original: string | null }[] = [];
  // In -z format a rename or copy is the destination first, then its source as a separate entry.
  for (let i = 0; i < entries.length - 1; i++) { const entry = entries[i]!; const code = entry.slice(0, 2); changes.push({ code, path: entry.slice(3), original: /[RC]/.test(code) ? entries[++i]! : null }); }
  return changes;
}
/** Where else this branch lives: its configured upstream or a remote-tracking copy of the same name. Null when it is only local. */
async function publishedCopy(path: string, branch: string): Promise<string | null> {
  const upstream = (await gitAnswer(['-C', path, 'config', '--get', `branch.${branch}.remote`])).stdout.trim();
  if (upstream) return `its upstream on ${upstream}`;
  const refs = (await git(['-C', path, 'for-each-ref', '--format=%(refname)', 'refs/remotes/'])).split('\n').filter(Boolean);
  const copy = refs.find((ref) => ref.split('/').slice(3).join('/') === branch);
  return copy ? copy.replace('refs/remotes/', '') : null;
}
const treeDiff = (from: string, to: string) => ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', from, to, '--'];
/** Stream the already merged tree into the real index without buffering binary patches or overwriting ignored local files.
 * Both children are awaited; no shell, temporary index, branch movement or background mutation is involved. */
async function stageIntegrationTree(path: string, from: string, to: string): Promise<void> {
  const options = { shell: false as const, timeout: 60000, env: gitEnvironment() };
  const diff = spawn(spawnPath('git'), ['--no-replace-objects', '-C', path, ...treeDiff(from, to)], { ...options, stdio: ['ignore', 'pipe', 'ignore'] });
  const apply = spawn(spawnPath('git'), ['--no-replace-objects', '-C', path, 'apply', '--index', '--binary', '--whitespace=nowarn'], { ...options, stdio: ['pipe', 'ignore', 'ignore'] });
  apply.stdin.on('error', () => { diff.kill(); });
  diff.stdout.pipe(apply.stdin);
  const outcomes = await Promise.all([diff, apply].map((child) => new Promise<boolean>((resolve) => {
    let failed = false;
    const other = child === diff ? apply : diff;
    child.once('error', () => { failed = true; other.kill(); });
    child.once('close', (code) => { if (code !== 0) other.kill(); resolve(!failed && code === 0); });
  })));
  if (outcomes.some((ok) => !ok)) throw new AppError('INTEGRATION_APPLY', 'The previewed changes could not be staged. Inspect the integration checkout, including ignored files that may obstruct the batch.', 409);
}
export async function commonGitDir(root: string): Promise<string> {
  const path = (await git(['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd();
  if (!isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path)) throw new AppError('PROJECT_IDENTITY', 'Git returned an ambiguous common directory.', 409);
  return realpath(path);
}
/** -z avoids quoted paths, spaces and locale-dependent human output. Bare repositories are not runnable checkouts. */
async function worktrees(project: ProjectRecord): Promise<ProjectWorktree[]> {
  const output = await git(['--git-dir', project.commonDir, 'worktree', 'list', '--porcelain', '-z']);
  const entries: Record<string, string>[] = []; let entry: Record<string, string> = {};
  for (const field of output.split('\0')) {
    if (!field) { if (entry.worktree) entries.push(entry); entry = {}; continue; }
    const space = field.indexOf(' '); entry[space < 0 ? field : field.slice(0, space)] = space < 0 ? '' : field.slice(space + 1);
  }
  return Promise.all(entries.filter((row) => !('bare' in row)).map(async (row) => {
    const path = row.worktree!;
    let identity = null; let error: string | null = null;
    try {
      if (!isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('ambiguous path');
      identity = await resolveWorktree(path);
      if (!identity || await commonGitDir(path) !== project.commonDir) throw new Error('changed identity');
    } catch { identity = null; error = 'Worktree is missing, inaccessible, or no longer belongs to this project. Recheck after inspecting the host.'; }
    return { id: idOf('worktree', identity ? [project.id, identity.gitDir, identity.indexPath] : [project.id, path]),
      path: identity?.root ?? path, branch: row.branch?.startsWith('refs/heads/') ? row.branch.slice(11) : null,
      head: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.HEAD ?? '') && !/^0+$/.test(row.HEAD!) ? row.HEAD! : null,
      main: identity?.gitDir === project.commonDir, identity, error };
  }));
}
/** Resolve a not-yet-created path without following dangling symlinks. */
async function futurePath(path: string): Promise<string> {
  if (await exists(path)) return realpath(path);
  const parent = dirname(path);
  if (parent === path) throw new AppError('WORKTREE_PATH', 'The task-worktree parent is inaccessible.', 409);
  return join(await futurePath(parent), basename(path));
}

/** A checkout under the task-worktree root sits at `<root>/<repository>/<branch>`, so the repository directory names the project, not the branch directory. */
function projectName(commonDir: string, taskRoot: string | null): string {
  const root = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  if (taskRoot && root !== taskRoot && contains(taskRoot, root)) {
    const repository = relative(taskRoot, root).split(process.platform === 'win32' ? /[\\/]/ : '/')[0]!;
    if (repository) return repository;
  }
  return basename(root).replace(/\.git$/, '');
}

/** Read-only inventory plus one explicit, durable setup operation. Never changes run ownership or terminal state. */
export class ProjectCatalog {
  private readonly known = new Map<string, ProjectRecord>();
  private views: Project[] = [];
  private readonly store: Store;
  private readonly config: Config;
  constructor(store: Store, config: Config) {
    this.store = store; this.config = config;
    for (const project of store.projects()) this.known.set(project.id, project);
    for (const operation of store.worktreeRemovals().filter((op) => op.status === 'applying')) this.removalFinish(operation, 'uncertain', 'Backend restarted during removal. Inspect its result; nothing is retried.');
    for (const operation of store.worktreeIntegrations().filter((op) => op.status === 'applying')) this.integrationFinish(operation, 'uncertain', 'Backend restarted during squash integration. Inspect the integration checkout; nothing is retried.');
    for (const operation of store.worktreeDiscards().filter((op) => op.status === 'applying')) this.discardFinish(operation, 'uncertain', 'Backend restarted during discard. Inspect its result; nothing is retried.');
    for (const operation of store.worktreeCreations().filter((op) => op.status === 'applying')) this.finish(operation, 'uncertain', 'Backend restarted during worktree creation. Inspect and reconcile; do not retry.');
    for (const operation of store.worktreeUpdates().filter((op) => op.status === 'applying')) this.updateFinish(operation, 'uncertain', 'Backend restarted during the update. Inspect its result; nothing is retried.');
    for (const operation of store.worktreeRenames().filter((op) => op.status === 'applying')) this.renameFinish(operation, 'uncertain', 'Backend restarted during the branch rename. Inspect its result; nothing is retried.');
  }
  /** Explicit path entry is metadata only: no shell, tmux server creation or Git mutation. With `expected` (what the directory
   * browser showed), the path is inspected again and a changed checkout, repository or branch refuses instead of adding another. */
  async add(value: unknown): Promise<ProjectRecord> {
    if(!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled project changes.', 403);
    const { path, expected } = parseProjectAdd(value);
    if (!isAbsolute(path)) throw new AppError('PROJECT_PATH', 'Enter an absolute repository directory.');
    let root: string, commonDir: string, branch: string | null;
    if (this.config.mode === 'mock') {
      if (!/^\/demo\/[A-Za-z0-9_-]+$/.test(path)) throw new AppError('MOCK_PROJECT', 'Mock repository paths use /demo/name. No real directory is inspected.');
      root = path; commonDir = `${path}/.git`; branch = 'main';
    } else {
      const identity = await resolveWorktree(await realpath(path)).catch(() => null);
      if (!identity) throw new AppError('PROJECT_PATH', 'Choose an accessible, non-bare Git checkout.', 409);
      root = identity.root; commonDir = await commonGitDir(root); branch = expected ? await currentBranch(root) : null;
      const metadata = await futurePath(this.config.dataDir);
      if (contains(root, metadata) || contains(metadata, root) || contains(commonDir, metadata) || contains(metadata, commonDir)) throw new AppError('PROJECT_PATH', 'Controller metadata and projects must not overlap.', 409);
    }
    if (expected && (expected.root !== root || expected.commonDir !== commonDir || expected.branch !== branch))
      throw new AppError('PROJECT_CHANGED', 'The chosen checkout changed since you selected it (its directory, repository or branch). Select it again before adding.', 409);
    const id = idOf('project', commonDir); const existing = this.known.get(id);
    if (existing) return this.persist(id);
    const name = projectName(commonDir, await this.taskRoot());
    const slug = name.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60) || 'project';
    this.known.set(id, { id, commonDir, name, directoryName: [...this.known.values()].some(p => p.directoryName.toLowerCase() === slug.toLowerCase()) ? `${slug}-${id.slice(-8)}` : slug });
    return this.persist(id);
  }
  /** Saves a known project as a registered repository. One persisted for the first time awaits the owner's confirmation of its
   * base checkout and integration branch (ADR-0024); saved choices are kept. Synchronous, so callers can use it in a transaction. */
  persist(projectId: string): ProjectRecord {
    const known = this.record(projectId);
    const record = known.settings ? known : { ...known, settings: pendingSettings() };
    this.store.saveProject(record); this.known.set(projectId, record); return record;
  }
  /** Explicit confirmation of a repository's base checkout, local integration branch and default agents. Metadata only: no Git,
   * tmux or checkout change. The base may be any non-bare checkout of this repository on any branch; it is not app-owned. */
  async configure(value: unknown): Promise<ProjectRecord> {
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled project changes.', 403);
    const input = parseRepositorySettings(value);
    const project = this.record(input.projectId);
    if (!isAbsolute(input.basePath)) throw new AppError('PROJECT_PATH', 'Enter the base checkout as an absolute directory.');
    let identity: WorktreeIdentity, branch: string | null;
    if (this.config.mode === 'mock') {
      if (input.basePath !== dirname(project.commonDir) || input.integrationBranch !== 'main') throw new AppError('MOCK_PROJECT', 'A simulated repository uses its /demo directory and main. No real checkout is inspected.');
      identity = { root: input.basePath, gitDir: project.commonDir, indexPath: join(project.commonDir, 'index') }; branch = 'main';
    } else {
      const found = await resolveWorktree(await realpath(input.basePath)).catch(() => null);
      if (!found || await commonGitDir(found.root).catch(() => null) !== project.commonDir) throw new AppError('PROJECT_PATH', 'Choose an accessible, non-bare checkout of this repository.', 409);
      identity = found; branch = await currentBranch(found.root);
      const ref = await gitAnswer(['--git-dir', project.commonDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${input.integrationBranch}^{commit}`]);
      if (ref.code !== 0 || !ref.stdout.trim()) throw new AppError('INTEGRATION_BRANCH', `${input.integrationBranch} is not a local branch with a commit in this repository. Nothing is fetched or created.`, 409);
    }
    if (input.expected && (input.expected.root !== identity.root || input.expected.commonDir !== project.commonDir || input.expected.branch !== branch))
      throw new AppError('PROJECT_CHANGED', 'The base checkout changed since you selected it (its directory, repository or branch). Select it again.', 409);
    const profiles = (this.store.db.prepare('SELECT value FROM launch_profiles').all() as { value: string }[]).map((row) => JSON.parse(row.value) as { id: string; enabled: boolean });
    if (input.launchDefaults.some((d) => !profiles.some((p) => p.id === d.profileId && p.enabled))) throw new AppError('PROFILE_CHANGED', 'A default agent profile is missing or disabled. Choose enabled profiles.', 409);
    return this.store.db.transaction(() => {
      const current = this.known.get(input.projectId)?.settings;
      if ((current?.revision ?? 0) !== input.expectedRevision) throw new AppError('PROJECT_CHANGED', 'These repository settings changed meanwhile. Reload them before saving.', 409);
      if (this.projectHeld(input.projectId)) throw new AppError('PROJECT_SETUP_BUSY', 'A setup, launch or Finish branch operation owns this repository. Inspect it before changing its settings.', 409);
      const record: ProjectRecord = { ...this.record(input.projectId), settings: { revision: input.expectedRevision + 1, confirmation: 'confirmed',
        base: { path: identity.root, identity }, integrationBranch: input.integrationBranch, launchDefaults: input.launchDefaults, confirmedAt: new Date().toISOString() } };
      this.store.saveProject(record); this.known.set(input.projectId, record); return record;
    }).immediate();
  }
  /** Defaults for a project's next Plan and Implementation runs. Compare-and-set on the revision the editor showed. Saving never changes
   * a run, which keeps the values its start carried, and touches no Git, tmux or setup state. */
  savePreferences(value: unknown): CollaborationPreferences {
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled project changes.', 403);
    const input = parseCollaborationPreferences(value);
    if (!this.known.has(input.projectId)) throw new AppError('PROJECT_CHANGED', 'This project is no longer known. Recheck it.', 409);
    return this.store.db.transaction(() => {
      if ((this.store.collaborationPreferences(input.projectId)?.revision ?? 0) !== input.expectedRevision)
        throw new AppError('PREFERENCES_CHANGED', 'Collaboration settings changed in another window. The saved values are shown; change them again if needed.', 409);
      const saved: CollaborationPreferences = { projectId: input.projectId, revision: input.expectedRevision + 1, plan: input.plan, implementation: input.implementation, updatedAt: new Date().toISOString() };
      this.store.saveCollaborationPreferences(saved); return saved;
    }).immediate();
  }
  record(projectId: string): ProjectRecord {
    const project = this.known.get(projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck the project before launching.', 409);
    return project;
  }
  async launchWorktree(projectId: string, worktreeId: string): Promise<ProjectWorktree> {
    const project = this.record(projectId);
    const trees = this.config.mode === 'mock' ? this.views.find(p => p.id === projectId)?.worktrees ?? [] : await worktrees(project);
    const tree = trees.find(t => t.id === worktreeId);
    if (!tree?.identity || tree.error || !tree.head) throw new AppError('WORKTREE_CHANGED', 'Choose an accessible checkout with an initial commit.', 409);
    this.assertWorktreeReady(tree.path, true); return tree;
  }
  async discover(live: Workspace[], sessions: SessionRegistration[]): Promise<Project[]> {
    const roots = [...new Set([...live.map((w) => w.worktree.root), ...sessions.map((s) => s.repository)])].sort();
    let taskRoot: string | null = null;
    try { taskRoot = await this.taskRoot(); } catch { /* An unreadable task root only costs the repository-directory naming below. */ }
    for (const root of roots) {
      try {
        const commonDir = this.config.mode === 'mock' ? `${root}/.git` : await commonGitDir(root);
        const id = idOf('project', commonDir);
        const known = this.known.get(id);
        const name = projectName(commonDir, taskRoot);
        if (known?.name === name) continue;
        const slug = name.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project';
        const collision = [...this.known.values()].some((p) => p.id !== id && p.directoryName.toLowerCase() === slug.toLowerCase());
        // A registered repository keeps its saved settings when its displayed name is refreshed.
        this.known.set(id, { ...known, id, commonDir, name, directoryName: collision ? `${slug}-${id.slice(-8)}` : slug });
      } catch { /* Live discovery already carries diagnostics. Saved projects below remain visible when unavailable. */ }
    }
    this.views = await Promise.all([...this.known.values()].map(async (project) => {
      let trees: ProjectWorktree[] = []; let error: string | null = null; const preferences = this.store.collaborationPreferences(project.id);
      try {
        trees = this.config.mode === 'mock' ? live.filter((w) => `${w.worktree.root}/.git` === project.commonDir)
          .filter((w, index, all) => all.findIndex((candidate) => candidate.worktree.root === w.worktree.root) === index)
          .map((w) => ({ id: idOf('worktree', [project.id, w.worktree.gitDir, w.worktree.indexPath]), path: w.worktree.root,
            identity: w.worktree, branch: w.branch, head: w.git?.head ?? 'a'.repeat(40), main: true, error: null })) : await worktrees(project);
        if (this.config.mode === 'mock' && !trees.length) {
          const root = dirname(project.commonDir), identity = { root, gitDir: project.commonDir, indexPath: join(project.commonDir, 'index') };
          trees = [{ id: idOf('worktree', [project.id, identity.gitDir, identity.indexPath]), path: root, identity, branch: 'main', head: 'a'.repeat(40), main: true, error: null }];
        }
      } catch { error = 'Project Git metadata is unavailable. Its saved identity has been kept; inspect the host and Recheck.'; }
      return { ...project, worktrees: trees, error, removals: this.store.worktreeRemovals().filter((op) => op.input.projectId === project.id), creations: this.store.worktreeCreations().filter((op) => op.input.projectId === project.id),
        integrations: this.store.worktreeIntegrations().filter((op) => op.input.projectId === project.id), discards: this.store.worktreeDiscards().filter((op) => op.input.projectId === project.id),
        finishes: this.store.taskFinishes().filter((op) => op.preview.projectId === project.id),
        updates: this.store.worktreeUpdates().filter((op) => op.input.projectId === project.id), renames: this.store.worktreeRenames().filter((op) => op.input.projectId === project.id),
        workspaces: this.store.managedWorkspaces().filter((workspace) => workspace.projectId === project.id),
        ...(preferences ? { preferences } : {}) };
    }));
    return this.views;
  }
  /** Called only by deliberate configuration edits / Start. Merely opening a page writes nothing. */
  remember(root: string): void {
    const project = this.views.find((p) => p.worktrees.some((w) => w.path === root));
    if (project) this.persist(project.id);
  }
  private pendingLaunch(projectId?: string, root?: string): boolean {
    const batches = (this.store.db.prepare('SELECT value FROM launches WHERE id IN (SELECT launch_id FROM launch_reservations)').all() as {value:string}[]).map(r => JSON.parse(r.value) as import('../contracts/launches.ts').LaunchBatch);
    return batches.some(b=>b.items.some(i=>(!projectId || i.projectId===projectId) && (!root || i.worktree.root===root)));
  }
  assertWorktreeReady(root: string, ignoreLaunch = false): void {
    if(!ignoreLaunch && this.pendingLaunch(undefined,root)) throw new AppError('LAUNCH_BUSY','An unresolved launch owns this checkout. Inspect it in Projects.',409);
    if (this.store.worktreeRemovals().some((op) => op.input.worktree.root === root && ['applying', 'uncertain'].includes(op.status))) throw new AppError('WORKTREE_SETUP_BUSY', 'This worktree removal is applying or uncertain. Inspect its result in Projects before using it.', 409);
    if (this.store.worktreeDiscards().some((op) => op.input.worktree.root === root && ['applying', 'uncertain'].includes(op.status))) throw new AppError('WORKTREE_SETUP_BUSY', 'This worktree discard is applying or uncertain. Inspect its result in Projects before using it.', 409);
    if (this.store.worktreeIntegrations().some((op) => (op.input.target.root === root || op.input.worktree.root === root) && ['applying', 'uncertain'].includes(op.status))) throw new AppError('WORKTREE_SETUP_BUSY', 'A squash integration involving this checkout is applying or uncertain. Inspect its result in Projects before using it.', 409);
    if (this.store.worktreeCreations().some((op) => op.input.path === root && ['applying', 'uncertain'].includes(op.status))) throw new AppError('WORKTREE_SETUP_BUSY', 'This worktree creation is still applying or uncertain. Inspect and reconcile it in Projects before binding agents or starting work.', 409);
    if (this.store.taskFinishes().some((op) => op.preview.worktree.root === root && FINISH_HOLDING.includes(op.status))) throw new AppError('WORKTREE_SETUP_BUSY', 'Finish branch owns this worktree. Inspect or complete it in Projects before starting or resuming work here.', 409);
    if (this.store.worktreeChangeHeld(root)) throw new AppError('WORKTREE_SETUP_BUSY', 'A worktree update or branch rename is applying or uncertain. Inspect its result in Projects before using this worktree.', 409);
  }
  private async source(input: WorktreePreviewInput) {
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes cannot create real Git worktrees.', 409);
    const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'This project is no longer known. Recheck.', 409);
    const source = (await worktrees(project)).find((w) => w.id === input.sourceWorktreeId);
    if (!source?.identity || source.error || !source.head) throw new AppError('WORKTREE_CHANGED', 'Choose an accessible worktree with an initial commit.', 409);
    return { project, source };
  }
  /** The resolved host root for task checkouts. */
  private async taskRoot(): Promise<string> {
    const configured = this.config.worktreeDir ?? join(homedir(), '.altcli');
    if (!isAbsolute(configured)) throw new AppError('WORKTREE_PATH', 'The host task-worktree root must be absolute.', 409);
    return futurePath(configured);
  }
  private async destination(project: ProjectRecord, branch: string): Promise<string> {
    const base = await this.taskRoot();
    const path = join(base, project.directoryName, ...branch.split('/'));
    if (!contains(base, path) || path === base) throw new AppError('WORKTREE_PATH', 'The destination must stay under the task-worktree directory.', 409);
    let parent = path;
    while (parent !== base) {
      if (await exists(parent)) {
        const info = await lstat(parent);
        if (info.isSymbolicLink() || (parent !== path && !info.isDirectory())) throw new AppError('WORKTREE_PATH', 'A destination component is a symlink or not a directory. Choose another branch/path.', 409);
      }
      parent = dirname(parent);
    }
    const metadata = await futurePath(this.config.dataDir);
    if (contains(metadata, path) || contains(path, metadata) || this.views.some((p) => p.worktrees.some((w) => contains(w.path, path) || contains(path, w.path)))) throw new AppError('WORKTREE_PATH', 'The destination overlaps an existing checkout or controller metadata.', 409);
    return path;
  }
  async preview(raw: WorktreePreviewInput): Promise<WorktreePreview> {
    const input = parseWorktreePreview(raw);
    const { project, source } = await this.source(input);
    // A task worktree starts from an integration branch; it never becomes one.
    if (integrationNames(await defaultBranch(source.path), this.config.integrationBranches).includes(input.branch)) throw new AppError('INTEGRATION_BRANCH', `${input.branch} is an integration branch name. Choose a task branch name.`, 409);
    await validateNewBranch(source.path, input.branch);
    const path = await this.destination(project, input.branch);
    if (await exists(path)) throw new AppError('WORKTREE_EXISTS', 'The destination already exists. Nothing will be overwritten.', 409);
    return { ...input, requestId: randomUUID(), source: source.identity!, sourceBranch: source.branch, sourceHead: source.head!, path };
  }
  /** `created` is the verified worktree: marking the creation ready records its task workspace in the same transaction. */
  private finish(operation: WorktreeCreation, status: WorktreeCreation['status'], message: string, created?: WorktreeIdentity): WorktreeCreation {
    const updated = { ...operation, status, message, updatedAt: new Date().toISOString() };
    this.store.db.transaction(() => {
      this.store.saveWorktreeCreation(updated);
      if (status === 'ready' && created) {
        const { input } = operation;
        this.store.recordWorkspace({ id: input.requestId, projectId: input.projectId, worktreeId: idOf('worktree', [input.projectId, created.gitDir, created.indexPath]),
          path: input.path, identity: created, branch: input.branch, baseline: input.sourceHead, expectedBranch: input.branch, status: 'active',
          retiredBy: null, aligned: null, createdAt: updated.updatedAt, updatedAt: updated.updatedAt });
      }
    })();
    return updated;
  }
  async create(raw: WorktreeCreateInput): Promise<WorktreeCreation> {
    const input = parseWorktreeCreate(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeCreations().find((op) => op.input.requestId === input.requestId);
    if (existing) {
      if (!isDeepStrictEqual(existing.input, input)) throw new AppError('ID_CONFLICT', 'This request ID belongs to a different worktree operation.', 409);
      return existing; // never repeat a Git mutation, even after a lost response
    }
    let checked: WorktreePreview;
    try { checked = await this.preview({ projectId: input.projectId, sourceWorktreeId: input.sourceWorktreeId, branch: input.branch }); }
    catch (error) {
      // Another identical request may have claimed/completed while this one was inspecting Git.
      const duplicate = this.store.worktreeCreations().find((op) => op.input.requestId === input.requestId);
      if (duplicate && isDeepStrictEqual(duplicate.input, input)) return duplicate;
      throw error;
    }
    if (!sameWorktree(checked.source, input.source) || checked.sourceBranch !== input.sourceBranch || checked.sourceHead !== input.sourceHead || checked.path !== input.path) throw new AppError('WORKTREE_CHANGED', 'The source checkout, commit or destination changed. Preview and confirm again.', 409);
    const project = this.known.get(input.projectId)!;
    const operation: WorktreeCreation = { input, status: 'applying', message: 'Creating the confirmed task worktree.', updatedAt: new Date().toISOString() };
    const claimed = this.store.db.transaction(() => {
      const duplicate = this.store.worktreeCreations().find((op) => op.input.requestId === input.requestId);
      if (duplicate) {
        if (!isDeepStrictEqual(duplicate.input, input)) throw new AppError('ID_CONFLICT', 'This request ID belongs to a different operation.', 409);
        return false;
      }
      if (this.projectHeld(input.projectId)) throw new AppError('PROJECT_SETUP_BUSY', 'Another worktree creation owns this project. Inspect and reconcile it before creating another.', 409);
      this.persist(project.id); this.store.saveWorktreeCreation(operation); return true;
    }).immediate();
    if (!claimed) return this.store.worktreeCreations().find((op) => op.input.requestId === input.requestId)!;
    let attempted = false;
    try {
      await mkdir(dirname(input.path), { recursive: true, mode: 0o700 });
      const current = await this.source(input);
      if (!sameWorktree(current.source.identity, input.source) || current.source.head !== input.sourceHead || current.source.branch !== input.sourceBranch ||
          await this.destination(project, input.branch) !== input.path || await realpath(dirname(input.path)) !== dirname(input.path) || await exists(input.path)) throw new AppError('WORKTREE_CHANGED', 'Setup changed before creation. Preview again.', 409);
      await validateNewBranch(input.source.root, input.branch);
      attempted = true;
      await git(['-C', input.source.root, '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', 'worktree', 'add', '--no-track', '-b', input.branch, '--', input.path, input.sourceHead]);
      const created = await this.createdExactly(operation);
      if (!created) throw new Error('verification failed');
      return this.finish(operation, 'ready', 'Worktree created. Start your coding agents in its directory, then Recheck. No agents were moved and no run was started.', created);
    } catch (error) {
      // Before Git ran, the specific recheck failure is the useful diagnostic; afterwards only inspection can tell.
      return this.finish(operation, attempted ? 'uncertain' : 'failed', attempted
        ? 'Git creation or its verification had an uncertain result. Inspect the destination and branch, then reconcile. Nothing is retried or removed automatically.'
        : `${messageOf(error)} Nothing was checked out; preview again after inspecting the host.`);
    }
  }
  /** The created worktree's identity when it is exactly the confirmed clean checkout, branch and commit; null otherwise. */
  private async createdExactly(operation: WorktreeCreation): Promise<WorktreeIdentity | null> {
    const { input } = operation; const project = this.known.get(input.projectId);
    if (!project || !await exists(input.path)) return null;
    const tree = (await worktrees(project)).find((w) => w.path === input.path);
    if (!tree?.identity || tree.error || tree.branch !== input.branch || tree.head !== input.sourceHead || await realpath(input.path) !== input.path) return null;
    const state = await branchState(input.path);
    return state.clean && state.branch === input.branch && state.head === input.sourceHead ? tree.identity : null;
  }
  async reconcile(requestId: string): Promise<WorktreeCreation> {
    const operation = this.store.worktreeCreations().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Worktree operation not found.', 404);
    if (operation.status !== 'uncertain') return operation; // an in-flight call must finish before reconciliation
    try {
      const created = await this.createdExactly(operation);
      if (created) return this.finish(operation, 'ready', 'The exact clean worktree, branch and starting commit were verified. No Git changes were made by reconciliation.', created);
      const project = this.known.get(operation.input.projectId)!;
      const trees = await worktrees(project);
      const refs = await git(['--git-dir', project.commonDir, 'for-each-ref', '--format=%(refname)', '--', `refs/heads/${operation.input.branch}`]);
      if (!await exists(operation.input.path) && !trees.some((w) => w.path === operation.input.path) && !refs.trim()) return this.finish(operation, 'failed', 'No destination, worktree entry or task branch exists. The setup hold is released; a new preview is required.');
    } catch { /* Unknown is still owned. Never infer absence from a failed inspection. */ }
    return operation;
  }
  private removalFinish(operation: WorktreeRemoval, status: WorktreeRemoval['status'], message: string): WorktreeRemoval {
    const updated = { ...operation, status, message, updatedAt: new Date().toISOString() };
    this.store.db.transaction(() => {
      if (status === 'removed') {
        this.store.retireWorktreeIntegrations(operation.input.projectId, operation.input.worktreeId);
        this.store.updateWorkspace(operation.input.projectId, operation.input.worktree.root, { status: 'retired', retiredBy: { kind: 'removal', requestId: operation.input.requestId, at: updated.updatedAt } });
        retireCheckout(this.store.db, operation.input.worktree, 'removal', operation.input.requestId, updated.updatedAt);
      }
      this.store.saveWorktreeRemoval(updated);
    })(); return updated;
  }
  /** Whether a setup, launch or Finish branch operation owns the project. `parent` admits exactly one child operation: the removal or
   * discard that holding Finish branch recorded, by request ID. Public requests pass none. */
  projectHeld(projectId: string, parent?: { finish: string; child: string }): boolean {
    return this.pendingLaunch(projectId) || [...this.store.worktreeCreations(), ...this.store.worktreeRemovals(), ...this.store.worktreeIntegrations(), ...this.store.worktreeDiscards(),
      ...this.store.worktreeUpdates(), ...this.store.worktreeRenames()].some((op) => op.input.projectId === projectId && ['applying', 'uncertain'].includes(op.status))
      || this.store.taskFinishes().some((op) => op.preview.projectId === projectId && FINISH_HOLDING.includes(op.status) && !(parent && op.requestId === parent.finish && op.child?.requestId === parent.child));
  }
  /** The local integration branch that verification and squash target: main when it exists, else the recorded default. */
  private async integrationRef(path: string, primary: string | null): Promise<{ name: string; targetRef: string; targetHead: string }> {
    const refs = (await git(['-C', path, 'for-each-ref', '--format=%(refname)', 'refs/heads/'])).trim().split('\n');
    const targetRef = refs.includes('refs/heads/main') ? 'refs/heads/main' : primary && refs.includes(`refs/heads/${primary}`) ? `refs/heads/${primary}` : null;
    if (!targetRef) throw new AppError('INTEGRATION_UNKNOWN', 'No local main/default branch is available to verify integration. Update it yourself, then Recheck.', 409);
    return { name: targetRef.replace('refs/heads/', ''), targetRef, targetHead: (await git(['-C', path, 'rev-parse', '--verify', `${targetRef}^{commit}`])).trim() };
  }
  /** An accessible linked task worktree on a named non-integration branch, with its exact current state. */
  private async taskWorktree(projectId: string, worktreeId: string, what: string): Promise<{ project: ProjectRecord; tree: ProjectWorktree & { identity: WorktreeIdentity; head: string; branch: string }; trees: ProjectWorktree[]; primary: string | null }> {
    const project = this.known.get(projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const trees = await worktrees(project); const tree = trees.find((w) => w.id === worktreeId);
    if (!tree?.identity || tree.error || !tree.head || !tree.branch || tree.main) throw new AppError('WORKTREE_REMOVAL', `Only an accessible linked worktree on a task branch can be ${what}.`, 409);
    if (contains(tree.path, await futurePath(this.config.dataDir)) || await realpath(tree.path) !== tree.path) throw new AppError('WORKTREE_PATH', 'The worktree overlaps controller data or its path changed.', 409);
    const primary = await defaultBranch(tree.path);
    if (integrationNames(primary, this.config.integrationBranches).includes(tree.branch)) throw new AppError('WORKTREE_REMOVAL', `An integration branch worktree cannot be ${what} here.`, 409);
    return { project, tree: tree as ProjectWorktree & { identity: WorktreeIdentity; head: string; branch: string }, trees, primary };
  }
  async previewRemoval(raw: WorktreeRemovalInput): Promise<WorktreeRemovalPreview> {
    const input = parseRemovalPreview(raw);
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes cannot remove real Git worktrees.', 409);
    const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const tree = (await worktrees(project)).find((w) => w.id === input.worktreeId);
    if (!tree?.identity || tree.error || !tree.head || !tree.branch || tree.main) throw new AppError('WORKTREE_REMOVAL', 'Only an accessible linked worktree on a task branch can be removed.', 409);
    if (contains(tree.path, await futurePath(this.config.dataDir)) || await realpath(tree.path) !== tree.path) throw new AppError('WORKTREE_PATH', 'The worktree overlaps controller data or its path changed.', 409);
    const state = await branchState(tree.path);
    if (!state.clean || state.head !== tree.head || state.branch !== tree.branch) throw new AppError('WORKTREE_DIRTY', 'The worktree contains modified or untracked files, or changed during inspection.', 409);
    const primary = state.primary;
    if (integrationNames(primary, this.config.integrationBranches).includes(tree.branch)) throw new AppError('WORKTREE_REMOVAL', 'An integration branch worktree cannot be removed here.', 409);
    return { ...input, requestId: randomUUID(), worktree: tree.identity, branch: tree.branch, head: tree.head, ...await this.integrationEvidence(input.projectId, input.worktreeId, tree.path, tree.branch, tree.head, primary) };
  }
  /** Read-only integration evidence for a task branch: exact ancestry, a verified squash checkpoint, or one single-parent main commit
   * whose patch equals the branch's combined changes. Throws NOT_INTEGRATED when none holds; it never judges by tips alone. */
  private async integrationEvidence(projectId: string, worktreeId: string, path: string, branch: string, head: string, primary: string | null): Promise<Pick<WorktreeRemovalPreview, 'targetRef' | 'targetHead' | 'integratedBy' | 'integratedCommit'>> {
    const tree = { path, branch, head };
    const refs = (await git(['-C', tree.path, 'for-each-ref', '--format=%(refname)', 'refs/heads/'])).trim().split('\n');
    const targetRef = refs.includes('refs/heads/main') ? 'refs/heads/main' : primary && refs.includes(`refs/heads/${primary}`) ? `refs/heads/${primary}` : null;
    if (!targetRef) throw new AppError('INTEGRATION_UNKNOWN', 'No local main/default branch is available to verify integration. Update it yourself, then Recheck.', 409);
    const targetHead = (await git(['-C', tree.path, 'rev-parse', '--verify', `${targetRef}^{commit}`])).trim();
    const bases = (await git(['-C', tree.path, 'merge-base', '--all', tree.head, targetHead])).trim().split('\n');
    if (bases.length !== 1) throw new AppError('INTEGRATION_UNKNOWN', 'The integration baseline is ambiguous.', 409);
    let integratedBy: WorktreeRemovalPreview['integratedBy'] = 'ancestry'; let integratedCommit = tree.head;
    if (bases[0] !== tree.head) {
      const checkpoint = await this.integrationCheckpoint(projectId, worktreeId, tree.branch, tree.head, targetRef, targetHead, tree.path);
      if (checkpoint?.through === tree.head) return { targetRef, targetHead, integratedBy: 'squash', integratedCommit: checkpoint.commit };
      const diff = (from: string, to: string) => git(['-C', tree.path, 'diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', from, to, '--']);
      const combined = await diff(bases[0]!, tree.head);
      if (!combined) throw new AppError('INTEGRATION_UNKNOWN', 'No exact integrated commit can be established for this branch.', 409);
      const commits = (await git(['-C', tree.path, 'rev-list', '--first-parent', '--parents', '--max-count=500', `${bases[0]}..${targetHead}`])).trim().split('\n');
      integratedCommit = '';
      for (const line of commits) {
        const [commit, parent, extra] = line.split(' ');
        if (commit && parent && !extra && await diff(parent, commit) === combined) { integratedCommit = commit; break; }
      }
      if (!integratedCommit) throw new AppError('NOT_INTEGRATED', 'The branch is not an ancestor of main and its combined changes do not exactly match a single commit in the latest 500 main/default-branch commits. Removal is unavailable.', 409);
      integratedBy = 'squash';
    }
    return { targetRef, targetHead, integratedBy, integratedCommit };
  }
  /** The current Finish branch scope, without binding session-stop consent to task commits or uncommitted content. */
  async finishScope(projectId: string, worktreeId: string): Promise<{ worktree: WorktreeIdentity; branch: string }> {
    const { tree } = await this.taskWorktree(projectId, worktreeId, 'finished');
    return { worktree: tree.identity, branch: tree.branch };
  }
  /** Read-only Git facts for Finish branch. Unlike the removal preview, live panes and uncommitted files do not stop it: they are shown.
   * Integration is classified from the removal evidence; inspection errors never establish integration or its absence. */
  async finishEvidence(projectId: string, worktreeId: string): Promise<{ worktree: WorktreeIdentity; git: FinishGit }> {
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes have no real Git worktree to finish.', 409);
    const { tree, primary } = await this.taskWorktree(projectId, worktreeId, 'finished');
    const facts: FinishGit = { branch: tree.branch, head: tree.head, targetRef: null, targetHead: null, ahead: null, behind: null, dirty: null, changeCount: null,
      integration: 'unavailable', integratedBy: null, integratedCommit: null, note: null };
    const state = await branchState(tree.path).catch(() => null);
    if (state && (state.head !== tree.head || state.branch !== tree.branch)) return { worktree: tree.identity, git: { ...facts, note: 'The worktree changed during inspection. Preview again.' } };
    if (state) { facts.dirty = !state.clean; facts.changeCount = state.changeCount; }
    try {
      const { targetRef, targetHead } = await this.integrationRef(tree.path, primary);
      const [behind, ahead] = (await git(['-C', tree.path, 'rev-list', '--left-right', '--count', `${targetHead}...${tree.head}`])).trim().split(/\s+/).map(Number);
      Object.assign(facts, { targetRef, targetHead, ahead: ahead ?? null, behind: behind ?? null });
      const evidence = await this.integrationEvidence(projectId, worktreeId, tree.path, tree.branch, tree.head, primary);
      Object.assign(facts, { integration: 'integrated', integratedBy: evidence.integratedBy, integratedCommit: evidence.integratedCommit });
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_INTEGRATED') Object.assign(facts, { integration: 'not_proven', note: 'Not an ancestor of main, and its combined changes match none of the latest 500 main commits exactly (the squash check). Integration is not proven.' });
      else facts.note = `Integration could not be inspected: ${messageOf(error)}`;
    }
    if (!state) facts.note = `${facts.note ? `${facts.note} ` : ''}Uncommitted changes could not be inspected.`;
    return { worktree: tree.identity, git: facts };
  }
  /** One confirmed non-force removal. Guard is supplied by ControlPlane and rechecks live panes and execution ownership;
   * archive keeps the worktree's published handoff content in the journal before anything is deleted. */
  async remove(raw: WorktreeRemoveInput, guard: (worktree: WorktreeIdentity) => Promise<void>, archive: (worktree: WorktreeIdentity) => Promise<number>, parent?: string): Promise<WorktreeRemoval> {
    const input = parseRemoval(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeRemovals().find((op) => op.input.requestId === input.requestId);
    if (existing) {
      if (!isDeepStrictEqual(existing.input, input)) throw new AppError('ID_CONFLICT', 'This removal ID belongs to a different request.', 409);
      return existing;
    }
    const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const operation: WorktreeRemoval = { input, status: 'applying', message: 'Checking the confirmed worktree removal.', updatedAt: new Date().toISOString() };
    this.store.db.transaction(() => {
      if (this.projectHeld(input.projectId, parent ? { finish: parent, child: input.requestId } : undefined)) throw new AppError('PROJECT_SETUP_BUSY', 'Another worktree operation owns this project. Inspect its result first.', 409);
      this.persist(project.id); this.store.saveWorktreeRemoval(operation);
    }).immediate();
    let attempted = false;
    try {
      const checked = await this.previewRemoval({ projectId: input.projectId, worktreeId: input.worktreeId });
      if (!isDeepStrictEqual({ ...checked, requestId: input.requestId, confirm: true }, input)) throw new AppError('WORKTREE_CHANGED', 'The worktree or integration evidence changed. Preview and confirm again.', 409);
      await guard(input.worktree);
      // Guard awaited host inspection; recheck Git and consent immediately before mutation too.
      const final = await this.previewRemoval({ projectId: input.projectId, worktreeId: input.worktreeId });
      if (!isDeepStrictEqual({ ...final, requestId: input.requestId, confirm: true }, input)) throw new AppError('WORKTREE_CHANGED', 'The worktree changed during removal checks.', 409);
      await guard(input.worktree);
      const archived = await archive(input.worktree);
      attempted = true;
      await git(['--git-dir', this.known.get(input.projectId)!.commonDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'remove', '--', input.worktree.root]);
      if (!await this.removedExactly(operation)) throw new Error('Removal verification failed');
      this.store.clearRepository(input.worktree.root);
      return this.removalFinish(operation, 'removed', `Worktree removed. Its branch, commits and run history are retained${archived ? `; ${archived} handoff commit${archived === 1 ? '' : 's'} archived in the journal` : ''}.`);
    } catch (error) {
      return this.removalFinish(operation, attempted ? 'uncertain' : 'failed', attempted
        ? 'Removal or its verification is uncertain. Inspect the removal result; nothing will be retried or force-removed.' : messageOf(error));
    }
  }
  private async removedExactly(operation: WorktreeRemoval): Promise<boolean> {
    const project = this.known.get(operation.input.projectId);
    return !!project && !await exists(operation.input.worktree.root) && !(await worktrees(project)).some((w) => w.path === operation.input.worktree.root || w.id === operation.input.worktreeId);
  }
  async reconcileRemoval(requestId: string): Promise<WorktreeRemoval> {
    const operation = this.store.worktreeRemovals().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Removal operation not found.', 404);
    if (operation.status !== 'uncertain') return operation;
    try {
      if (await this.removedExactly(operation)) {
        this.store.clearRepository(operation.input.worktree.root);
        return this.removalFinish(operation, 'removed', 'Removal verified. The branch and history are retained; no Git changes were made by inspection.');
      }
      const checked = await this.previewRemoval({ projectId: operation.input.projectId, worktreeId: operation.input.worktreeId });
      if (isDeepStrictEqual({ ...checked, requestId, confirm: true }, operation.input)) return this.removalFinish(operation, 'failed', 'The original clean worktree is still present. No removal was retried; use a new preview if needed.');
    } catch { /* Missing evidence retains ownership. */ }
    return operation;
  }

  private integrationFinish(operation: WorktreeIntegration, status: WorktreeIntegration['status'], message: string, commit: string | null = operation.commit): WorktreeIntegration {
    const updated = { ...operation, status, message, commit, updatedAt: new Date().toISOString() };
    this.store.saveWorktreeIntegration(updated); return updated;
  }
  /** A completed batch is a boundary only in its source and target lineages.
   * Inapplicable records fall back to current Git evidence. Pre-batch records integrated their full HEAD. */
  private async integrationCheckpoint(projectId: string, worktreeId: string, branch: string, head: string, targetRef: string, targetHead: string, path: string): Promise<{ through: string; commit: string } | null> {
    const names = this.branchNames(projectId, worktreeId, branch);
    const previous = this.store.worktreeIntegrations().filter((op) => op.status === 'integrated' && !op.retired && op.input.projectId === projectId && op.input.worktreeId === worktreeId && names.has(op.input.branch) && op.input.targetRef === targetRef).at(-1);
    if (!previous?.commit) return null;
    const through = previous.input.through ?? previous.input.head;
    try {
      if ((await gitAnswer(['-C', path, 'merge-base', '--is-ancestor', previous.commit, targetHead])).code !== 0 ||
        (await gitAnswer(['-C', path, 'merge-base', '--is-ancestor', through, head])).code !== 0) return null;
    } catch { return null; } // Old objects may have been pruned; they cannot override fresh integration/removal evidence.
    return { through, commit: previous.commit };
  }
  /** What one squash commit would contain. merge-tree may write unreachable objects, but no checkout, index or ref changes. */
  async previewIntegration(raw: WorktreeIntegrationInput): Promise<WorktreeIntegrationPreview> {
    const input = parseIntegrationPreview(raw);
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes cannot integrate real Git branches.', 409);
    const { tree, trees, primary } = await this.taskWorktree(input.projectId, input.worktreeId, 'squashed');
    await assertGitInspection(tree.path, []);
    const source = await branchState(tree.path);
    if (source.head !== tree.head || source.branch !== tree.branch) throw new AppError('WORKTREE_CHANGED', 'The task worktree changed during inspection. Recheck.', 409);
    const through = input.through ? (await git(['-C', tree.path, 'rev-parse', '--verify', `${input.through}^{commit}`])).trim() : tree.head;
    if ((await gitAnswer(['-C', tree.path, 'merge-base', '--is-ancestor', through, tree.head])).code !== 0) throw new AppError('INTEGRATION_RANGE', 'Choose a commit on this task branch.', 409);
    const { name, targetRef, targetHead } = await this.integrationRef(tree.path, primary);
    // The squash commit is made where the integration branch is checked out; Git allows one such checkout at a time.
    const target = trees.find((w) => w.branch === name && w.identity && !w.error && w.path !== tree.path);
    if (!target?.identity) throw new AppError('INTEGRATION_CHECKOUT', `No checkout has ${name} checked out. Check it out in its own worktree yourself, then Recheck.`, 409);
    await assertGitInspection(target.path, []);
    const state = await branchState(target.path);
    if (state.branch !== name || state.head !== targetHead) throw new AppError('WORKTREE_CHANGED', `The ${name} checkout changed during inspection. Recheck.`, 409);
    if (!state.clean) throw new AppError('INTEGRATION_DIRTY', `The ${name} checkout at ${target.path} has modified or untracked files. Commit or clean it yourself before squashing into it.`, 409);
    await git(['-C', target.path, 'var', 'GIT_COMMITTER_IDENT']).catch(() => { throw new AppError('INTEGRATION_IDENTITY', 'Git has no committer identity here. Configure user.name and user.email, then Recheck.', 409); });
    const previous = await this.integrationCheckpoint(input.projectId, input.worktreeId, tree.branch, tree.head, targetRef, targetHead, tree.path);
    const bases = (await git(['-C', tree.path, 'merge-base', '--all', targetHead, through])).trim().split('\n').filter(Boolean);
    if (bases.length !== 1) throw new AppError('INTEGRATION_UNKNOWN', 'The integration baseline is ambiguous.', 409);
    const mergeBase = previous?.through ?? bases[0]!;
    if (mergeBase === through) throw new AppError('ALREADY_INTEGRATED', `This endpoint is already integrated into ${name}. Choose a later commit, or use Check removal when the whole branch is integrated.`, 409);
    if ((await gitAnswer(['-C', tree.path, 'merge-base', '--is-ancestor', mergeBase, through])).code !== 0) throw new AppError('INTEGRATION_RANGE', 'Choose a commit after the previous squash batch.', 409);
    await assertGitInspection(target.path, [mergeBase, targetHead, through]);
    const merged = await gitAnswer(['-C', target.path, 'merge-tree', '--write-tree', '--no-messages', '--name-only', `--merge-base=${mergeBase}`, targetHead, through]);
    const merge = merged.stdout.split('\n');
    if (merged.code !== 0 || !/^[0-9a-f]{40,64}$/.test(merge[0] ?? '')) {
      const conflicted = [...new Set(merge.slice(1).filter(Boolean))].slice(0, 20);
      throw new AppError('INTEGRATION_CONFLICT', `Squashing ${tree.branch} into ${name} would conflict${conflicted.length ? ` in ${conflicted.join(', ')}` : ''}. Resolve it on the task branch yourself, then Recheck.`, 409);
    }
    const merge_tree = merge[0]!;
    if (merge_tree === (await git(['-C', target.path, 'rev-parse', `${targetHead}^{tree}`])).trim()) throw new AppError('ALREADY_INTEGRATED', `${tree.branch} changes nothing in ${name}. Use Check removal.`, 409);
    const commitCount = Number((await git(['-C', tree.path, 'rev-list', '--count', `${mergeBase}..${through}`])).trim());
    const fields = (await git(['-C', tree.path, 'log', '--max-count=100', '--format=%H%x00%s', '-z', `${mergeBase}..${through}`, '--'])).split('\0');
    const commits: WorktreeIntegrationPreview['commits'] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) commits.push({ sha: fields[i]!, subject: fields[i + 1]! });
    // The default obeys the same budget the confirmation enforces, so a long history never has to be rewritten by hand.
    const message = defaultSquashMessage(tree.branch, mergeBase, through, commitCount, commits);
    const pinned = { ...input, through, previousCommit: previous?.commit ?? null, worktree: tree.identity, branch: tree.branch, head: tree.head, dirty: !source.clean, targetRef, targetHead, target: target.identity,
      mergeBase, commitCount, commits, tree: merge_tree, commands: [`git -C ${target.path} ${treeDiff(targetHead, merge_tree).join(' ')} | git -C ${target.path} apply --index --binary --whitespace=nowarn`, `git -C ${target.path} commit -m <message>`] };
    return { ...pinned, requestId: randomUUID(), message, consent: integrationConsent(pinned) };
  }
  /** One confirmed squash commit on the integration branch, in its own clean checkout. Guard rechecks execution ownership of both checkouts. */
  async integrate(raw: WorktreeIntegrateRequest, guard: (target: WorktreeIdentity, source: WorktreeIdentity) => Promise<void>): Promise<WorktreeIntegration> {
    const request = parseIntegrate(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeIntegrations().find((op) => op.input.requestId === request.requestId);
    if (existing) {
      if (existing.input.projectId !== request.projectId || existing.input.worktreeId !== request.worktreeId || (existing.input.through ?? existing.input.head) !== (request.through ?? existing.input.head) || existing.input.consent !== request.consent || existing.input.message !== request.message) throw new AppError('ID_CONFLICT', 'This integration ID belongs to a different request.', 409);
      return existing;
    }
    const project = this.known.get(request.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    // The compact confirmation carries only the consent digest; the durable record is the re-derived preview it must still match.
    const changed = new AppError('WORKTREE_CHANGED', 'The task branch, the integration checkout or the merge result changed. Preview and confirm again.', 409);
    const derived = await this.previewIntegration({ projectId: request.projectId, worktreeId: request.worktreeId, ...(request.through ? { through: request.through } : {}), ...(request.acknowledgeActivity ? { acknowledgeActivity: true } : {}) });
    if (derived.consent !== request.consent) throw changed;
    const input: WorktreeIntegrateInput = { ...derived, requestId: request.requestId, message: request.message, confirm: true };
    const operation: WorktreeIntegration = { input, status: 'applying', message: 'Checking the confirmed squash integration.', updatedAt: new Date().toISOString(), commit: null };
    this.store.db.transaction(() => {
      const duplicate = this.store.worktreeIntegrations().find((op) => op.input.requestId === input.requestId);
      if (duplicate) throw new AppError('ID_CONFLICT', 'This integration ID was already claimed while inspecting Git. Inspect its result.', 409);
      if (this.projectHeld(input.projectId)) throw new AppError('PROJECT_SETUP_BUSY', 'Another worktree operation owns this project. Inspect its result first.', 409);
      this.persist(project.id); this.store.saveWorktreeIntegration(operation);
    }).immediate();
    let attempted = false;
    try {
      await guard(input.target, input.worktree);
      // Guard awaited host inspection; recheck Git and consent immediately before mutation too.
      if ((await this.previewIntegration({ projectId: input.projectId, worktreeId: input.worktreeId, through: input.through, ...(input.acknowledgeActivity ? { acknowledgeActivity: true } : {}) })).consent !== input.consent) throw new AppError('WORKTREE_CHANGED', 'The checkouts changed during integration checks.', 409);
      await guard(input.target, input.worktree);
      attempted = true;
      // Final integration uses the repository's normal hook policy; only handoff commits bypass hooks.
      // Stage the exact previewed three-way result. A normal merge would reuse the original merge base and replay prior batches.
      await stageIntegrationTree(input.target.root, input.targetHead, input.tree);
      if ((await git(['-C', input.target.root, 'write-tree'])).trim() !== input.tree) throw new Error('Staged squash does not match the preview');
      await guard(input.target, input.worktree);
      await git(['-C', input.target.root, 'commit', '--quiet', '-m', input.message]);
      const commit = await this.integratedExactly(operation);
      if (!commit) throw new Error('Integration verification failed');
      // Verification establishes the completed Git result. Later activity does not undo this operation.
      return this.integrationFinish(operation, 'integrated', `Squashed ${input.branch} through ${input.through.slice(0, 12)} into ${input.targetRef.replace('refs/heads/', '')} as ${commit.slice(0, 12)}. The task branch and worktree are unchanged; ${input.through === input.head ? 'use Check removal when you are done with them' : 'preview another batch to integrate the remaining commits'}.`, commit);
    } catch (error) {
      return this.integrationFinish(operation, attempted ? 'uncertain' : 'failed', attempted
        ? `The squash or its verification is uncertain. ${messageOf(error)} Inspect ${input.target.root}: a staged squash without a commit means the commit step failed (for example a rejecting hook); commit or reset it yourself, then Inspect. Nothing is retried.` : messageOf(error));
    }
  }
  /** The exact expected result: the integration checkout clean on its branch at one new commit whose parent and tree match the consent. */
  private async integratedExactly(operation: WorktreeIntegration): Promise<string | null> {
    const { input } = operation; const name = input.targetRef.replace('refs/heads/', '');
    try {
      await assertGitInspection(input.target.root, []);
      const state = await branchState(input.target.root);
      if (!state.clean || state.branch !== name || state.head === input.targetHead) return null;
      const lineage = (await git(['-C', input.target.root, 'rev-list', '--parents', '-n', '1', state.head])).trim().split(' ');
      if (lineage.length !== 2 || lineage[1] !== input.targetHead) return null;
      if ((await git(['-C', input.target.root, 'rev-parse', `${state.head}^{tree}`])).trim() !== input.tree) return null;
      return state.head;
    } catch { return null; }
  }
  /** The previewed squash commit (single parent = the pinned target tip, tree = the previewed merge tree) anywhere on the
   * integration branch's first-parent chain since that tip, or null. Later commits on top of it do not hide it. */
  private async integratedEventually(operation: WorktreeIntegration, tip: string): Promise<string | null> {
    const { input } = operation;
    if (tip === input.targetHead) return null;
    const chain = (await git(['-C', input.target.root, 'rev-list', '--first-parent', '--max-count=500', `${input.targetHead}..${tip}`])).trim().split('\n').filter(Boolean);
    for (const sha of chain) {
      const lineage = (await git(['-C', input.target.root, 'rev-list', '--parents', '-n', '1', sha])).trim().split(' ');
      if (lineage.length === 2 && lineage[1] === input.targetHead && (await git(['-C', input.target.root, 'rev-parse', `${sha}^{tree}`])).trim() === input.tree) return sha;
    }
    return null;
  }
  /** Read-only inspection of an uncertain squash. Unsettled writers, a dirty integration checkout or unreadable evidence retain ownership,
   * and the record then says which, and whether the previewed commit is already on the branch.
   * A clean checkout with settled writers settles it: the previewed commit on the branch (even under later commits) completes the
   * operation; otherwise the human resolved it another way, by leaving the tip untouched or by integrating, resetting or
   * rewriting by hand, and the hold is released as failed. Nothing is retried and no Git state is changed. */
  async reconcileIntegration(requestId: string, guard: (target: WorktreeIdentity, source: WorktreeIdentity) => Promise<void>): Promise<WorktreeIntegration> {
    const operation = this.store.worktreeIntegrations().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Integration operation not found.', 404);
    if (operation.status !== 'uncertain') return operation;
    const { input } = operation; const name = input.targetRef.replace('refs/heads/', '');
    const kept = (why: string) => this.integrationSettle(operation, 'uncertain', `Inspection kept this squash uncertain: ${why} Nothing was retried. Resolve that and Inspect again, or clear the hold yourself.`);
    try { await guard(input.target, input.worktree); } catch (error) { return kept(messageOf(error)); }
    try {
      await assertGitInspection(input.target.root, []);
      const state = await branchState(input.target.root);
      const tip = (await git(['-C', input.target.root, 'rev-parse', '--verify', `${input.targetRef}^{commit}`])).trim();
      const commit = await this.integratedEventually(operation, tip);
      // The staged squash (or other work) may still be pending for the human.
      if (!state.clean) return kept(`${input.target.root} has ${state.changeCount} uncommitted change${state.changeCount === 1 ? '' : 's'}, so a pending squash cannot be told apart from other work. ${commit
        ? `The previewed squash commit ${commit.slice(0, 12)} is already on ${name}; commit or stash those changes, or clearing the hold records it as integrated.`
        : 'A staged squash without a commit means the commit step failed (for example a rejecting hook): commit or reset it yourself.'}`);
      if (commit) return this.integrationSettle(operation, 'integrated', `Squash verified as ${commit.slice(0, 12)}${commit === tip ? '' : `; ${name} has moved on since`}. No Git changes were made by inspection.`, commit);
      // A verified historical commit establishes completion; releasing an unverified attempt still needs settled writers.
      try { await guard(input.target, input.worktree); } catch (error) { return kept(`releasing it without the previewed commit needs settled writers. ${messageOf(error)}`); }
      if (tip === input.targetHead) return this.integrationSettle(operation, 'failed', 'The integration checkout is unchanged at its previous commit. Nothing was squashed; preview again if needed.');
      return this.integrationSettle(operation, 'failed', `${name} moved from ${input.targetHead.slice(0, 12)} to ${tip.slice(0, 12)} without the previewed squash commit: it was integrated, reset or rewritten by hand. The hold is released; nothing was retried. Check removal or a new squash preview will judge the current history on its own evidence.`);
    } catch (error) { return kept(`the Git evidence could not be read. ${messageOf(error)}`); }
  }
  /** The human's recorded decision to end an uncertain squash that inspection cannot settle. It checks no writers, cleanliness or
   * ownership and changes no Git state. Read-only evidence still decides the record: the previewed commit on the branch's first-parent
   * chain records the squash as integrated, a usable batch boundary; otherwise the hold is released as failed. */
  async releaseIntegration(requestId: string): Promise<WorktreeIntegration> {
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const operation = this.store.worktreeIntegrations().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Integration operation not found.', 404);
    if (operation.status !== 'uncertain') return operation;
    const { input } = operation; const name = input.targetRef.replace('refs/heads/', '');
    let commit: string | null = null; let unread = '';
    try {
      await assertGitInspection(input.target.root, []);
      commit = await this.integratedEventually(operation, (await git(['-C', input.target.root, 'rev-parse', '--verify', `${input.targetRef}^{commit}`])).trim());
    } catch (error) { unread = ` The Git evidence could not be read: ${messageOf(error)}`; }
    return commit
      ? this.integrationSettle(operation, 'integrated', `You cleared the hold. The previewed squash commit ${commit.slice(0, 12)} is on ${name}, so the squash is recorded as integrated. No Git changes were made.`, commit)
      : this.integrationSettle(operation, 'failed', `You cleared the hold without a verified squash commit on ${name}.${unread} It is released as failed; no Git changes were made and nothing is retried. Check removal or a new squash preview judges the current history on its own evidence.`);
  }
  /** Writes an inspection or release result unless another request settled the squash meanwhile; that recorded result then stands. */
  private integrationSettle(operation: WorktreeIntegration, status: WorktreeIntegration['status'], message: string, commit: string | null = operation.commit): WorktreeIntegration {
    const current = this.store.worktreeIntegrations().find((op) => op.input.requestId === operation.input.requestId);
    return current && current.status !== 'uncertain' ? current : this.integrationFinish(operation, status, message, commit);
  }

  /** This branch's earlier names on the worktree, following verified renames back from its current name. */
  private branchNames(projectId: string, worktreeId: string, branch: string): Set<string> {
    const names = new Set([branch]);
    const renames = this.store.worktreeRenames().filter((op) => op.status === 'renamed' && op.input.projectId === projectId && op.input.worktreeId === worktreeId);
    for (let added = true; added;) {
      added = false;
      for (const op of renames) if (names.has(op.input.newBranch) && !names.has(op.input.branch)) { names.add(op.input.branch); added = true; }
    }
    return names;
  }
  /** Tracked paths the new tip adds where an untracked (in a clean checkout: ignored) file or directory already sits, including a
   * file standing where a directory is needed. The guarded checkout also refuses them; the preview names them first. */
  private async obstructions(path: string, from: string, to: string): Promise<string[]> {
    const fields = (await gitListing(path, ['diff', '--name-status', '-z', '--no-renames', from, to, '--'])).split('\0');
    const added: string[] = []; const deleted = new Set<string>();
    for (let i = 0; i + 1 < fields.length; i += 2) { if (fields[i] === 'A') added.push(fields[i + 1]!); if (fields[i] === 'D') deleted.add(fields[i + 1]!); }
    return this.occupied(path, added, deleted);
  }
  /** Which of `files` something already occupies on disk: the path itself, or a parent that is a file or symbolic link instead of a
   * directory. A parent the same change `vacates` does not count. At most 20 are named. */
  private async occupied(path: string, files: string[], vacated = new Set<string>()): Promise<string[]> {
    const found: string[] = [];
    for (const file of files) {
      if (found.length >= 20) break;
      const parts = file.split('/');
      for (let depth = 1; depth <= parts.length; depth++) {
        const prefix = parts.slice(0, depth).join('/');
        const info = await lstat(join(path, prefix)).catch(() => null);
        if (info && (depth === parts.length || (!info.isDirectory() && !vacated.has(prefix)))) { found.push(prefix); break; }
        if (!info) break;
      }
    }
    return [...new Set(found)];
  }
  /** Reset restores HEAD's deleted/renamed paths before moving the branch; the fingerprint excludes ignored files there. */
  private async assertResetPaths(path: string, changes: Awaited<ReturnType<typeof trackedChanges>>): Promise<void> {
    const restored = changes.flatMap((change) => [...(change.code.includes('D') ? [change.path] : []), ...(change.original ? [change.original] : [])]);
    const occupied = await this.occupied(path, restored);
    if (occupied.length) throw new AppError('LOCAL_OBSTRUCTION', `Untracked or ignored content sits where tracked files would be restored: ${occupied.join(', ')}. Move it yourself; nothing is overwritten.`, 409);
  }
  /** Read-only: how aligning this task branch with the local integration branch would go. Nothing changes; computing a replay can
   * write unreachable Git objects only. Update moves a fully integrated branch to the target's tip and replays only the commits after
   * the proven integrated boundary; rebase replays every commit since the merge base; reset drops the branch's commits and uncommitted
   * tracked changes. */
  async previewUpdate(raw: WorktreeUpdateInput): Promise<WorktreeUpdatePreview> {
    const input = parseUpdatePreview(raw); const { mode } = input;
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes cannot update real Git branches.', 409);
    const { tree, primary } = await this.taskWorktree(input.projectId, input.worktreeId, mode === 'update' ? 'updated' : mode === 'rebase' ? 'rebased' : 'reset');
    await assertGitInspection(tree.path, []);
    const state = await branchState(tree.path);
    if (state.head !== tree.head || state.branch !== tree.branch) throw new AppError('WORKTREE_CHANGED', 'The task worktree changed during inspection. Recheck.', 409);
    // Reset discards uncommitted tracked changes, which the preview lists; update and rebase keep all work, so they need a clean checkout.
    const changes = mode === 'reset' ? await trackedChanges(tree.path) : [];
    if (mode !== 'reset' && !state.clean) throw new AppError('WORKTREE_DIRTY', `${tree.branch} has ${state.changeCount} uncommitted change${state.changeCount === 1 ? '' : 's'}. Commit or clean them yourself before ${mode === 'rebase' ? 'rebasing' : 'updating'}; nothing is stashed. Reset to main discards them instead.`, 409);
    const busy = await operationInProgress(tree.path);
    if (busy) throw new AppError('UPDATE_UNSUPPORTED', `A ${busy} is in progress in this worktree. Finish or abort it yourself, then Recheck.`, 409);
    if ((await gitAnswer(['-C', tree.path, 'config', '--type=bool', '--get', 'core.sparseCheckout'])).stdout.trim() === 'true') throw new AppError('UPDATE_UNSUPPORTED', 'Sparse checkouts are not updated by the app. Update this branch by hand.', 409);
    const { name, targetRef, targetHead } = await this.integrationRef(tree.path, primary);
    if (targetHead === tree.head && !changes.length) throw new AppError('ALREADY_CURRENT', `${tree.branch} is already at ${name}. There is nothing to ${mode}.`, 409);
    if (await hasSubmodules(tree.path, [targetHead])) throw new AppError('UPDATE_UNSUPPORTED', 'Worktrees with submodules are not updated by the app. Update this branch by hand.', 409);
    // The boundary is the last task commit the target already contains; only commits after it are replayed. Update trusts squash
    // evidence for it; rebase, like `git rebase`, starts after the merge base; reset replays nothing.
    let boundary = tree.head; let boundaryBy: WorktreeUpdatePreview['boundaryBy'] = 'ancestry';
    if (mode === 'reset') { boundary = targetHead; boundaryBy = 'reset'; }
    else {
      const bases = (await git(['-C', tree.path, 'merge-base', '--all', tree.head, targetHead])).trim().split('\n').filter(Boolean);
      if (bases.length !== 1) throw new AppError('INTEGRATION_UNKNOWN', 'The integration baseline is ambiguous. Update this branch by hand.', 409);
      if (bases[0] !== tree.head) {
        let full = false;
        if (mode === 'update') {
          try { await this.integrationEvidence(input.projectId, input.worktreeId, tree.path, tree.branch, tree.head, primary); full = true; }
          catch (error) { if (!(error instanceof AppError) || !['NOT_INTEGRATED', 'INTEGRATION_UNKNOWN'].includes(error.code)) throw error; }
        }
        const checkpoint = mode !== 'update' || full ? null : await this.integrationCheckpoint(input.projectId, input.worktreeId, tree.branch, tree.head, targetRef, targetHead, tree.path);
        if (full) boundaryBy = 'squash';
        else if (checkpoint) { boundary = checkpoint.through; boundaryBy = 'squash'; }
        else if (bases[0] === targetHead) throw new AppError('ALREADY_CURRENT', `${tree.branch} already contains ${name}. There is nothing to ${mode}.`, 409);
        else { boundary = bases[0]!; boundaryBy = 'base'; }
      }
    }
    const replay: WorktreeUpdatePreview['replay'] = [];
    let newTree = (await git(['-C', tree.path, 'rev-parse', `${targetHead}^{tree}`])).trim();
    if (boundaryBy !== 'reset' && boundary !== tree.head) {
      const rows = (await git(['-C', tree.path, 'rev-list', '--reverse', '--topo-order', '--parents', `${boundary}..${tree.head}`])).trim().split('\n').filter(Boolean).map((line) => line.split(' '));
      if (rows.length > 100) throw new AppError('REPLAY_RANGE', `${rows.length} task commits follow the integrated boundary; the app replays at most 100. Squash some into ${name} first, or rebase by hand.`, 409);
      let parent = boundary;
      for (const [sha, ...parents] of rows) {
        if (parents.length !== 1 || parents[0] !== parent) throw new AppError('REPLAY_MERGE', `The commits after ${short(boundary)} are not one linear chain (merge commits are not replayed). Rebase this branch by hand.`, 409);
        parent = sha!;
      }
      await git(['-C', tree.path, 'var', 'GIT_COMMITTER_IDENT']).catch(() => { throw new AppError('INTEGRATION_IDENTITY', 'Git has no committer identity here. Configure user.name and user.email, then Recheck.', 409); });
      if ((await gitAnswer(['-C', tree.path, 'config', '--type=bool', '--get', 'commit.gpgSign'])).stdout.trim() === 'true') throw new AppError('UPDATE_UNSUPPORTED', 'Commits here are configured to be signed, which the app does not do. Rebase this branch by hand.', 409);
      // Merge drivers and filters selected by any input, including every replayed commit, are refused before the first merge calculation.
      await assertGitInspection(tree.path, [boundary, targetHead, ...rows.map(([sha]) => sha!)]);
      for (const [sha] of rows) {
        const raw = await git(['-C', tree.path, 'cat-file', 'commit', sha!]);
        const split = raw.indexOf('\n\n');
        if (/^encoding /m.test(raw.slice(0, split))) throw new AppError('UPDATE_UNSUPPORTED', `Commit ${short(sha!)} declares a non-default message encoding. Rebase this branch by hand.`, 409);
        const merged = await gitAnswer(['-C', tree.path, 'merge-tree', '--write-tree', '--no-messages', '--name-only', `--merge-base=${sha}^`, newTree, sha!]);
        const lines = merged.stdout.split('\n');
        if (merged.code !== 0 || !/^[0-9a-f]{40,64}$/.test(lines[0] ?? '')) {
          const conflicted = [...new Set(lines.slice(1).filter(Boolean))].slice(0, 20);
          throw new AppError('REPLAY_CONFLICT', `Replaying ${short(sha!)} onto ${name} would conflict${conflicted.length ? ` in ${conflicted.join(', ')}` : ''}. Nothing was changed; resolve it on the task branch or rebase by hand.`, 409);
        }
        if (lines[0] === newTree) throw new AppError('REPLAY_REDUNDANT', `Commit ${short(sha!)} changes nothing on top of ${name}; it is probably integrated already. Nothing was changed; ${mode === 'rebase' ? `Update from main skips commits squashed into ${name}, and Reset to main drops them` : 'rebase this branch by hand'}.`, 409);
        replay.push({ sha: sha!, subject: raw.slice(split + 2).split('\n')[0] ?? '', tree: lines[0]! }); newTree = lines[0]!;
      }
      // Combining the sides can make attributes effective that neither input selects alone (a macro defined on one side and used on
      // the other), so every generated tree, including the one the checkout writes, is inspected before the preview is returned.
      await assertGitInspection(tree.path, replay.map((step) => step.tree));
    } else await assertGitInspection(tree.path, [tree.head, targetHead]); // the checkout writes the target's files through the same attributes
    let lost: WorktreeUpdatePreview['lost'] = null;
    if (mode === 'reset') {
      // Restoring a deleted tracked path would overwrite whatever untracked or ignored content now sits there: it must be moved first.
      await this.assertResetPaths(tree.path, changes);
      const recent = (await git(['-C', tree.path, 'log', '-n', '20', '--format=%H%x00%s', `${targetHead}..${tree.head}`])).split('\n').filter(Boolean)
        .map((line) => { const [sha, subject] = line.split('\0'); return { sha: sha!, subject: subject ?? '' }; });
      lost = { commits: Number((await git(['-C', tree.path, 'rev-list', '--count', `${targetHead}..${tree.head}`])).trim()), recent,
        changes: changes.length, paths: changes.slice(0, 20).map((change) => change.path), fingerprint: await worktreeFingerprint(tree.path) };
    }
    const fastForward = lost ? lost.commits === 0 : boundaryBy === 'ancestry';
    if (!fastForward) {
      const copy = await publishedCopy(tree.path, tree.branch);
      if (copy) throw new AppError('UPDATE_PUBLISHED', `${tree.branch} also exists as ${copy}. Rewriting it would leave that copy diverged, and the app never pushes. Update it by hand.`, 409);
    }
    const blocked = await this.obstructions(tree.path, tree.head, newTree);
    if (blocked.length) throw new AppError('LOCAL_OBSTRUCTION', `Untracked or ignored files are in the way of ${name}'s tracked files: ${blocked.join(', ')}. Move them yourself; nothing is overwritten.`, 409);
    const tip = replay.length ? '<last replayed commit>' : targetHead;
    const commands = [
      ...(replay.length ? [`git -C ${tree.path} commit-tree <replayed tree> -p <parent> -F - (×${replay.length}; each keeps its author and message)`] : []),
      `git -C ${tree.path} update-ref --stdin <<< "create refs/altcli/preserved/<request> ${tree.head}"`,
      // In-place discard can restore deleted paths, whose obstructions are checked again immediately before writing.
      ...(changes.length ? [`git -C ${tree.path} reset --hard HEAD (discards the ${changes.length} uncommitted tracked change${changes.length === 1 ? '' : 's'}; untracked and ignored files stay)`] : []),
      `git -C ${tree.path} checkout --no-overwrite-ignore --no-recurse-submodules -B ${tree.branch} ${tip}`,
    ];
    const equivalent = mode === 'reset' ? `git reset --hard ${name}` : mode === 'rebase' || boundaryBy === 'base' ? `git rebase ${name}`
      : boundaryBy === 'ancestry' ? `git merge --ff-only ${name}` : replay.length ? `git rebase --onto ${name} ${short(boundary)}` : `git checkout -B ${tree.branch} ${name}`;
    const pinned = { ...input, worktree: tree.identity, branch: tree.branch, head: tree.head, targetRef, targetHead, boundaryBy, boundary, replay, tree: newTree, fastForward, equivalent, commands, lost };
    return { ...pinned, requestId: randomUUID(), consent: updateConsent(pinned) };
  }
  private updateFinish(operation: WorktreeUpdate, status: WorktreeUpdate['status'], message: string, commit: string | null = operation.commit): WorktreeUpdate {
    const updated = { ...operation, status, message, commit, updatedAt: new Date().toISOString() };
    // Old squash boundaries described the rewritten history; they are kept for history but never reused.
    this.store.db.transaction(() => {
      if (status === 'updated') {
        this.store.retireWorktreeIntegrations(operation.input.projectId, operation.input.worktreeId);
        this.store.updateWorkspace(operation.input.projectId, operation.input.worktree.root, { aligned: { requestId: operation.input.requestId, mode: operation.input.mode, commit, at: updated.updatedAt } }, operation.input.worktree);
      }
      this.store.saveWorktreeUpdate(updated);
    })(); return updated;
  }
  /** One commit with the replayed tree on the new parent, keeping the original author, date and message. Hooks do not run. */
  private async replayCommit(root: string, step: WorktreeUpdatePreview['replay'][number], parent: string): Promise<string> {
    const raw = await git(['-C', root, 'cat-file', 'commit', step.sha]);
    const split = raw.indexOf('\n\n');
    const author = /^author (.*) <([^>]*)> (\d+ [+-]\d{4})$/m.exec(raw.slice(0, split));
    if (!author) throw new AppError('UPDATE_UNSUPPORTED', `Commit ${short(step.sha)} has an unreadable author.`, 409);
    const sha = (await gitWith(['-C', root, 'commit-tree', '--no-gpg-sign', step.tree, '-p', parent, '-F', '-'],
      { input: raw.slice(split + 2), env: { GIT_AUTHOR_NAME: author[1]!, GIT_AUTHOR_EMAIL: author[2]!, GIT_AUTHOR_DATE: author[3]! } })).trim();
    if ((await git(['-C', root, 'rev-parse', `${sha}^{tree}`])).trim() !== step.tree) throw new Error('A replayed commit does not match the preview.');
    return sha;
  }
  /** Whether `tip` is exactly the confirmed replay: one new commit per previewed step, each with its previewed tree, on the target. */
  private async replayedChain(root: string, tip: string, input: WorktreeUpdateConfirm): Promise<boolean> {
    let current = tip;
    for (const step of [...input.replay].reverse()) {
      const [sha, parent, extra] = (await git(['-C', root, 'rev-list', '--parents', '-n', '1', current])).trim().split(' ');
      if (!parent || extra || (await git(['-C', root, 'rev-parse', `${sha}^{tree}`])).trim() !== step.tree) return false;
      current = parent;
    }
    return current === input.targetHead;
  }
  /** The confirmed result: the branch attached and clean at the recorded tip, with the old tip kept under the recovery ref. Right
   * after the move (`fresh`), the branch's previous value must also be the confirmed old tip, so a concurrent commit is noticed. */
  private async updatedExactly(operation: WorktreeUpdate, fresh: boolean): Promise<boolean> {
    const { input, commit } = operation; const root = input.worktree.root;
    if (!commit) return false;
    try {
      await assertGitInspection(root, []);
      const state = await branchState(root);
      // A reset leaves untracked and ignored files where they were; everything tracked must match the new tip.
      const clean = input.mode === 'reset' ? !(await trackedChanges(root)).length : state.clean;
      if (!clean || state.branch !== input.branch || state.head !== commit) return false;
      if (!sameWorktree(await resolveWorktree(root), input.worktree)) return false;
      if ((await gitAnswer(['-C', root, 'rev-parse', '--verify', '--quiet', `${input.recoveryRef}^{commit}`])).stdout.trim() !== input.head) return false;
      if (!await this.replayedChain(root, commit, input)) return false;
      return !fresh || (await gitAnswer(['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}@{1}`])).stdout.trim() === input.head;
    } catch { return false; }
  }
  /** One confirmed update. Guard (supplied by ControlPlane) rechecks run ownership and writer evidence for every pane in the worktree;
   * archive keeps published handoff content in the journal before the branch moves. */
  async update(raw: WorktreeUpdateRequest, guard: (worktree: WorktreeIdentity) => Promise<void>, archive: (worktree: WorktreeIdentity) => Promise<number>): Promise<WorktreeUpdate> {
    const request = parseUpdate(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeUpdates().find((op) => op.input.requestId === request.requestId);
    if (existing) {
      if (existing.input.projectId !== request.projectId || existing.input.worktreeId !== request.worktreeId || existing.input.consent !== request.consent) throw new AppError('ID_CONFLICT', 'This update ID belongs to a different request.', 409);
      return existing;
    }
    const project = this.known.get(request.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const changed = new AppError('WORKTREE_CHANGED', 'The task branch, its uncommitted changes, the integration branch or the replay result changed. Preview and confirm again.', 409);
    const derived = await this.previewUpdate({ projectId: request.projectId, worktreeId: request.worktreeId, mode: request.mode });
    if (derived.consent !== request.consent) throw changed;
    // Older clients may still send the typed branch; the preview and one confirmation now authorize reset.
    if (request.confirmBranch !== undefined && request.confirmBranch !== derived.branch) throw new AppError('CONFIRM_REQUIRED', 'The confirmed branch does not match the preview.');
    const input: WorktreeUpdateConfirm = { ...derived, requestId: request.requestId, recoveryRef: `refs/altcli/preserved/${request.requestId}`, confirm: true };
    let operation: WorktreeUpdate = { input, status: 'applying', message: 'Checking the confirmed update.', updatedAt: new Date().toISOString(), commit: null };
    this.store.db.transaction(() => {
      if (this.store.worktreeUpdates().some((op) => op.input.requestId === input.requestId)) throw new AppError('ID_CONFLICT', 'This update ID was already claimed while inspecting Git. Inspect its result.', 409);
      if (this.projectHeld(input.projectId)) throw new AppError('PROJECT_SETUP_BUSY', 'Another worktree operation owns this project. Inspect its result first.', 409);
      // Checked in one transaction with the run ledger, whose starts check this record in theirs.
      if (this.store.indexOwned(input.worktree.indexPath) || this.store.activeFor(input.worktree.root)) throw new AppError('WORKTREE_BUSY', 'A run or unresolved delivery owns this worktree. Let it finish or take over first.', 409);
      this.persist(project.id); this.store.saveWorktreeUpdate(operation);
    }).immediate();
    const root = input.worktree.root; let attempted = false;
    try {
      await guard(input.worktree);
      if ((await this.previewUpdate({ projectId: input.projectId, worktreeId: input.worktreeId, mode: input.mode })).consent !== input.consent) throw changed;
      await guard(input.worktree);
      const archived = await archive(input.worktree);
      // Replayed commits go to the object database first: until the branch moves, nothing a user sees has changed.
      let tip = input.targetHead;
      for (const step of input.replay) tip = await this.replayCommit(root, step, tip);
      operation = this.updateFinish(operation, 'applying', 'Moving the task branch; the old tip is kept first.', tip);
      await guard(input.worktree);
      // Consent covered this exact uncommitted content; an edit since then, even during the archive step, is never discarded.
      if (input.lost) {
        if (await worktreeFingerprint(root) !== input.lost.fingerprint) throw changed;
        await this.assertResetPaths(root, await trackedChanges(root));
        await guard(input.worktree); // recheck controller ownership after the final content inspection
      }
      attempted = true;
      await gitWith(['-C', root, '-c', 'core.hooksPath=/dev/null', 'update-ref', '--stdin'], { input: `create ${input.recoveryRef} ${input.head}\n` });
      if (input.lost?.changes) await git(['-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', 'reset', '--quiet', '--hard', 'HEAD']);
      await git(['-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', 'checkout', '--quiet', '--no-overwrite-ignore', '--no-recurse-submodules', '-B', input.branch, tip]);
      if (!await this.updatedExactly(operation, true)) throw new Error('Update verification failed.');
      const target = input.targetRef.replace('refs/heads/', ''); const steps = input.replay.length;
      const done = input.mode === 'reset' ? `Reset ${input.branch} to ${target} at ${short(input.targetHead)}${input.lost?.changes ? `, discarding ${input.lost.changes} uncommitted change${input.lost.changes === 1 ? '' : 's'}` : ''}.`
        : `${input.mode === 'rebase' ? 'Rebased' : 'Updated'} ${input.branch} ${steps ? `by replaying ${steps} commit${steps === 1 ? '' : 's'} onto` : 'to'} ${target} at ${short(input.targetHead)}; it is now ${short(tip)}.`;
      return this.updateFinish(operation, 'updated', `${done} The old tip ${short(input.head)} is kept at ${input.recoveryRef}${archived ? `, and ${archived} handoff commit${archived === 1 ? ' was' : 's were'} archived in the journal` : ''}. The directory, ${input.mode === 'reset' ? 'untracked and ' : ''}ignored files and agents are unchanged; give agents fresh instructions for the new baseline.`);
    } catch (error) {
      return this.updateFinish(operation, attempted ? 'uncertain' : 'failed', attempted
        ? `The ${input.mode ?? 'update'} or its verification is uncertain. ${messageOf(error)} Inspect ${root}; the old tip is kept at ${input.recoveryRef} if it was created. Nothing is retried or rolled back.` : messageOf(error));
    }
  }
  /** Read-only inspection of an uncertain update. The recorded result, even under later commits, completes it; a branch still at its
   * old tip in a clean checkout releases it as failed once writers are settled; anything else keeps the owner. Nothing is changed. */
  async reconcileUpdate(requestId: string, guard: (worktree: WorktreeIdentity) => Promise<void>): Promise<WorktreeUpdate> {
    const operation = this.store.worktreeUpdates().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Update operation not found.', 404);
    if (operation.status !== 'uncertain') return operation;
    const { input } = operation; const root = input.worktree.root;
    try {
      if (await this.updatedExactly(operation, false)) return this.updateFinish(operation, 'updated', `Update verified. The old tip is kept at ${input.recoveryRef}; no Git changes were made by inspection.`);
      const tip = (await gitAnswer(['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}^{commit}`])).stdout.trim();
      const kept = (await gitAnswer(['-C', root, 'rev-parse', '--verify', '--quiet', `${input.recoveryRef}^{commit}`])).stdout.trim() === input.head;
      // A reset target may already be in the old history. Its ancestry then proves nothing about whether the reset ran,
      // even if new task commits were added afterwards; only the exact-result or unchanged-checkout checks can release it.
      // Likewise a reset that dropped commits leaves the old tip off the branch: one that still contains it was merged by hand.
      if (operation.commit && tip && kept
        && (input.mode !== 'reset' || (await gitAnswer(['-C', root, 'merge-base', '--is-ancestor', operation.commit, input.head])).code === 1)
        && (input.mode !== 'reset' || !input.lost?.commits || (await gitAnswer(['-C', root, 'merge-base', '--is-ancestor', input.head, tip])).code === 1)
        && (await gitAnswer(['-C', root, 'merge-base', '--is-ancestor', operation.commit, tip])).code === 0 && await this.replayedChain(root, operation.commit, input))
        return this.updateFinish(operation, 'updated', `Update verified; ${input.branch} has moved on since. The old tip is kept at ${input.recoveryRef}; no Git changes were made by inspection.`);
      await assertGitInspection(root, []);
      const state = await branchState(root);
      if (state.branch === input.branch && state.head === input.head && tip === input.head) {
        // The branch never moved. A reset may still have discarded the uncommitted changes, a definite outcome that also releases it.
        const untouched = input.lost ? await worktreeFingerprint(root) === input.lost.fingerprint : state.clean;
        const discarded = !!input.lost && !untouched && !(await trackedChanges(root)).length;
        if (untouched || discarded) {
          await guard(input.worktree);
          return this.updateFinish(operation, 'failed', `${discarded ? `${input.branch} is still at ${short(input.head)}: its uncommitted changes were discarded, but the branch did not move.` : `${input.branch} is unchanged at ${short(input.head)}; nothing was ${input.mode === 'reset' ? 'reset' : 'updated'}.`}${kept ? ` The recovery ref ${input.recoveryRef} was created and is kept; delete it yourself when you no longer need it.` : ''} Preview again if needed.`);
        }
      }
    } catch { /* Missing evidence retains ownership. */ }
    return operation;
  }
  /** Read-only: renaming this task branch in place. Uncommitted work is pinned by fingerprint and carried unchanged. `sessions` names the
   * app-launched tmux sessions that follow the branch; their renames are part of the confirmed commands. */
  async previewRename(raw: WorktreeRenameInput, sessions?: SessionRenames): Promise<WorktreeRenamePreview> {
    const input = parseRenamePreview(raw);
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes cannot rename real Git branches.', 409);
    const { tree, primary } = await this.taskWorktree(input.projectId, input.worktreeId, 'renamed');
    if (input.newBranch === tree.branch) throw new AppError('RENAME_SAME', `${tree.branch} already has that name.`, 409);
    if (integrationNames(primary, this.config.integrationBranches).includes(input.newBranch)) throw new AppError('INTEGRATION_BRANCH', `${input.newBranch} is an integration branch name. Choose a task branch name.`, 409);
    await validateNewBranch(tree.path, input.newBranch);
    // Loose refs share one directory tree: a/b cannot coexist with a, and case-only differences collide on case-insensitive disks.
    const others = (await git(['-C', tree.path, 'for-each-ref', '--format=%(refname)', 'refs/heads/'])).split('\n').filter(Boolean).map((ref) => ref.slice('refs/heads/'.length)).filter((name) => name !== tree.branch);
    const clash = others.find((name) => name.toLowerCase() === input.newBranch.toLowerCase() || name.startsWith(`${input.newBranch}/`) || input.newBranch.startsWith(`${name}/`));
    if (clash) throw new AppError('RENAME_CONFLICT', `${input.newBranch} conflicts with the existing branch ${clash}. Choose another name.`, 409);
    const copy = await publishedCopy(tree.path, tree.branch);
    if (copy) throw new AppError('RENAME_PUBLISHED', `${tree.branch} also exists as ${copy}; a local rename would leave that copy under the old name, and the app never pushes. Rename it by hand.`, 409);
    const busy = await operationInProgress(tree.path);
    if (busy) throw new AppError('RENAME_UNSUPPORTED', `A ${busy} is in progress in this worktree. Finish or abort it yourself, then Recheck.`, 409);
    const state = await branchState(tree.path);
    if (state.branch !== tree.branch || state.head !== tree.head) throw new AppError('WORKTREE_CHANGED', 'The task worktree changed during inspection. Recheck.', 409);
    const names = this.branchNames(input.projectId, input.worktreeId, tree.branch);
    const checkpoints = this.store.worktreeIntegrations().filter((op) => op.status === 'integrated' && !op.retired && op.input.projectId === input.projectId && op.input.worktreeId === input.worktreeId && names.has(op.input.branch)).length;
    const renames = await sessions?.(input.worktreeId, input.newBranch) ?? [];
    if (renames.length > 9) throw new AppError('RENAME_SESSIONS', `${renames.length} app-launched tmux sessions in this worktree would be renamed; close some, then preview again.`, 409);
    return { ...input, requestId: randomUUID(), worktree: tree.identity, branch: tree.branch, head: tree.head, fingerprint: await worktreeFingerprint(tree.path),
      dirty: !state.clean, checkpoints, commands: [`git -C ${tree.path} branch -m ${tree.branch} ${input.newBranch}`, ...renames.map((r) => `${SESSION_RENAME}${r.from} ${r.to}`)] };
  }
  private renameFinish(operation: WorktreeRename, status: WorktreeRename['status'], message: string): WorktreeRename {
    const updated = { ...operation, status, message, updatedAt: new Date().toISOString() };
    this.store.db.transaction(() => {
      if (status === 'renamed') this.store.updateWorkspace(operation.input.projectId, operation.input.worktree.root, { expectedBranch: operation.input.newBranch }, operation.input.worktree);
      this.store.saveWorktreeRename(updated);
    })(); return updated;
  }
  private async renamedExactly(operation: WorktreeRename): Promise<boolean> {
    const { input } = operation; const root = input.worktree.root;
    try {
      const tip = async (name: string) => (await gitAnswer(['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).stdout.trim();
      return await tip(input.newBranch) === input.head && !await tip(input.branch)
        && (await gitAnswer(['-C', root, 'symbolic-ref', '--quiet', 'HEAD'])).stdout.trim() === `refs/heads/${input.newBranch}`
        && sameWorktree(await resolveWorktree(root), input.worktree);
    } catch { return false; }
  }
  /** One confirmed `git branch -m`. The whole preview, including the content fingerprint, must still hold immediately before it.
   * `follow` then applies the confirmed session renames; its outcome is reported and never makes the verified Git rename uncertain. */
  async rename(raw: WorktreeRenameConfirm, guard: (worktree: WorktreeIdentity) => Promise<void>, sessions?: SessionRenames,
    follow?: (input: WorktreeRenameConfirm, renames: { from: string; to: string }[]) => Promise<string>): Promise<WorktreeRename> {
    const input = parseRename(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeRenames().find((op) => op.input.requestId === input.requestId);
    if (existing) {
      if (!isDeepStrictEqual(existing.input, input)) throw new AppError('ID_CONFLICT', 'This rename ID belongs to a different request.', 409);
      return existing;
    }
    const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const operation: WorktreeRename = { input, status: 'applying', message: 'Checking the confirmed branch rename.', updatedAt: new Date().toISOString() };
    this.store.db.transaction(() => {
      if (this.store.worktreeRenames().some((op) => op.input.requestId === input.requestId)) throw new AppError('ID_CONFLICT', 'This rename ID was already claimed. Inspect its result.', 409);
      if (this.projectHeld(input.projectId)) throw new AppError('PROJECT_SETUP_BUSY', 'Another worktree operation owns this project. Inspect its result first.', 409);
      if (this.store.indexOwned(input.worktree.indexPath) || this.store.activeFor(input.worktree.root)) throw new AppError('WORKTREE_BUSY', 'A run or unresolved delivery owns this worktree. Let it finish or take over first.', 409);
      this.persist(project.id); this.store.saveWorktreeRename(operation);
    }).immediate();
    // Keep the verified arguments instead of parsing them back out of the displayed commands.
    let renames: { from: string; to: string }[] = [];
    const unchanged = async () => {
      const preview = await this.previewRename({ projectId: input.projectId, worktreeId: input.worktreeId, newBranch: input.newBranch }, async (id, branch) => {
        renames = await sessions?.(id, branch) ?? [];
        return renames;
      });
      return isDeepStrictEqual({ ...preview, requestId: input.requestId, confirm: true }, input);
    };
    let attempted = false;
    try {
      if (!await unchanged()) throw new AppError('WORKTREE_CHANGED', 'The branch, its commit or the uncommitted work changed. Preview and confirm again.', 409);
      await guard(input.worktree);
      if (!await unchanged()) throw new AppError('WORKTREE_CHANGED', 'The worktree changed during rename checks.', 409);
      await guard(input.worktree); // recheck controller ownership after the final inspection
      attempted = true;
      await git(['-C', input.worktree.root, '-c', 'core.hooksPath=/dev/null', 'branch', '-m', input.branch, input.newBranch]);
      if (!await this.renamedExactly(operation)) throw new Error('Rename verification failed.');
      const followed = follow ? await follow(input, renames).catch((error) => ` Session renames were not attempted: ${messageOf(error)}`) : '';
      return this.renameFinish(operation, 'renamed', `Renamed ${input.branch} to ${input.newBranch}. The directory and files are unchanged${input.checkpoints ? '; squash batches continue from the recorded boundary' : ''}.${followed}`);
    } catch (error) {
      return this.renameFinish(operation, attempted ? 'uncertain' : 'failed', attempted
        ? `The rename or its verification is uncertain. ${messageOf(error)} Inspect the branches in ${input.worktree.root}; nothing is retried.` : messageOf(error));
    }
  }
  async reconcileRename(requestId: string): Promise<WorktreeRename> {
    const operation = this.store.worktreeRenames().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Rename operation not found.', 404);
    if (operation.status !== 'uncertain') return operation;
    const { input } = operation; const root = input.worktree.root;
    try {
      if (await this.renamedExactly(operation)) return this.renameFinish(operation, 'renamed', `Rename to ${input.newBranch} verified; no Git changes were made by inspection.`);
      const tip = async (name: string) => (await gitAnswer(['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).stdout.trim();
      if (await tip(input.branch) === input.head && !await tip(input.newBranch) && (await gitAnswer(['-C', root, 'symbolic-ref', '--quiet', 'HEAD'])).stdout.trim() === `refs/heads/${input.branch}`)
        return this.renameFinish(operation, 'failed', `${input.branch} still has its old name; nothing was renamed. Preview again if needed.`);
    } catch { /* Missing evidence retains ownership. */ }
    return operation;
  }

  /** Compare-and-set on the record `operation` was read as: a result computed from that snapshot, after Git and filesystem reads, never
   * overwrites a record that moved on meanwhile (an inspection overlapping a finish, or a finish overlapping a restart). The current
   * record is returned instead, so the caller reports what actually happened. */
  private discardFinish(operation: WorktreeDiscard, status: WorktreeDiscard['status'], message: string, branchRemains = false): WorktreeDiscard {
    const { branchRemains: _, ...rest } = operation;
    const updated: WorktreeDiscard = { ...rest, status, message, updatedAt: new Date().toISOString(), ...(branchRemains ? { branchRemains } : {}) };
    return this.store.db.transaction(() => {
      const current = this.store.worktreeDiscards().find((op) => op.input.requestId === operation.input.requestId);
      if (current && (current.status !== operation.status || current.updatedAt !== operation.updatedAt)) return current;
      if (status === 'discarded') {
        this.store.retireWorktreeIntegrations(operation.input.projectId, operation.input.worktreeId);
        this.store.updateWorkspace(operation.input.projectId, operation.input.worktree.root, { status: 'retired', retiredBy: { kind: 'discard', requestId: operation.input.requestId, at: updated.updatedAt } });
        retireCheckout(this.store.db, operation.input.worktree, 'discard', operation.input.requestId, updated.updatedAt);
      }
      this.store.saveWorktreeDiscard(updated); return updated;
    })();
  }
  /** Read-only: what a forced discard would lose. Dirty files and unintegrated commits are reported, not refused. */
  async previewDiscard(raw: WorktreeDiscardInput): Promise<WorktreeDiscardPreview> {
    const input = parseDiscardPreview(raw);
    if (this.config.mode === 'mock') throw new AppError('MOCK_WORKTREE', 'Simulated panes cannot discard real Git worktrees.', 409);
    const { tree, primary } = await this.taskWorktree(input.projectId, input.worktreeId, 'discarded');
    const state = await branchState(tree.path);
    if (state.head !== tree.head || state.branch !== tree.branch) throw new AppError('WORKTREE_CHANGED', 'The worktree changed during inspection. Recheck.', 409);
    const { targetRef, targetHead } = await this.integrationRef(tree.path, primary);
    const unmergedCommits = Number((await git(['-C', tree.path, 'rev-list', '--count', `${targetHead}..${tree.head}`])).trim());
    // Consent binds to the exact nonignored content, so editing an already dirty file after the preview is a change too.
    const fingerprint = await worktreeFingerprint(tree.path);
    const after = await branchState(tree.path);
    if (after.head !== tree.head || after.branch !== tree.branch || after.clean !== state.clean || after.changeCount !== state.changeCount) throw new AppError('WORKTREE_CHANGED', 'The worktree changed during inspection. Recheck.', 409);
    return { ...input, requestId: randomUUID(), worktree: tree.identity, branch: tree.branch, head: tree.head, targetRef, targetHead, dirty: !state.clean, changeCount: state.changeCount, fingerprint, unmergedCommits };
  }
  /** One confirmed forced removal plus branch deletion. Guard and archive are supplied by ControlPlane, as for removal. */
  async discard(raw: WorktreeDiscardConfirm, guard: (worktree: WorktreeIdentity) => Promise<void>, archive: (worktree: WorktreeIdentity) => Promise<number>, parent?: string): Promise<WorktreeDiscard> {
    const input = parseDiscard(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeDiscards().find((op) => op.input.requestId === input.requestId);
    if (existing) {
      if (!isDeepStrictEqual(existing.input, input)) throw new AppError('ID_CONFLICT', 'This discard ID belongs to a different request.', 409);
      return existing;
    }
    const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const operation: WorktreeDiscard = { input, status: 'applying', message: 'Checking the confirmed discard.', updatedAt: new Date().toISOString() };
    this.store.db.transaction(() => {
      if (this.projectHeld(input.projectId, parent ? { finish: parent, child: input.requestId } : undefined)) throw new AppError('PROJECT_SETUP_BUSY', 'Another worktree operation owns this project. Inspect its result first.', 409);
      this.persist(project.id); this.store.saveWorktreeDiscard(operation);
    }).immediate();
    const same = (checked: WorktreeDiscardPreview) => isDeepStrictEqual({ ...checked, requestId: input.requestId, confirmBranch: input.branch, confirm: true }, input);
    let attempted = false;
    try {
      if (!same(await this.previewDiscard({ projectId: input.projectId, worktreeId: input.worktreeId }))) throw new AppError('WORKTREE_CHANGED', 'The worktree, its files or its branch changed. Preview and confirm again.', 409);
      await guard(input.worktree);
      if (!same(await this.previewDiscard({ projectId: input.projectId, worktreeId: input.worktreeId }))) throw new AppError('WORKTREE_CHANGED', 'The worktree changed during discard checks.', 409);
      await guard(input.worktree);
      const archived = await archive(input.worktree);
      // The archive callback awaited Git too; the content must still be exactly what was confirmed before force applies.
      if (await worktreeFingerprint(input.worktree.root) !== input.fingerprint) throw new AppError('WORKTREE_CHANGED', 'The worktree content changed after the archive step. Preview and confirm again.', 409);
      attempted = true;
      await git(['--git-dir', project.commonDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'remove', '--force', '--', input.worktree.root]);
      await git(['--git-dir', project.commonDir, 'branch', '-D', '--', input.branch]);
      if (!await this.discardedExactly(operation)) throw new Error('Discard verification failed');
      this.store.clearRepository(input.worktree.root);
      return this.discardFinish(operation, 'discarded', `Discarded ${input.branch}: its worktree and branch are deleted. Run history is retained${archived ? `; ${archived} handoff commit${archived === 1 ? '' : 's'} archived in the journal` : ''}.`);
    } catch (error) {
      return this.discardFinish(operation, attempted ? 'uncertain' : 'failed', attempted
        ? 'Discard or its verification is uncertain. Inspect whether the directory and branch remain; nothing will be retried.' : messageOf(error));
    }
  }
  /** Read-only: which of the three things a discard deletes are still there. `branch` is the branch tip, or null once deleted. */
  private async discardEvidence(operation: WorktreeDiscard): Promise<{ directory: boolean; entry: boolean; branch: string | null }> {
    const { input } = operation; const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    return { directory: await exists(input.worktree.root), entry: (await worktrees(project)).some((w) => w.path === input.worktree.root || w.id === input.worktreeId),
      branch: (await git(['--git-dir', project.commonDir, 'for-each-ref', '--format=%(objectname)', '--', `refs/heads/${input.branch}`])).trim() || null };
  }
  private async discardedExactly(operation: WorktreeDiscard): Promise<boolean> {
    try { const found = await this.discardEvidence(operation); return !found.directory && !found.entry && !found.branch; } catch { return false; }
  }
  /** Inspection settles complete absence or the unchanged original; every partial state is reported and keeps the owner. When only the
   * branch is left at the confirmed head, the record offers a confirmed finish; nothing is deleted by inspection itself. */
  async reconcileDiscard(requestId: string): Promise<WorktreeDiscard> {
    const operation = this.store.worktreeDiscards().find((op) => op.input.requestId === requestId);
    if (!operation) throw new AppError('NOT_FOUND', 'Discard operation not found.', 404);
    if (operation.status !== 'uncertain') return operation;
    const { input } = operation;
    try {
      const found = await this.discardEvidence(operation);
      if (!found.directory && !found.entry && !found.branch) {
        this.store.clearRepository(input.worktree.root);
        return this.discardFinish(operation, 'discarded', 'Discard verified: the worktree and branch are gone. No Git changes were made by inspection.');
      }
      if (found.directory && found.entry) {
        const checked = await this.previewDiscard({ projectId: input.projectId, worktreeId: input.worktreeId });
        if (isDeepStrictEqual({ ...checked, requestId, confirmBranch: input.branch, confirm: true }, input)) return this.discardFinish(operation, 'failed', 'The original worktree and branch are still present. Nothing was discarded; use a new preview if needed.');
        return this.discardFinish(operation, 'uncertain', `The worktree is still present but its files or branch changed since the confirmed preview${found.branch ? '' : `, and the branch ${input.branch} is gone`}. Inspect the directory by hand; nothing is retried.`);
      }
      const state = `${found.directory ? 'The worktree directory still exists' : 'The worktree directory is gone'}, its Git worktree entry ${found.entry ? 'remains' : 'is gone'} and the branch ${input.branch} ${found.branch ? `still exists at ${found.branch.slice(0, 12)}` : 'is deleted'}.`;
      if (!found.directory && !found.entry && found.branch === input.head) return this.discardFinish(operation, 'uncertain', `${state} Only the branch deletion is left: confirm it below to finish this discard, or delete the branch by hand and inspect again.`, true);
      if (!found.directory && !found.entry) return this.discardFinish(operation, 'uncertain', `${state} The branch moved from the confirmed ${input.head.slice(0, 12)}, so the app will not delete it. Inspect it by hand; the discard settles once the branch is gone.`);
      return this.discardFinish(operation, 'uncertain', `${state} Inspect the host by hand (a stale entry needs \`git worktree prune\`); nothing is retried.`);
    } catch (error) { // Missing evidence retains ownership, but says so.
      return this.discardFinish(operation, 'uncertain', `Inspection could not settle this discard: ${messageOf(error)} Nothing is retried.`);
    }
  }
  /** The confirmed completion of a discard whose worktree is verified gone while its branch still sits at the confirmed head: the same
   * consent, re-verified live, and only `git branch -D` runs. Anything else present or a moved branch refuses without touching Git. */
  async finishDiscard(raw: WorktreeDiscardFinish): Promise<WorktreeDiscard> {
    const { requestId } = parseDiscardFinish(raw);
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled Git setup and terminal input.', 403);
    const existing = this.store.worktreeDiscards().find((op) => op.input.requestId === requestId);
    if (!existing) throw new AppError('NOT_FOUND', 'Discard operation not found.', 404);
    if (existing.status !== 'uncertain') return existing;
    const { input } = existing; const project = this.known.get(input.projectId);
    if (!project) throw new AppError('PROJECT_CHANGED', 'Recheck this project.', 409);
    const found = await this.discardEvidence(existing);
    if (found.directory || found.entry || found.branch !== input.head) throw new AppError('WORKTREE_CHANGED', 'This discard is not at the branch-only step. Inspect its result again.', 409);
    // Take the owner before Git so a concurrent finish or a restart cannot record over the outcome.
    const operation = this.store.db.transaction(() => {
      const current = this.store.worktreeDiscards().find((op) => op.input.requestId === requestId);
      if (current?.status !== 'uncertain') throw new AppError('PROJECT_SETUP_BUSY', 'This discard is already being finished. Inspect its result.', 409);
      return this.discardFinish(current, 'applying', `Deleting the remaining branch ${input.branch}.`);
    }).immediate();
    try {
      await git(['--git-dir', project.commonDir, 'branch', '-D', '--', input.branch]);
      if (!await this.discardedExactly(operation)) throw new Error('Discard verification failed');
      this.store.clearRepository(input.worktree.root);
      return this.discardFinish(operation, 'discarded', `Discarded ${input.branch}: its branch is deleted after the worktree. Run history is retained.`);
    } catch {
      return this.discardFinish(operation, 'uncertain', 'Branch deletion or its verification is uncertain. Inspect whether the branch remains; nothing will be retried.');
    }
  }
}
