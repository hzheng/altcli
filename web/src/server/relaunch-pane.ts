import type { LaunchInstance } from '../contracts/launches.ts';
import { AppError } from '../core/errors.ts';
import { claudeReleaseVersion } from '../core/policy.ts';
import { isTmuxAgentName } from '../core/session-names.ts';
import { requestId } from '../core/validation.ts';
import type { terminalRunner } from './terminal-environment.ts';

/** Check the target inside tmux's queue. Never send a command line, profile arguments or Enter to a pane. */
export async function relaunchPane(run:ReturnType<typeof terminalRunner>, original:LaunchInstance, name:string,
  action:'inspect'|'retain'|'exit'|'shell'|'mark', value?:string) {
  const i=original.identity;
  if(!i||!/^%\d+$/.test(i.paneId)||!/^\$\d+$/.test(original.sessionId??'')||!/^@\d+$/.test(original.windowId??'')||
    ![i.panePid,i.serverPid,i.serverStarted].every(v=>/^\d+$/.test(v))||!isTmuxAgentName(name)||
    (action==='retain'&&!original.adopted)||
    (action==='shell'&&(!original.adopted||original.adopted.cliPid===i.panePid||!value||!/^(sh|bash|zsh|fish|dash|ksh|tcsh|csh)$/.test(value))))
    throw new AppError('LAUNCH_CHANGED','Invalid relaunch target.',409);
  const checks:Record<string,string>={
    pid:i.serverPid,start_time:i.serverStarted,session_id:original.sessionId!,window_id:original.windowId!,
    session_name:name,pane_id:i.paneId,pane_pid:i.panePid,'@altcli_launch':original.adopted?'':requestId(original.id),
    '@altcli_global_ai':'','@altcli_background':'',
    session_windows:'1',window_panes:'1',window_linked:'0',pane_in_mode:'0',pane_dead:action==='mark'?'1':'0',
    'destroy-unattached':'off',
  };
  if(!original.adopted || (action!=='inspect'&&action!=='retain'))checks['remain-on-exit']='on';
  if(action==='shell')checks.pane_current_command=value!;
  const values=Object.entries(checks).map(([key,expected])=>`#{==:#{${key}},${expected}}`);
  values.push('#{||:#{==:#{synchronize-panes},off},#{==:#{synchronize-panes},0}}');
  if(action==='exit'||action==='inspect'||action==='retain'){
    const version=claudeReleaseVersion(original.executable);
    const cli=original.profile.adapterHint==='codex'?'codex':'claude';
    const match=`#{==:#{pane_current_command},${cli}}`;
    values.push(version?`#{||:${match},#{==:#{pane_current_command},${version}}}`:match);
  }
  const condition=`#{==:${values.join('')},${'1'.repeat(values.length)}}`;
  const command=action==='retain'?`set-option -w -t ${original.windowId} remain-on-exit on`:
    action==='exit'?`send-keys -t ${i.paneId} C-d C-d`:
    action==='shell'?`send-keys -t ${i.paneId} C-d`:
    action==='mark'?`set-option -t ${original.sessionId} @altcli_launch ${requestId(value)}`:'display-message -p ready';
  const result=await run(['if-shell','-F','-t',i.paneId,condition,command,'display-message -p changed']);
  if(result.trim()!==(action==='inspect'?'ready':''))
    throw new AppError('LAUNCH_CHANGED','Relaunch needs the original single, unlinked pane with safe input and exit settings.',409);
}
