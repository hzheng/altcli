import { isDeepStrictEqual } from 'node:util';
import { realpath } from 'node:fs/promises';
import type { PaneIdentity } from '../contracts/api.ts';
import { AppError } from '../core/errors.ts';
import { classifyAgent } from '../core/workspaces.ts';
import { inspectPane, type Runner } from './adapters/tmux.ts';
import { foregroundPid } from './processes.ts';
import { foregroundDirectory, foregroundProgram } from './provider-checkpoint.ts';

export async function inspectExternalPane(run: Runner, identity: PaneIdentity, cliPid: string, root: string, requireEligible = true) {
  const pane = await inspectPane(run, identity.paneId);
  const { kind, eligible } = classifyAgent({ ...pane, location: '' }, []);
  const foreground = await foregroundPid(identity.panePid);
  const cwd = foreground && await foregroundDirectory(foreground);
  if (!foreground || !cwd) throw new AppError('PROBE_UNAVAILABLE','The foreground process directory could not be read. Recheck the pane.',409);
  if (!isDeepStrictEqual(pane.identity, identity) || pane.dead || (requireEligible && !eligible) || (kind !== 'codex' && kind !== 'claude') ||
      await realpath(pane.cwd) !== root || foreground !== cliPid || cwd !== root)
    throw new AppError('TARGET_CHANGED', 'The pane, checkout or foreground coding CLI changed. Recheck the checkout.', 409);
  const program = await foregroundProgram(cliPid);
  if (!program) throw new AppError('PROBE_UNAVAILABLE','The foreground executable could not be read. Recheck the pane.',409);
  if (!(kind === 'codex' ? /\/codex$/ : /\/(?:claude|claude\/versions\/[^/]+)$/).test(program.executable))
    throw new AppError('TARGET_CHANGED', 'The foreground executable could not be verified as this coding CLI.', 409);
  const fields = ['session_id','window_id','session_name','session_windows','window_panes','window_linked','@altcli_launch','@altcli_global_ai','@altcli_background'];
  const values = (await run(['display-message','-p','-t',identity.paneId,fields.map(f=>'#{'+f+'}').join('\t')])).replace(/\n$/, '').split('\t');
  const [sessionId,windowId,sessionName,windows,panes,linked,...markers] = values;
  if (values.length !== fields.length || !/^\$\d+$/.test(sessionId ?? '') || !/^@\d+$/.test(windowId ?? '') || !sessionName ||
      markers.some(Boolean) || await foregroundPid(identity.panePid) !== cliPid)
    throw new AppError('TARGET_CHANGED', 'This pane is already marked or changed during inspection.', 409);
  return { pane, provider: kind, program, sessionId: sessionId!, windowId: windowId!, sessionName, singlePane: windows === '1' && panes === '1' && linked === '0' };
}
