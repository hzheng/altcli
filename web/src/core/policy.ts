import type { AgentType, PaneIdentity, PaneState, SessionRegistration } from "../contracts/api.ts";
import { AppError } from "./errors.ts";
/** Pane numbers belong to one tmux server lifetime. A process respawn keeps its pane. */
export function sameTmuxPane(a: PaneIdentity, b: PaneIdentity): boolean {
  return a.paneId === b.paneId && a.socketPath === b.socketPath && a.serverPid === b.serverPid && a.serverStarted === b.serverStarted;
}
/** A suggestion for the registration form only; the human confirms. A native Claude Code binary reports its version as its name. */
export function suggestAgentType(command: string): AgentType {
  if (command === "codex") return "codex";
  if (command === "claude" || /^\d+\.\d+\.\d+/.test(command)) return "claude";
  return "other";
}
// Shells and generic interpreters cannot establish that a coding CLI owns the pane's input. An npm-installed CLI
// that reports "node" is refused on purpose; install the native binary instead. Do not shrink this list to pass a check.
const GENERIC_PROCESSES = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "login", "su", "sudo", "ssh",
  "tmux", "screen", "script", "node", "bun", "deno", "python", "ruby", "perl"]);
export function assertAgentCommand(command: string): void {
  if (!command || GENERIC_PROCESSES.has(command) || /^python\d/.test(command)) {
    throw new AppError("GENERIC_PROCESS", `"${command || "?"}" is a shell or generic interpreter, not a coding CLI. Start the CLI in this pane (for example with exec) and try again.`, 409);
  }
}
/** Necessary transport checks, NOT proof of semantic readiness or agent authenticity. */
export function assertIdentity(session: SessionRegistration, pane: PaneState): void {
  for (const key of ["paneId", "panePid", "serverPid", "serverStarted", "socketPath"] as const) {
    if (session.identity[key] !== pane.identity[key]) throw new AppError("TARGET_CHANGED", "tmux identity changed. Re-register this session.", 409);
  }
  if (pane.dead || pane.inMode || pane.synchronized) throw new AppError("UNSAFE_PANE", "Pane is dead, in copy mode, or has synchronized input enabled.", 409);
  assertAgentCommand(session.expectedCommand);
  if (pane.command !== session.expectedCommand) {
    throw new AppError("WRONG_PROCESS", `The registered process "${session.expectedCommand}" is not in the foreground; the pane reports "${pane.command}". Check the desktop terminal.`, 409);
  }
}
export function sameRequest(previous: { agentId: string; kind: string; text: string; handoff?: boolean }, next: { agentId: string; kind: string; text: string; handoff?: boolean }): boolean {
  return previous.agentId === next.agentId && previous.kind === next.kind && previous.text === next.text && Boolean(previous.handoff) === Boolean(next.handoff);
}
/** Codex 0.157+ runs turns in a shared background server unless started with --no-daemon. That server's hooks lack the pane's tmux
 * identity, so AltCLI cannot correlate the pane's turns. Only direct Codex argv can be checked and amended here. */
export function lacksCodexNoDaemon(profile: { adapterHint: string; executable: string; args: string[] }): boolean {
  return isDirectCodexProfile(profile) && !profile.args.includes("--no-daemon");
}
/** A display hint cannot establish how a shell or wrapper passes arguments to Codex. */
export const isDirectCodexProfile = (profile: { executable: string }): boolean => /(^|\/)codex$/.test(profile.executable);
/** Older launches recorded only the resolved path. Recognize the two packaged layouts there. */
export function usesCodexCodeModeHost(item: { executable: string; codeModeHost?: true }): boolean {
  return item.codeModeHost === true || /\/(?:Caskroom\/codex\/[^/]+|packages\/app-server-daemon\/releases\/[^/]+)\/bin\/codex$/.test(item.executable);
}
export const isDirectClaudeProfile = (profile: { executable: string }): boolean => /(^|\/)claude$/.test(profile.executable);
/** The default name of the first Helper profile, which Chat preselects among Helper's launch profiles. */
export const GLOBAL_AI_PROFILE_LABEL = "Helper";
/** The label saved before the Helper rename. Such a profile is still preselected; it keeps its name unless renamed in Settings. */
const LEGACY_GLOBAL_AI_PROFILE_LABEL = "Global AI";
/** The names the earlier single-profile Settings → Helper saved its profile under. */
export const isGlobalAIProfileLabel = (label: string): boolean => label === GLOBAL_AI_PROFILE_LABEL || label === LEGACY_GLOBAL_AI_PROFILE_LABEL;
export function findGlobalAIProfile<T extends { label: string }>(profiles: T[]): T | undefined {
  return profiles.find((p) => p.label === GLOBAL_AI_PROFILE_LABEL) ?? profiles.find((p) => p.label === LEGACY_GLOBAL_AI_PROFILE_LABEL);
}
/** The only model and reasoning values a Global AI (A1) launch accepts. */
export const GLOBAL_AI_MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
export const GLOBAL_AI_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;
/** Claude Code's --effort levels; Codex's are GLOBAL_AI_EFFORTS. */
export const GLOBAL_AI_CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Claude's native launcher resolves to a versioned executable. Its live registry must report that release. */
export const claudeReleaseVersion = (executable: string) => /\/claude\/versions\/(\d+\.\d+\.\d+)$/.exec(executable)?.[1] ?? null;
export const CODEX_RESUME_VERSION = '0.174.0';
const CODEX_RELAUNCH_VERSION = '0.177.3';
export function qualifiesForResume(executable: string, adapterHint: string, relaunch=false): boolean {
  if (adapterHint === "claude") return claudeReleaseVersion(executable) !== null;
  if (adapterHint !== "codex") return false;
  const versions = relaunch ? [CODEX_RESUME_VERSION, CODEX_RELAUNCH_VERSION] : [CODEX_RESUME_VERSION];
  const release=/\/packages\/app-server-daemon\/releases\/([^/]+)-(?:aarch64|x86_64)-(?:apple-darwin|unknown-linux-(?:gnu|musl))\/bin\/codex$/.exec(executable)?.[1];
  return versions.some(v=>executable.endsWith(`/Caskroom/codex/${v}/bin/codex`) || release===v);
}
/** The exact-ID forms have one positional slot. Accept only options whose arity is known for the qualified CLI. */
export function resumeArguments(profile: { executable:string; adapterHint:string; args:string[] }, id:string):string[]|null {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return null;
  const codex=profile.adapterHint==='codex' && isDirectCodexProfile(profile);
  const claude=profile.adapterHint==='claude' && (isDirectClaudeProfile(profile) || qualifiesForResume(profile.executable, 'claude'));
  if (codex ? !profile.args.includes('--no-daemon') : !claude) return null;
  const flags=new Set(codex ? ['--no-daemon','--no-alt-screen','--strict-config','--dangerously-bypass-approvals-and-sandbox'] :
    ['--dangerously-skip-permissions','--strict-mcp-config','--verbose']);
  const values=new Set(codex ? ['--model','-m','--sandbox','-s','--ask-for-approval','-a','--profile','-p','--config','-c','--enable','--disable'] :
    ['--model','--effort','--permission-mode','--agent','--settings']);
  for(let index=0;index<profile.args.length;index++){
    const arg=profile.args[index]!;
    if(flags.has(arg))continue;
    if(!values.has(arg))return null;
    const value=profile.args[++index];if(!value||value.startsWith('-'))return null;
  }
  return [...profile.args,...(codex?['resume',id]:['--resume',id])];
}
