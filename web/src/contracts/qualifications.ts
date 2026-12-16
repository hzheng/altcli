import type { BackgroundProvider } from './background.ts';
import type { ExecutableSource } from './cli-defaults.ts';

export interface QualificationIdentity {
  cli?: BackgroundProvider; // Records predating Codex support describe Claude Code.
  profileId: string | null; profileRevision: number | null; defaultRevision: number | null;
  launcher: string; realpath: string; fileId: ExecutableSource['fileId']; version: string; sha256: string;
}
export interface QualificationPreview extends QualificationIdentity {
  requestId: string; expiresAt: string; disclosure: string; digest: string;
}
export type ProbeKind = 'native' | 'action';
export interface QualificationStep {
  kind: ProbeKind; startedAt: string; endedAt: string | null; status: 'running'|'passed'|'failed';
  model: string | null; calls: number | null;
}
export interface Qualification {
  preview: QualificationPreview; startedAt: string; endedAt: string | null;
  status: 'running'|'interrupted'|'failed'|'qualified'|'revoked'; message: string; steps: QualificationStep[];
}
export interface QualificationList {
  latest: Qualification | null; approvals: Qualification[]; profiles: {id:string; label:string}[];
}
export interface QualificationSelection { profileId: string | null }
export interface QualificationConfirmation { requestId: string; digest: string; confirm: true }
export type QualificationDecision = { action: 'inspect' } | {action: 'revoke'; digest: string; confirm: true};
