import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { NoticeDestination } from '../../contracts/notices.ts';
import { noticeSignature, type Derived } from './derive.ts';

export interface Destination extends NoticeDestination { id: string; revision: number; hasToken: boolean }
export function destination(db: Database.Database): Destination | undefined {
  const row = db.prepare('SELECT value FROM notice_settings WHERE id=1').get() as { value: string } | undefined;
  return row && JSON.parse(row.value);
}

/** Called inside the reconciliation transaction, including for unchanged rows written by an older host. */
export function observeNotice(db: Database.Database, id: string, revision: number, issue: Derived | null, now: number) {
  const prev = db.prepare('SELECT * FROM notice_item_state WHERE id=?').get(id) as
    { revision: number; current: string | null; last: string | null; trigger: number | null } | undefined;
  const current = issue && noticeSignature(issue);
  if (prev?.revision === revision && current === prev.current) return;
  const changed = current && current !== prev?.last;
  const trigger = changed ? revision : prev?.trigger ?? null;
  db.prepare(`INSERT OR REPLACE INTO notice_item_state(id,revision,current,last,trigger) VALUES(?,?,?,?,?)`)
    .run(id, revision, current, current ?? prev?.last ?? null, trigger);
  if (!changed) return;
  const config = destination(db);
  if (config?.enabled) db.prepare(`INSERT INTO notice_outbox(id,kind,destination,revision,item,trigger,signature,status,at)
    VALUES(?,'issue',?,?,?,?,?,'queued',?) ON CONFLICT(item,trigger) DO NOTHING`)
    .run(randomUUID(),config.id,config.revision,id,revision,current,now);
}
