import type { LaunchInstance } from '../contracts/launches.ts';
import { isTmuxAgentName } from '../core/session-names.ts';
import { AppError } from '../core/errors.ts';
import { requestId } from '../core/validation.ts';
import type { Config } from './config.ts';
import { createRunner, listPanes } from './adapters/tmux.ts';
import { tmuxFinishHost, type FinishHost } from './finish.ts';
import { terminalRunner } from './terminal-environment.ts';

export type LaunchCleanupHost = Pick<FinishHost, 'sessionPanes'|'absent'> & {
  /** A native tmux execution generation, if the installed server maintains one across all respawns. */
  executionGeneration?(item: LaunchInstance): Promise<{field:string;value:string}|null>;
  kill(item: LaunchInstance, generation?:{field:string;value:string}): Promise<void>;
  /** After tmux reports a fork failure, remove the matching dead placeholder and verify that the session is gone. */
  removeUnstarted?(item: LaunchInstance): Promise<boolean>;
};
export function launchCleanupHost(config: Config): LaunchCleanupHost {
  const run = terminalRunner(config);
  const inventory=createRunner(config.tmuxBin,config.tmuxSocket);
  const host = tmuxFinishHost(config, () => listPanes(inventory));
  return { ...host, async kill(item,generation) {
    const stopLive = item.cleanup?.confirmStop === true;
    const identity = item.identity ?? item.placeholder;
    if (!identity || !/^\$\d+$/.test(item.sessionId ?? '') || !/^@\d+$/.test(item.windowId ?? '') || !/^%\d+$/.test(identity.paneId) ||
      !/^\d+$/.test(identity.serverPid) || !/^\d+$/.test(identity.serverStarted) || (stopLive && !/^\d+$/.test(identity.panePid))) throw new AppError('LAUNCH_CHANGED', 'Invalid recorded cleanup identity.', 409);
    requestId(item.id);
    // tmux evaluates this and kills in its own command queue: a respawn, new split/window, linked window or changed marker between
    // HTTP confirmation and execution must not stop a replacement process. Dead cleanup still requires pane_dead; an explicit
    // live close instead binds the original process PID (and may close it if it exits while the command is queued). -F runs no shell.
    const matches: Record<string, string> = { session_id: item.sessionId!, window_id: item.windowId!, pane_id: identity.paneId, pid: identity.serverPid,
      start_time: identity.serverStarted, '@altcli_launch': item.id, session_windows: '1', window_panes: '1', window_linked: '0' };
    if(generation){
      if(!/^[a-z][a-z_]{0,63}$/.test(generation.field)||!/^\w{1,64}$/.test(generation.value)||Object.hasOwn(matches,generation.field))
        throw new AppError('LAUNCH_CHANGED','Invalid execution generation.',409);
      matches[generation.field]=generation.value;
    }
    if (stopLive) matches.pane_pid = identity.panePid; else matches.pane_dead = '1';
    if (item.cleanup?.deadSession) {
      if (!isTmuxAgentName(item.cleanup.deadSession.name) || !/^\d+$/.test(identity.panePid)) throw new AppError('LAUNCH_CHANGED','Invalid dead-session identity.',409);
      matches.session_name = item.cleanup.deadSession.name;
      matches.pane_pid = identity.panePid;
    }
    const condition = Object.entries(matches).map(([key, value]) => `#{==:#{${key}},${value}}`).reduce((a, b) => `#{&&:${a},${b}}`);
    await run(['if-shell', '-F', '-t', identity.paneId, condition, `kill-session -t ${item.sessionId}`]);
  }, async removeUnstarted(item) {
    // The caller has the respawn's fork error. Recheck the dead placeholder in tmux's own queue before removing it.
    const placeholder = item.placeholder;
    if (!placeholder || !/^\$\d+$/.test(item.sessionId ?? '') || !/^@\d+$/.test(item.windowId ?? '') || !/^%\d+$/.test(placeholder.paneId) ||
      !/^\d+$/.test(placeholder.serverPid) || !/^\d+$/.test(placeholder.serverStarted)) return false;
    requestId(item.id);
    const matches: Record<string, string> = { session_id: item.sessionId!, window_id: item.windowId!, pane_id: placeholder.paneId, pid: placeholder.serverPid,
      start_time: placeholder.serverStarted, '@altcli_launch': item.id, session_windows: '1', window_panes: '1', window_linked: '0', pane_dead: '1', pane_pid: '-1' };
    const condition = Object.entries(matches).map(([key, value]) => `#{==:#{${key}},${value}}`).reduce((a, b) => `#{&&:${a},${b}}`);
    // display-message would pass the condition through strftime, which corrupts the %pane ID; if-shell -F does not.
    if ((await run(['if-shell', '-F', '-t', placeholder.paneId, condition, `display-message -p -t ${placeholder.paneId} unstarted`])).trim() !== 'unstarted') return false;
    await run(['if-shell', '-F', '-t', placeholder.paneId, condition, `kill-session -t ${item.sessionId}`]);
    return await host.absent({ sessionId: item.sessionId!, serverPid: placeholder.serverPid, serverStarted: placeholder.serverStarted }) === true;
  } };
}
