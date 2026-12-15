export interface NoticeDestination {
  server: string; topic: string; consoleOrigin: string; enabled: boolean; details: boolean;
}
export type NoticeUpdate = NoticeDestination & { expectedRevision: number } &
  ({ credential: 'keep' | 'clear' } | { credential: 'replace'; token: string });
export interface NoticeTest { requestId: string; expectedRevision: number }
export interface NoticeReceipt {
  id: string; kind: 'issue' | 'summary' | 'test'; revision: number; at: number;
  status: 'claimed' | 'sent' | 'failed' | 'uncertain' | 'skipped'; code: string; messageId: string | null;
}
export interface NoticeSettings extends NoticeDestination {
  revision: number; hasToken: boolean; used: number; limit: number; recent: NoticeReceipt[];
}
