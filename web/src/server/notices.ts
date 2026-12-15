import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { NoticeReceipt, NoticeSettings, NoticeTest, NoticeUpdate } from '../contracts/notices.ts';
import type { AttentionItem } from '../contracts/attention.ts';
import { noticeProblem } from '../core/notices.ts';
import { AppError } from '../core/errors.ts';
import { requireOwner } from './background/action-context.ts';
import { destination, type Destination } from './attention/notices.ts';
import type { AttentionService } from './attention/service.ts';
import type { Config } from './config.ts';
import { credential, retireCredentials } from './notice-credentials.ts';
import { failure, publish } from './notice-publish.ts';

const HOUR = 3600_000, LIMIT = 20, KEEP = 7 * 24 * HOUR;
const fields = 'id,kind,revision,at,status,code,messageId';
const history = "status IN ('sent','failed','skipped','uncertain') AND destination<>''";
const conflict = () => new AppError('NOTICE_CHANGED','Notice settings changed. Reload before continuing.',409);
interface Claim { id: string; claim: string; config: Destination; title: string; message: string; item?: string }
interface Pending { id: string; item: string; status: string; signature: string; current: string | null; value: string; pending: number }
export class NoticeService {
  private readonly attention: AttentionService;
  private readonly config: Config;
  private readonly now: () => number;
  private readonly post: typeof publish;
  private active?: Promise<void>;
  private readonly testing = new Set<Promise<void>>();
  private stopped = false;
  private rerun = false;
  constructor(attention: AttentionService, config: Config, now = Date.now, post = publish) {
    this.attention = attention; this.config = config; this.now = now; this.post = post;
  }
  private get db() { return this.attention.db; }
  private current(): Destination {
    return destination(this.db) ?? { id:'', revision:0, enabled:false, details:false, hasToken:false,
      server:'', topic:'', consoleOrigin:this.config.allowedOrigins[0] ?? '' };
  }
  private used() {
    return (this.db.prepare('SELECT count(*) AS n FROM notice_outbox WHERE claimed>?').get(this.now()-HOUR) as {n:number}).n;
  }
  view(): NoticeSettings {
    requireOwner();
    const {id, ...settings} = this.current();
    const recent = this.db.prepare(`SELECT ${fields} FROM notice_outbox WHERE destination<>'' AND status NOT IN ('queued','overflow') AND at>=?
      ORDER BY at DESC,rowid DESC LIMIT 20`).all(this.now()-KEEP) as NoticeReceipt[];
    return {...settings, used:this.used(), limit:LIMIT, recent};
  }
  private cleanSecrets() {
    this.db.transaction(() => retireCredentials(this.config.dataDir,this.current().id)).immediate();
  }
  save(value: unknown) {
    requireOwner(this.config.inputEnabled);
    const b = value as NoticeUpdate, invalid = noticeProblem(b,this.config.allowedOrigins);
    if (invalid) throw new AppError('INVALID_INPUT',invalid);
    try {
      this.db.transaction(() => {
        const old = this.current();
        if (old.revision !== b.expectedRevision) throw conflict();
        const server = new URL(b.server).origin;
        if (b.credential === 'keep' && old.hasToken && old.server !== server)
          throw new AppError('NOTICE_ORIGIN','Clear or replace the token when changing servers.');
        const token = b.credential === 'keep' ? credential(this.config.dataDir,old) : b.credential === 'replace' ? b.token : undefined;
        if (token && token === this.config.token) throw new AppError('NOTICE_TOKEN','Use a separate publishing credential.');
        const next = {server,topic:b.topic,enabled:b.enabled,details:b.details,consoleOrigin:b.consoleOrigin,hasToken:!!token};
        if (Object.entries(next).every(([k,v]) => old[k as keyof Destination] === v) && (b.credential !== 'replace' ||
          (old.server === server && this.sameToken(old,token)))) return;
        this.attention.reconcile(true);
        const saved = {...next,id:randomUUID(),revision:old.revision+1};
        if (token) credential(this.config.dataDir,saved,token);
        this.db.prepare('INSERT OR REPLACE INTO notice_settings(id,value) VALUES(1,?)').run(JSON.stringify(saved));
        this.db.prepare("UPDATE notice_outbox SET status='skipped',code='destination' WHERE status IN ('queued','overflow')").run();
      }).immediate();
    } finally { this.cleanSecrets(); }
    return this.view();
  }
  private sameToken(old: Destination, token?: string) {
    try { return credential(this.config.dataDir,old) === token; } catch { return false; }
  }
  async test(value: unknown): Promise<NoticeReceipt> {
    requireOwner(this.config.inputEnabled);
    const b = value as NoticeTest;
    if (!b || typeof b.requestId !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(b.requestId) ||
      Object.keys(b).length !== 2 || !Number.isSafeInteger(b.expectedRevision)) throw new AppError('INVALID_INPUT','Supply request ID and saved revision.');
    const receipt = () => this.db.prepare(`SELECT ${fields} FROM notice_outbox WHERE id=?`).get(b.requestId) as NoticeReceipt | undefined;
    const claim = this.db.transaction(() => {
      const prev = receipt();
      if (prev) {
        if (prev.kind !== 'test' || prev.revision !== b.expectedRevision) throw conflict();
        return;
      }
      const config = this.current();
      if (this.stopped || !config.id || config.revision !== b.expectedRevision) throw conflict();
      if (this.used() >= LIMIT) throw new AppError('NOTICE_LIMIT','Hourly notice limit reached.',429);
      return this.synthetic(config,b.requestId,'test','Test notice','Phone notices are connected.');
    }).immediate();
    if (claim) {
      const task = this.send(claim);
      this.testing.add(task);
      try { await task; } finally { this.testing.delete(task); }
    }
    return receipt()!;
  }
  private synthetic(config: Destination,id: string,kind: 'test'|'summary',title: string,message: string): Claim {
    const claim = randomUUID(), at = this.now();
    this.db.prepare(`INSERT INTO notice_outbox(id,kind,destination,revision,status,at,claim,claimed) VALUES(?,?,?,?,'claimed',?,?,?)`)
      .run(id,kind,config.id,config.revision,at,claim,at);
    return {id,claim,config,title,message};
  }
  private claim(): Claim | undefined {
    return this.db.transaction(() => {
      const now = this.now(), config = this.current();
      this.db.prepare("UPDATE notice_outbox SET status='uncertain',code='interrupted' WHERE status='claimed' AND claimed<=?").run(now-20_000);
      this.db.prepare(`UPDATE notice_outbox AS q SET status='skipped',code='superseded'
        WHERE q.status IN ('queued','overflow') AND (q.at<? OR q.destination<>? OR NOT EXISTS
        (SELECT 1 FROM notice_item_state s WHERE s.id=q.item AND s.trigger=q.trigger AND s.last=q.signature))`)
        .run(now-KEEP,config.enabled ? config.id : '');
      // Keep only the idempotency receipt for old test IDs. They must never become usable for a second send.
      const expired = `${history} AND (at<? OR id NOT IN (SELECT id FROM notice_outbox
        WHERE ${history} ORDER BY at DESC,rowid DESC LIMIT 200))`;
      this.db.prepare(`UPDATE notice_outbox SET destination='',claim=NULL WHERE ${expired}`).run(now-KEEP);
      this.db.prepare("DELETE FROM notice_outbox WHERE destination='' AND kind<>'test' AND (claimed IS NULL OR claimed<=?)").run(now-HOUR);
      if (!config.enabled || !this.config.inputEnabled || this.stopped) return;
      const rows = this.db.prepare(`SELECT q.id,q.item,q.status,q.signature,s.current,a.value,m.pending
        FROM notice_outbox q JOIN notice_item_state s ON q.item=s.id JOIN attention_items a ON a.id=q.item
        JOIN attention_sources m ON a.key=m.source WHERE q.status IN ('queued','overflow') AND a.status='open'
          AND m.pending=0 AND m.version=json_extract(a.value,'$.sourceVersion') AND s.revision=json_extract(a.value,'$.revision')
          AND json_extract(a.value,'$.stale')=0 AND s.current=q.signature ORDER BY q.at,q.rowid`).all() as Pending[];
      if (!rows.length) return;
      if (this.used() >= LIMIT) {
        for (const row of rows) if (row.status === 'queued') this.db.prepare("UPDATE notice_outbox SET status='overflow' WHERE id=?").run(row.id);
        return;
      }
      const overflow = rows.filter(r => r.status === 'overflow');
      if (overflow.length) {
        for (const r of overflow) this.db.prepare("UPDATE notice_outbox SET status='skipped',code='summarized' WHERE id=?").run(r.id);
        return this.synthetic(config,randomUUID(),'summary','Attention needed',`${overflow.length} more open issues need your attention.`);
      }
      const row = rows[0]!, claim = randomUUID();
      const item = JSON.parse(row.value) as AttentionItem, subject = item.subject;
      const label = 'branch' in subject ? subject.branch : 'repository' in subject ? basename(subject.repository) : '';
      const title: string = JSON.parse(row.signature)[2];
      this.db.prepare("UPDATE notice_outbox SET status='claimed',claim=?,claimed=?,at=? WHERE id=?").run(claim,now,now,row.id);
      return {id:row.id,claim,config,item:item.id,title,message:config.details && label ? label.slice(0,100) : 'Open Attention in AltCLI.'};
    }).immediate();
  }
  private async send(job: Claim) {
    const {config} = job;
    let result = failure('configuration');
    try {
      const token = credential(this.config.dataDir,config);
      const {server,topic,enabled,details,consoleOrigin} = config;
      const body = JSON.stringify({topic,title:job.title,message:job.message,click:consoleOrigin+'/?attention'+(job.item ? '='+job.item : '')});
      if (!noticeProblem({server,topic,enabled,details,consoleOrigin,credential:'keep',expectedRevision:config.revision},this.config.allowedOrigins)
          && this.current().id === config.id && (!token || token !== this.config.token) && !this.stopped) {
        result = failure('transport',true);
        result = await this.post(server,body,token);
        if (result.messageId?.includes(this.config.token)) result = failure('receipt',true);
      }
    } catch { /* Never expose exception text, even for a preflight failure. */ }
    this.db.prepare(`UPDATE notice_outbox SET status=?,code=?,messageId=? WHERE id=? AND claim=? AND status='claimed'`)
      .run(result.status,result.code,result.messageId,job.id,job.claim);
  }
  start() {
    this.cleanSecrets();
    this.attention.afterReconcile = () => this.wake();
  }
  private wake() {
    if (this.stopped) return;
    if (this.active) { this.rerun = true; return; }
    this.active = Promise.resolve().then(() => this.drain()).catch(() => { /* Sweep repairs unclaimed work. */ })
      .finally(() => { this.active = undefined; if (this.rerun) { this.rerun = false; this.wake(); } });
  }
  async drain() {
    while (!this.stopped) {
      if (this.db.prepare('SELECT 1 FROM attention_sources WHERE pending=1 LIMIT 1').get())
        this.db.transaction(() => this.attention.reconcile()).immediate();
      const job = this.claim();
      if (!job) return;
      await this.send(job);
    }
  }
  async shutdown() { this.stopped = true; await Promise.all([this.active,...this.testing]); }
}
