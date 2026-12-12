import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { LaunchBatch } from '../../src/contracts/launches.ts';
import type { WorktreeIdentity } from '../../src/contracts/workflow.ts';
import type { ListedPane } from '../../src/server/adapters/terminal.ts';
import type { Store } from '../../src/server/store.ts';

/** In tmux mode only explicitly managed panes can join a workspace group. The adapter simulates the CLI. */
export function recordManagedPanes(store: Store, worktree: WorktreeIdentity, panes: ListedPane[], commonDir = worktree.gitDir) {
  const createdAt = new Date().toISOString(), executable = realpathSync(process.execPath);
  const batch: LaunchBatch = {
    requestId: randomUUID(), previewDigest: 'fixture', createdAt,
    items: panes.map(({ identity, command }, i) => ({
      id: randomUUID(), projectId: 'fixture', worktreeId: 'fixture', worktree, commonDir,
      branch: null, head: 'a'.repeat(40), executable, environmentDigest: 'fixture',
      profile: { id: randomUUID(), revision: 1, label: command, executable, args: [], adapterHint: command === 'codex' ? 'codex' : 'claude', enabled: true },
      identity, sessionName: `fixture-${i}`, sessionId: `$${i}`, windowId: `@${i}`, placeholder: null,
      status: 'running', phase: 'observed', message: 'Managed fixture pane.', updatedAt: createdAt,
    })),
  };
  store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?)').run(batch.requestId, JSON.stringify(batch));
}
