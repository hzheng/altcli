import { AppError } from "./errors.ts";
import type { LaunchInstance } from "../contracts/launches.ts";

/** A confirmed removal can be used for one fresh launch, even after the host restarts. */
export function removedSessionName(item: LaunchInstance): string | undefined {
  const cleanup = item.cleanup;
  if (cleanup?.status === 'done' && cleanup.deadSession?.action === 'recreate' &&
      item.closed && 'cleanupId' in item.closed && item.closed.cleanupId === cleanup.requestId) return cleanup.deadSession.name;
}
/** A launched agent stopped by a confirmed close or cleanup whose session removal AltCLI verified may resume a saved
 * conversation, but only through an explicitly previewed, owner-confirmed resume (ADR-0021). */
export function resumableAfterStop(item: LaunchInstance,
    record: { intent: string; stoppedBy: { kind: string } | null; pendingLaunchId: string | null; history: unknown[] } | null | undefined): boolean {
  const cleanup = item.cleanup;
  return !!record && record.intent === 'stopped' && (record.stoppedBy?.kind === 'close' || record.stoppedBy?.kind === 'cleanup') &&
    !record.pendingLaunchId && record.history.length > 0 && cleanup?.status === 'done' && !cleanup.restore && !cleanup.deadSession &&
    (!item.closed || ('cleanupId' in item.closed && item.closed.cleanupId === cleanup.requestId)) && !item.adopted;
}
/** Most sessions one profile and branch may share: base, base-2 … base-SESSION_NAME_LIMIT. */
export const SESSION_NAME_LIMIT = 99;
/** Literal names suitable for tmux formats and for the displayed branch-rename commands. */
export const isTmuxAgentName = (name: string) => /^[\p{L}\p{M}\p{N} _-]+$/u.test(name);
export const TMUX_AGENT_NAME_HINT = 'Use letters, numbers, spaces, hyphens or underscores to match the tmux name.';
/** The short name for a new launched tmux session: the base itself, else the first free `base-N`. tmux needs unique session
 * names on one server; safety never depends on the name (launch identity is the session ID and full-UUID marker). */
export function uniqueSessionName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; n <= SESSION_NAME_LIMIT; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  throw new AppError("LAUNCH_NAMES", `${SESSION_NAME_LIMIT} sessions already use the name ${base}. Close or rename some, then preview again.`, 409);
}
/** tmux session names in a pane listing: the part of `session:window.pane` before the last colon. */
export const sessionNamesOf = (panes: { location: string }[]): Set<string> =>
  new Set(panes.map((p) => p.location.slice(0, p.location.lastIndexOf(":"))).filter(Boolean));
