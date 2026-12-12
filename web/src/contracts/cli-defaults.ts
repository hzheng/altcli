export const CLI_NAMES = ['codex', 'claude', 'agy'] as const;
export type CliName = typeof CLI_NAMES[number];
export interface CliDefault { cli: CliName; revision: number; path: string | null; updatedAt: string | null }
export interface ExecutableSource {
  cli: CliName; revision: number; path: string | null; realpath: string;
  fileId: { dev: number; ino: number; size: number; mtimeMs: number };
}
export interface CliUse {
  relaunch?: true;
  installedDefault?: true;
  destination?: Extract<import('./attention.ts').AttentionDestination,{surface:'launch'|'helper-session'}> | {surface:'background-settings'};
  /** Worktree root of a registered pane, which has no managed launch destination. */
  repository?: string;
  id: string; name: string; recorded: string; next: string | null; busy: boolean;
}
export interface UpgradePreview {
  requestId: string; cli: CliName; digest: string; expiresAt: string; launcher: string; target: string;
  version: string; layout: 'homebrew-cask' | 'claude-native'; argv: string[]; sessions: CliUse[]; blockers: string[];
}
export interface CliUpgrade {
  preview: UpgradePreview; status: 'applying' | 'done' | 'failed' | 'uncertain' | 'reconciled';
  pid: number | null; processStart: string | null; startedAt: string; endedAt: string | null;
  exitCode: number | null; signal: string | null; outputTail: string; message: string;
  after: { target: string; version: string | null } | null;
}
export interface CliInstallation {
  currentSessions?: CliUse[];
  cli: CliName; default: CliDefault; effective: string; source: 'default' | 'path';
  launcher: string | null; resolved: string | null; problem: string | null;
  layout: UpgradePreview['layout'] | 'unknown'; version: string | null;
  upgrade: { available: boolean; reason: string | null };
  qualified: { resume: string | null; background: string[] | null }; drift: CliUse[]; latest: CliUpgrade | null;
}
