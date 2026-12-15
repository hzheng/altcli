import { noteSetup, noting } from './attention/sources.ts';
import Database from "better-sqlite3";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentId, CommandRecord, HostPreferences, HostPreferenceUpdate, RelayPair, Reservation, SessionRegistration, TurnEvent } from "../contracts/api.ts";
import { AppError } from "../core/errors.ts";
import { sameRequest, sameTmuxPane, suggestAgentType } from "../core/policy.ts";
import type { Group } from "../contracts/implementation.ts";
import type { LaunchBatch, LaunchInstance } from "../contracts/launches.ts";
import type { WorktreeIdentity } from "../contracts/workflow.ts";
import type { CollaborationPreferences, ManagedWorkspace, ProjectRecord, TaskFinish, WorktreeCreation, WorktreeDiscard, WorktreeIntegration, WorktreeRemoval, WorktreeRename, WorktreeUpdate } from '../contracts/projects.ts';
import { migrateAgents } from './agent-records.ts';
import { planRegistry, REGISTRY_SCHEMA, STORE_SCHEMA, settlementBlockers, upgradeBlocked } from './upgrade.ts';
export { STORE_SCHEMA } from './upgrade.ts';
export class Store {
  attentionSignal: (() => void) | null = null;
  readonly db: Database.Database;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const path = join(directory, "altcli.sqlite3");
    this.db = new Database(path);
    chmodSync(path, 0o600);
    this.db.pragma("busy_timeout = 5000");
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > STORE_SCHEMA) { this.db.close(); throw new Error("Unsupported database version. Do not downgrade this store."); }
    // ADR-0024: upgrade a pre-registry store only from a settled state, checked before anything here writes. Every upgrade keeps a
    // private copy of the old schema, since a newer schema refuses older binaries and rollback is a backup restoration.
    if (version >= 1 && version < STORE_SCHEMA) {
      if (version < REGISTRY_SCHEMA) {
        const blockers = settlementBlockers(this.db);
        if (blockers.length) { this.db.close(); throw upgradeBlocked(version, blockers); }
      }
      const backup = join(directory, `altcli-schema-${version}-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite3`);
      this.db.prepare("VACUUM INTO ?").run(backup);
      chmodSync(backup, 0o600);
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("fullfsync = ON");
    this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pairs (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS reservations (repository TEXT PRIMARY KEY, active_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS interactions (id TEXT PRIMARY KEY, repository TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS keyboard_sessions (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS terminal_decisions (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS launch_profiles (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS launches (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS directory_adoptions (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS launch_reservations (index_path TEXT PRIMARY KEY, launch_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS agent_records (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery_attempts (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, predecessor_launch_id TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(agent_id, predecessor_launch_id));
        CREATE TABLE IF NOT EXISTS hook_spool_cursors (stream TEXT PRIMARY KEY, seq INTEGER NOT NULL, gap TEXT);
        CREATE TABLE IF NOT EXISTS agent_activity (stream TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS checkpoints (run_id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS checkpoint_decisions (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cli_defaults (cli TEXT PRIMARY KEY, path TEXT, revision INTEGER NOT NULL, updatedAt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cli_upgrades (id TEXT PRIMARY KEY, cli TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS active_cli_upgrade ON cli_upgrades((1)) WHERE status IN ('applying','uncertain');
        CREATE TABLE IF NOT EXISTS host_preferences (id INTEGER PRIMARY KEY CHECK(id=1), auto_recovery INTEGER NOT NULL, stage_relay INTEGER NOT NULL);
        -- Additive: defaults for a project's next runs; older binaries ignore it, so the schema version is unchanged.
        CREATE TABLE IF NOT EXISTS collaboration_preferences (project_id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worktree_creations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worktree_removals (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worktree_integrations (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worktree_discards (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS task_finishes (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worktree_updates (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worktree_renames (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS attachment_refs (attachment_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (attachment_id, kind, ref_id));
        CREATE TABLE IF NOT EXISTS managed_workspaces (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS notice_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS notice_item_state (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, current TEXT, last TEXT, trigger INTEGER);
        CREATE TABLE IF NOT EXISTS notice_outbox (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, destination TEXT NOT NULL, revision INTEGER NOT NULL,
          item TEXT, trigger INTEGER, signature TEXT, status TEXT NOT NULL, at INTEGER NOT NULL,
          claim TEXT, claimed INTEGER, code TEXT NOT NULL DEFAULT '', messageId TEXT, UNIQUE(item,trigger)
        );
        CREATE INDEX IF NOT EXISTS notice_pending ON notice_outbox(status,at);
        CREATE TABLE IF NOT EXISTS background_qualifications (id TEXT PRIMARY KEY, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS active_qualification ON background_qualifications((1)) WHERE status IN ('running','interrupted');
        CREATE TABLE IF NOT EXISTS attention_sources (source TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, version INTEGER NOT NULL, pending INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS attention_items (id TEXT PRIMARY KEY, key TEXT NOT NULL, status TEXT NOT NULL, fingerprint TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS attention_open_key ON attention_items(key) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS attention_items_order ON attention_items(status, updated_at);
        CREATE TABLE IF NOT EXISTS background_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS background_attempts (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, admitted_at TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS background_versions (item_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS background_candidates (item_id TEXT PRIMARY KEY, version INTEGER NOT NULL, since TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS background_admissions (id TEXT PRIMARY KEY, at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS background_permissions (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS background_actions (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, item_id TEXT NOT NULL, status TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS background_action_digest ON background_actions(digest);
        CREATE TABLE IF NOT EXISTS background_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, action_id TEXT, attempt_id TEXT, message TEXT NOT NULL, detail TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS managed_workspace_path ON managed_workspaces(path) WHERE status <> 'retired';
        CREATE UNIQUE INDEX IF NOT EXISTS worktree_creation_owner ON worktree_creations(project_id) WHERE status IN ('applying', 'uncertain');
        CREATE INDEX IF NOT EXISTS interactions_repository ON interactions(repository);
        CREATE INDEX IF NOT EXISTS interactions_run ON interactions(json_extract(value, '$.input.runId'));
      `);
      if (version === 1) this.migrateFromV1();
      if (version < 5) for (const pair of this.pairs()) this.saveGroup({ id: pair.id, name: pair.name, repository: pair.repository,
        cwd: null, members: pair.sessions, revision: 1, createdAt: pair.createdAt, legacyPairId: pair.id });
      if (version < 18) {
        for (const row of this.db.prepare('SELECT id,value FROM keyboard_sessions').all() as { id: string; value: string }[]) {
          const prior = JSON.parse(row.value);
          const writer = { connectionId: prior.connectionId, clientInstanceId: prior.clientInstanceId, generation: prior.generation,
            target: prior.target, identity: null, sessionId: null, revision: prior.revision, live: false, bytes: prior.bytes, inputMayHaveOccurred: prior.inputMayHaveOccurred };
          const next = { ...prior, writers: [writer], targets: [prior.target], live: false, recoveryRequired: !!(prior.live || prior.reconciliationRequired),
            reconciliationRequired: !!(prior.live || prior.reconciliationRequired) };
          this.db.prepare('UPDATE keyboard_sessions SET value=? WHERE id=?').run(JSON.stringify(next), row.id);
        }
      }
      if (version < REGISTRY_SCHEMA) {
        const plan = planRegistry(this.db);
        for (const project of plan.projects) this.saveProject(project);
        for (const workspace of plan.workspaces) this.saveManagedWorkspace(workspace);
        for (const batch of plan.launches) this.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch), batch.requestId);
      }
      // 18: older servers must not interpret a concurrent manual-input period. 19: nor dispatch runs without their pinned images.
      // 20: nor ignore recorded repositories and task workspaces. 21: nor ignore scoped keyboard authority.
      // 22: nor treat Background assistant profiles as workspace agents, or ignore attention records.
      if (version < 21) for (const row of this.db.prepare('SELECT id,value FROM keyboard_sessions').all() as { id: string; value: string }[]) {
        const prior = JSON.parse(row.value);
        for (const writer of prior.writers) delete writer.frames; // Legacy periods lack per-generation receipts.
        this.db.prepare('UPDATE keyboard_sessions SET value=? WHERE id=?').run(JSON.stringify({ ...prior, scope: null }), row.id);
      }
      if (version < 25) migrateAgents(this.db);
      this.db.exec(`PRAGMA user_version = ${STORE_SCHEMA}`);
    })();
  }
  /** v1 had one global reservation in `control` and sessions without agentType. */
  private migrateFromV1(): void {
    for (const session of this.sessions()) {
      if (!session.agentType) this.db.prepare("UPDATE sessions SET value=? WHERE id=?").run(JSON.stringify({ ...session, agentType: suggestAgentType(session.expectedCommand) }), session.id);
    }
    const row = this.db.prepare("SELECT active_id FROM control WHERE id=1").get() as { active_id: string | null } | undefined;
    if (row?.active_id) {
      const command = this.get(row.active_id);
      const repository = this.sessions().find((s) => s.id === command?.agentId)?.repository ?? "(unknown)";
      this.db.prepare("INSERT OR IGNORE INTO reservations(repository, active_id) VALUES (?,?)").run(repository, row.active_id);
    }
    this.db.exec("DROP TABLE control");
  }
  close(): void { this.db.close(); }
  projects(): ProjectRecord[] {
    return (this.db.prepare('SELECT value FROM projects ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveProject(project: ProjectRecord): void {
    this.db.prepare('INSERT INTO projects(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(project.id, JSON.stringify(project));
  }
  initializeHostPreferences(defaults: HostPreferences): HostPreferences {
    this.db.prepare('INSERT OR IGNORE INTO host_preferences(id,auto_recovery,stage_relay) VALUES(1,?,?)')
      .run(Number(defaults.autoRecovery), Number(defaults.legacyEnabled));
    const row = this.db.prepare('SELECT auto_recovery, stage_relay FROM host_preferences WHERE id=1').get() as { auto_recovery: number; stage_relay: number };
    return { autoRecovery: Boolean(row.auto_recovery), legacyEnabled: Boolean(row.stage_relay) };
  }
  saveHostPreference({ setting, enabled }: HostPreferenceUpdate): void {
    const sql = setting === 'autoRecovery' ? 'UPDATE host_preferences SET auto_recovery=? WHERE id=1' : 'UPDATE host_preferences SET stage_relay=? WHERE id=1';
    this.db.prepare(sql).run(Number(enabled));
  }
  collaborationPreferences(projectId: string): CollaborationPreferences | undefined {
    const row = this.db.prepare('SELECT value FROM collaboration_preferences WHERE project_id=?').get(projectId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  saveCollaborationPreferences(preferences: CollaborationPreferences): void {
    this.db.prepare('INSERT INTO collaboration_preferences(project_id,value) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET value=excluded.value').run(preferences.projectId, JSON.stringify(preferences));
  }
  /** Recorded task workspaces in creation order, retired ones included. */
  managedWorkspaces(): ManagedWorkspace[] {
    return (this.db.prepare('SELECT value FROM managed_workspaces ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveManagedWorkspace(workspace: ManagedWorkspace): void {
    this.db.prepare('INSERT INTO managed_workspaces(id,project_id,path,status,value) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,value=excluded.value')
      .run(workspace.id, workspace.projectId, workspace.path, workspace.status, JSON.stringify(workspace));
  }
  /** The recorded, not yet retired workspace at a project path. At most one exists per path. */
  liveWorkspace(projectId: string, path: string): ManagedWorkspace | undefined {
    return this.managedWorkspaces().find((w) => w.projectId === projectId && w.path === path && w.status !== 'retired');
  }
  /** A verified creation records its workspace. A record still live at that path describes a worktree that is necessarily gone,
   * because creation refuses an existing destination; it is retired as superseded, never reused. Call within the creation's transaction. */
  recordWorkspace(workspace: ManagedWorkspace): void {
    const previous = this.liveWorkspace(workspace.projectId, workspace.path);
    if (previous) this.saveManagedWorkspace({ ...previous, status: 'retired', retiredBy: { kind: 'superseded', requestId: workspace.id, at: workspace.createdAt }, updatedAt: workspace.createdAt });
    this.saveManagedWorkspace(workspace);
  }
  /** Applies a verified lifecycle result to the live workspace at that path; a checkout AltCLI did not create has none. With
   * `identity`, a record that proves a different worktree is left alone; retirement omits it, because the directory is gone either way. */
  updateWorkspace(projectId: string, path: string, change: Partial<ManagedWorkspace>, identity?: WorktreeIdentity): void {
    const workspace = this.liveWorkspace(projectId, path);
    if (!workspace || (identity && workspace.identity && !isDeepStrictEqual(workspace.identity, identity))) return;
    this.saveManagedWorkspace({ ...workspace, ...change, updatedAt: new Date().toISOString() });
  }
  worktreeCreations(): WorktreeCreation[] {
    return (this.db.prepare('SELECT value FROM worktree_creations ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveWorktreeCreation(operation: WorktreeCreation): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO worktree_creations(id,project_id,status,value) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,value=excluded.value')
        .run(operation.input.requestId, operation.input.projectId, operation.status, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'creation',operation),this.attentionSignal);
    }).immediate();
  }
  worktreeRemovals(): WorktreeRemoval[] {
    return (this.db.prepare('SELECT value FROM worktree_removals ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveWorktreeRemoval(operation: WorktreeRemoval): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO worktree_removals(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(operation.input.requestId, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'removal',operation),this.attentionSignal);
    }).immediate();
  }
  worktreeIntegrations(): WorktreeIntegration[] {
    return (this.db.prepare('SELECT value FROM worktree_integrations ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveWorktreeIntegration(operation: WorktreeIntegration): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO worktree_integrations(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(operation.input.requestId, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'integration',operation),this.attentionSignal);
    }).immediate();
  }
  /** Keep results for deduplication and history, but never reuse a removed worktree's batch boundary. */
  retireWorktreeIntegrations(projectId: string, worktreeId: string): void {
    for (const operation of this.worktreeIntegrations()) {
      if (operation.status === 'integrated' && !operation.retired && operation.input.projectId === projectId && operation.input.worktreeId === worktreeId) {
        this.saveWorktreeIntegration({ ...operation, retired: true });
      }
    }
  }
  worktreeDiscards(): WorktreeDiscard[] {
    return (this.db.prepare('SELECT value FROM worktree_discards ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveWorktreeDiscard(operation: WorktreeDiscard): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO worktree_discards(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(operation.input.requestId, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'discard',operation),this.attentionSignal);
    }).immediate();
  }
  worktreeUpdates(): WorktreeUpdate[] {
    return (this.db.prepare('SELECT value FROM worktree_updates ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveWorktreeUpdate(operation: WorktreeUpdate): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO worktree_updates(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(operation.input.requestId, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'update',operation),this.attentionSignal);
    }).immediate();
  }
  worktreeRenames(): WorktreeRename[] {
    return (this.db.prepare('SELECT value FROM worktree_renames ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  saveWorktreeRename(operation: WorktreeRename): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO worktree_renames(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(operation.input.requestId, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'rename',operation),this.attentionSignal);
    }).immediate();
  }
  /** An unsettled update or branch rename owns its checkout: runs must not start there, checked in the same transaction as their owner. */
  worktreeChangeHeld(root: string): boolean {
    return [...this.worktreeUpdates(), ...this.worktreeRenames()].some((op) => op.input.worktree.root === root && ['applying', 'uncertain'].includes(op.status));
  }
  /** Whether a run owns this index. The run ledger's table exists once a workflow store has opened this database. */
  indexOwned(indexPath: string): boolean {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_owners'").get()) return false;
    return !!this.db.prepare('SELECT 1 FROM workflow_owners WHERE lock_key=?').get(indexPath);
  }
  taskFinishes(): TaskFinish[] {
    return (this.db.prepare('SELECT value FROM task_finishes ORDER BY rowid').all() as { value: string }[]).map((row) => JSON.parse(row.value));
  }
  /** Compare-and-set: the stored revision must still be `expected` (0 for a new record), so a step is never claimed twice. */
  saveTaskFinish(operation: TaskFinish, expected: number): void {
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT value FROM task_finishes WHERE id=?').get(operation.requestId) as { value: string } | undefined;
      if ((row ? (JSON.parse(row.value) as TaskFinish).revision : 0) !== expected) throw new AppError('FINISH_CHANGED', 'This Finish branch operation changed meanwhile. Refresh and inspect it.', 409);
      this.db.prepare('INSERT INTO task_finishes(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(operation.requestId, JSON.stringify(operation));
      noting(() => noteSetup(this.db,'finish',operation),this.attentionSignal);
    }).immediate();
  }
  sessions(): SessionRegistration[] {
    // Registration order; an upsert keeps its row, so re-registering a worker does not move it.
    return (this.db.prepare("SELECT value FROM sessions ORDER BY rowid").all() as { value: string }[]).map((r) => JSON.parse(r.value) as SessionRegistration);
  }
  launchBatches(): LaunchBatch[] {
    return (this.db.prepare("SELECT value FROM launches ORDER BY rowid").all() as { value: string }[]).map(row => JSON.parse(row.value));
  }
  pairs(): RelayPair[] {
    return (this.db.prepare("SELECT value FROM pairs ORDER BY rowid").all() as { value: string }[]).map((r) => JSON.parse(r.value) as RelayPair);
  }
  groups(): Group[] {
    return (this.db.prepare('SELECT value FROM groups ORDER BY rowid').all() as { value: string }[]).map((r) => JSON.parse(r.value));
  }
  saveGroup(group: Group): void {
    this.db.prepare('INSERT INTO groups(id,value) VALUES (?,?)').run(group.id, JSON.stringify(group));
  }
  removeGroup(id: string): void { this.db.prepare('DELETE FROM groups WHERE id=?').run(id); }
  reservations(): Reservation[] {
    return (this.db.prepare("SELECT repository, active_id FROM reservations ORDER BY rowid").all() as { repository: string; active_id: string }[])
      .map((r) => ({ repository: r.repository, activeCommandId: r.active_id }));
  }
  activeFor(repository: string): string | null {
    return (this.db.prepare("SELECT active_id FROM reservations WHERE repository=?").get(repository) as { active_id: string } | undefined)?.active_id ?? null;
  }
  private assertNoTurn(repository: string, what: string): void {
    if (this.activeFor(repository)) throw new AppError("TURN_ACTIVE", `${repository} has a command in flight or an uncertain delivery; confirm it before ${what}.`, 409);
  }
  /** Only a completed in-place relaunch can supersede a registration on the same tmux pane.
   * Walk back through consecutive relaunches, including any that never needed a registration. */
  private duplicatePane(session: SessionRegistration, sessions: SessionRegistration[]) {
    const conflicts = sessions.filter(s => s.id !== session.id && sameTmuxPane(s.identity, session.identity));
    if (!conflicts.length) return;
    const exact = conflicts.find(s => s.identity.panePid === session.identity.panePid);
    if (exact) return exact;
    const launches = new Map<string, { requestId: string; item: LaunchInstance }>();
    for (const { requestId, items } of this.launchBatches()) for (const item of items) {
      if (item.identity && sameTmuxPane(item.identity, session.identity)) launches.set(item.id, { requestId, item });
    }
    const retired = new Set<string>();
    let current = [...launches.values()].find(({ item }) => !item.closed && isDeepStrictEqual(item.identity, session.identity));
    while (current?.item.relaunch && current.item.recreates && current.item.status === "running") {
      launches.delete(current.item.id);
      const prior = launches.get(current.item.recreates.launchId);
      const closed = prior?.item.closed;
      if (!prior?.item.identity || !closed || !("recoveryId" in closed) || closed.recoveryId !== current.requestId ||
          !isDeepStrictEqual(prior.item.identity, current.item.placeholder)) break;
      retired.add(prior.item.identity.panePid);
      current = prior;
    }
    return conflicts.find(s => !retired.has(s.identity.panePid));
  }
  /** Returns true when an existing registration with the same id was replaced. */
  saveSession(session: SessionRegistration): boolean {
    return this.db.transaction(() => {
      const sessions = this.sessions();
      const previous = sessions.find((s) => s.id === session.id);
      if (previous) this.assertNoTurn(previous.repository, "changing registrations");
      this.assertNoTurn(session.repository, "changing registrations");
      const duplicate = this.duplicatePane(session, sessions);
      if (duplicate) throw new AppError("DUPLICATE_PANE", `This pane is already registered as "${duplicate.label}".`, 409);
      const pair = previous && previous.repository !== session.repository ? this.pairs().find((p) => p.sessions.includes(session.id)) : undefined;
      if (previous && previous.repository !== session.repository && this.groups().some((g) => g.members.includes(session.id))) throw new AppError('IN_GROUP', 'Remove this agent from its group before moving repositories.', 409);
      if (pair) throw new AppError("IN_PAIR", `"${previous!.label}" belongs to the pair "${pair.name}" in ${previous!.repository}. Remove the pair before moving it to another repository.`, 409);
      this.db.prepare("INSERT INTO sessions(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value").run(session.id, JSON.stringify(session));
      return Boolean(previous);
    }).immediate();
  }
  removeSession(id: string): void {
    this.db.transaction(() => {
      const session = this.sessions().find((s) => s.id === id);
      if (!session) throw new AppError("NOT_REGISTERED", "No registration with this id.", 404);
      this.assertNoTurn(session.repository, "removing a registration");
      const pair = this.pairs().find((p) => p.sessions.includes(id));
      if (this.groups().some((g) => g.members.includes(id) && !g.legacyPairId)) throw new AppError('IN_GROUP', 'Remove the group before removing this agent.', 409);
      if (pair) throw new AppError("IN_PAIR", `"${session.label}" belongs to the pair "${pair.name}". Remove the pair first.`, 409);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
    }).immediate();
  }
  savePair(pair: RelayPair): void {
    this.db.transaction(() => {
      this.assertNoTurn(pair.repository, "changing pairs");
      if (this.pairs().some((p) => p.id === pair.id)) throw new AppError("PAIR_EXISTS", `A pair named "${pair.name}" already exists. Remove it first.`, 409);
      this.db.prepare("INSERT INTO pairs(id,value) VALUES (?,?)").run(pair.id, JSON.stringify(pair));
    }).immediate();
  }
  /** Forget every pair and registration on one worktree in one transaction. Refuses while a command is in flight or an
   * uncertain delivery holds it. Command history and hook events are kept; no process is touched. */
  clearRepository(repository: string): { sessions: AgentId[]; pairs: string[]; groups: string[] } {
    return this.db.transaction(() => {
      this.assertNoTurn(repository, "resetting a workspace");
      const pairs = this.pairs().filter((p) => p.repository === repository).map((p) => p.id);
      const groups = this.groups().filter((g) => g.repository === repository).map((g) => g.id);
      for (const id of groups) this.removeGroup(id);
      const sessions = this.sessions().filter((s) => s.repository === repository).map((s) => s.id);
      for (const id of pairs) this.db.prepare("DELETE FROM pairs WHERE id=?").run(id);
      for (const id of sessions) this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
      return { sessions, pairs, groups };
    }).immediate();
  }
  removePair(id: string): void {
    this.db.transaction(() => {
      const pair = this.pairs().find((p) => p.id === id);
      if (!pair) throw new AppError("NOT_FOUND", "No pair with this id.", 404);
      this.assertNoTurn(pair.repository, "removing a pair");
      this.db.prepare("DELETE FROM pairs WHERE id=?").run(id);
    }).immediate();
  }
  get(id: string): CommandRecord | undefined {
    const row = this.db.prepare("SELECT value FROM commands WHERE id=?").get(id) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as CommandRecord : undefined;
  }
  recent(): CommandRecord[] {
    // Stable append order avoids relying on wall-clock ordering.
    return (this.db.prepare("SELECT value FROM commands ORDER BY rowid DESC LIMIT 30").all() as { value: string }[]).map((r) => JSON.parse(r.value) as CommandRecord);
  }
  update(record: CommandRecord): void {
    this.db.prepare("UPDATE commands SET value=? WHERE id=?").run(JSON.stringify(record), record.id);
  }
  /** Reserves one worktree while a command is in flight or its delivery is uncertain. Different worktrees do not share an index and may run concurrently. */
  reserve(record: CommandRecord, repository: string): { record: CommandRecord; created: boolean } {
    return this.db.transaction(() => {
      const existing = this.get(record.id);
      if (existing) {
        if (!sameRequest(existing, record)) throw new AppError("ID_CONFLICT", "This request ID belongs to a different command.", 409);
        return { record: existing, created: false };
      }
      if (this.activeFor(repository)) throw new AppError("TURN_ACTIVE", `${repository} still has a command in flight or an uncertain delivery. Inspect its panes and confirm before sending another command there.`, 409);
      this.db.prepare("INSERT INTO commands(id,value) VALUES (?,?)").run(record.id, JSON.stringify(record));
      this.db.prepare("INSERT INTO reservations(repository, active_id) VALUES (?,?)").run(repository, record.id);
      return { record, created: true };
    }).immediate();
  }
  release(id: string): void {
    this.db.transaction(() => {
      const reservation = this.reservations().find((r) => r.activeCommandId === id);
      if (!reservation) throw new AppError("TURN_CHANGED", "This command no longer holds the worktree. Refresh the console.", 409);
      const record = this.get(id);
      if (!record || record.status === "recorded" || record.status === "sending") throw new AppError("DELIVERY_PENDING", "Delivery is still in progress.", 409);
      this.update({ ...record, releasedAt: new Date().toISOString() });
      this.db.prepare("DELETE FROM reservations WHERE repository=?").run(reservation.repository);
    }).immediate();
  }
  /** Appends a CLI lifecycle event and keeps the table bounded; the console only needs the latest per session. */
  addEvent(event: TurnEvent): void {
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO events(agent_id, value) VALUES (?,?)").run(event.agentId, JSON.stringify(event));
      this.db.prepare("DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 500)").run();
    }).immediate();
  }
  /** Latest event per registered session, plus the latest unmatched event so a misconfigured hook is visible. */
  latestTurns(): TurnEvent[] {
    return (this.db.prepare(`SELECT value FROM events WHERE id IN (
        SELECT MAX(id) FROM events GROUP BY COALESCE(agent_id, '')
      ) ORDER BY id`).all() as { value: string }[]).map((r) => ({ outcome: null, reason: null, outcomeState: "none", prompt: null, ...JSON.parse(r.value) } as TurnEvent)); // rows older than these fields
  }
  recoverInterrupted(): void {
    // Called only by the one backend instance.
    // Single host process only; a second server sharing this DB is unsupported.
    for (const reservation of this.reservations()) {
      const record = this.get(reservation.activeCommandId);
      if (!record) { this.db.prepare("DELETE FROM reservations WHERE repository=?").run(reservation.repository); continue; }
      if (["recorded", "sending"].includes(record.status)) this.update({ ...record, status: "uncertain", updatedAt: new Date().toISOString(), error: "Backend restarted during delivery. Inspect the terminal; this command will not be replayed." });
      // Release stale transport-only holds; WorkflowStore owns the separate execution lease.
      else if (record.status === "delivered" || record.status === "rejected") this.release(record.id);
    }
  }
}
