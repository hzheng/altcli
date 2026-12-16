// The trusted runner's native invocation boundary. No shell, terminal scraping, or reusable provider conversation.
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
export const VERIFIED_CLAUDE_VERSIONS = ['2.1.288 (Claude Code)', '2.1.289 (Claude Code)'];

export function providerForVersion(version) {
  if (/^codex-cli \d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version)) return 'codex';
  if (/^\d{1,8}\.\d{1,8}\.\d{1,8} \(Claude Code\)$/.test(version)) return 'claude';
  throw new Error('Unrecognized Background provider version.');
}

export async function jobArgs(provider, profileArgs, sessionId, schema, bridge, descriptor) {
  if (provider === 'codex') {
    const path = join(dirname(descriptor), 'assessment.schema.json');
    await writeFile(path, JSON.stringify(schema), { mode: 0o600, flag: 'wx' });
    const disabled = ['shell_tool', 'shell_snapshot', 'unified_exec', 'view_image', 'image_generation', 'apps', 'plugins',
      'hooks', 'multi_agent', 'multi_agent_v2', 'browser_use', 'computer_use', 'memories', 'code_mode', 'goals',
      'mcp_connection_sharing', 'daemon_auto_start', 'skill_mcp_dependency_install'];
    const config = ['approval_policy="never"', 'web_search="disabled"', 'project_doc_max_bytes=0',
      'skills.include_instructions=false', 'skills.bundled.enabled=false', ...disabled.map(key => 'features.' + key + '=false'),
      'mcp_servers.altcli_job.command=' + JSON.stringify(process.execPath),
      'mcp_servers.altcli_job.args=' + JSON.stringify([bridge, descriptor]),
      'mcp_servers.altcli_job.required=true', 'mcp_servers.altcli_job.default_tools_approval_mode="approve"'];
    return ['--no-daemon', 'exec', ...profileArgs, '--strict-config', '--ignore-user-config', '--ephemeral',
      '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '--output-schema', path, ...config.flatMap(c => ['-c', c]), '-'];
  }
  if (provider !== 'claude') throw new Error('Unsupported Background provider.');
  return [...profileArgs, '--print', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    '--no-session-persistence', '--session-id', sessionId, '--json-schema', JSON.stringify(schema),
    '--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true,
      enabledPlugins: { 'agents-md@builtin': false, 'plugin-authoring@builtin': false,
        'cc-plugin-privacy@builtin': false, 'cc-plugin-verbs@builtin': false }, autoMemoryEnabled: false,
      disableBundledSkills: true, disableSkillShellExecution: true, syncClaudeAiSkills: false, syncClaudeAiPlugins: false,
      disableClaudeAiConnectors: true, claudeMdExcludes: ['**'] }),
    '--disable-slash-commands', '--no-chrome', '--tools', '', '--permission-mode', 'dontAsk',
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {
      altcli_job: { type: 'stdio', command: process.execPath, args: [bridge, descriptor] },
    } }), '--allowedTools', 'mcp__altcli_job'];
}

/** @param {Record<string, string | undefined>} [source] @param {string} [provider] @returns {Record<string, string>} */
export function jobEnvironment(source = process.env, provider = 'claude') {
  const env = {};
  // No owner credential, workspace correlation, tmux identity, injected NODE_OPTIONS or inherited CLI permission variables.
  for (const key of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'])
    if (source[key] !== undefined) env[key] = source[key];
  if (provider === 'codex') return env;
  env.ENABLE_TOOL_SEARCH = 'false';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.DISABLE_AUTOUPDATER = '1';
  return env;
}

function groupAlive(pid) {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// Only these classifications can leave the provider process boundary. Error text can contain credentials.
function providerIssue(text) {
  if (typeof text !== 'string') return;
  if (/unauthorized|authentication[_ ](?:failed|error)|invalid[_ ]api[_ ]key|not (?:logged|signed) in|\b401\b/i.test(text)) return 'login';
  if (/rate[_ ]limit|usage[_ ]limit|quota|insufficient[_ ]credits|\b429\b/i.test(text)) return 'allowance';
  if (/forbidden|permission_denied|\b403\b/i.test(text)) return 'access';
  if (/invalid[_ ](?:json[_ ])?schema|response_format/i.test(text)) return 'schema';
  if (/model[_ ]not[_ ]found|unsupported model|model .{0,80}(?:not supported|does not exist|unavailable)/i.test(text)) return 'model';
  if (/invalid_request_error|\b400 Bad Request\b/i.test(text)) return 'request';
  if (/server_error|internal server error|bad gateway|service unavailable/i.test(text)) return 'server';
  if (/mcp.{0,80}(?:fail|error|timed out)|failed to (?:start|connect).{0,40}mcp/i.test(text)) return 'mcp';
  if (/unexpected argument|unrecognized option|unknown (?:field|variant)|invalid config|error loading config/i.test(text)) return 'config';
  if (/connection (?:refused|reset)|reconnecting|error sending request|timed out|stream disconnected|certificate verify failed/i.test(text)) return 'connection';
}

export const EVENT_TYPES = ['thread.started','turn.started','turn.completed','turn.failed','item.started',
  'item.updated','item.completed','error','system','result'];
export const ITEM_TYPES = ['agent_message','mcp_tool_call','reasoning','todo_list','error','command_execution',
  'file_change','web_search','collab_tool_call','image_generation','init'];
export const MESSAGE_PHASES = ['commentary','partial_answer','final_answer'];

/** A fresh exec stream owns one thread and turn. Codex assigns the thread ID, so the host's session ID
 * stays bound to this process and its private MCP capability, never derived from a transcript. */
function codexStream() {
  let thread, started = false, read = false, answer, completed = false;
  const calls = new Map();
  return {
    accept(event) {
      if (completed || !event || (event.thread_id && thread && event.thread_id !== thread)) return false;
      if (!thread) {
        if (event.type !== 'thread.started' || !/^[a-f0-9-]{36}$/.test(event.thread_id)) return false;
        thread = event.thread_id;
        return true;
      }
      if (!started) {
        // Nonfatal startup diagnostics (e.g. missing model metadata) carry no evidence.
        if (event.type === 'item.completed' && event.item?.type === 'error') return true;
        return started = event.type === 'turn.started';
      }
      if (event.type === 'turn.completed') return completed = !!answer && read && !calls.size;
      if (answer || !['item.started', 'item.completed', 'item.updated'].includes(event.type)) return false;
      const item = event.item;
      if (item.type === 'reasoning' || item.type === 'todo_list') return true;
      if (item.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string') {
        // Codex can finish a progress message before calling a tool. Only the final answer follows the schema.
        if (item.phase === 'commentary' || item.phase === 'partial_answer') return true;
        if (item.phase != null && item.phase !== 'final_answer') return false;
        answer = JSON.parse(item.text);
        return !!answer && typeof answer === 'object' && !Array.isArray(answer);
      }
      if (item.type !== 'mcp_tool_call' || item.server !== 'altcli_job' || !/^[a-z_]+$/.test(item.tool) || !item.id) return false;
      if (event.type === 'item.started' && !calls.has(item.id)) {
        calls.set(item.id, item.tool);
        return true;
      }
      if (calls.get(item.id) !== item.tool || event.type !== 'item.completed') return false;
      calls.delete(item.id);
      if (item.status === 'completed' && !item.error) read = true;
      return item.status === 'completed' || item.status === 'failed';
    },
    assessment() { return completed ? answer : null; },
    missing() {
      if (!started) return 'no-turn';
      if (calls.size) return 'unfinished-tool';
      if (!read) return 'no-tool';
      if (!answer) return 'no-answer';
      if (!completed) return 'no-completion';
    },
  };
}

/** Completion requires an exited child AND an empty process group. A valid JSON response alone never settles execution.
 * The caller retains ownership when `settled` is false. stdout/stderr and error objects never leave this boundary.
 * @param {{provider: string, executable: string, args: string[], directory: string, prompt: string, sessionId: string,
 *   deadlineMs?: number, onStarted?: (pid: number) => void, onInit?: (event: object) => void, signal?: AbortSignal}} job
 * @param {Record<string, string | number | null | undefined>} [diagnostics] Optional output for the qualification probes. */
export function invokeJob({ provider, executable, args, directory, prompt, sessionId, deadlineMs = 120000, onStarted = (_pid) => {}, onInit = (_event) => {}, signal = undefined }, diagnostics) {
  return new Promise(resolve => {
    let child, pid = null, bytes = 0, pending = '', result = null, initialized = false, model = null, reason = null, finished = false;
    let stderr = '';
    const codex = provider === 'codex' ? codexStream() : null;
    let deadline, killTimer, abandonTimer;
    const finish = (code, forced = false, exitSignal = null) => {
      if (!forced && reason && pid !== null && groupAlive(pid)) return;
      if (finished) return; finished = true;
      clearTimeout(deadline); clearTimeout(killTimer); clearTimeout(abandonTimer); signal?.removeEventListener('abort', cancel);
      if (pending.trim()) reason ??= 'invalid-output';
      const assessment = codex ? codex.assessment() : initialized && result?.type === 'result' && result.subtype === 'success'
        && result.is_error === false && result.session_id === sessionId ? result.structured_output : null;
      if (assessment && Buffer.byteLength(JSON.stringify(assessment)) > 8192) reason ??= 'assessment-size';
      const settled = pid === null || !groupAlive(pid);
      const success = settled && !reason && code === 0 && assessment && typeof assessment === 'object';
      const category = !settled ? 'process-unsettled' : reason ?? (success ? 'completed' : 'provider-result');
      if (diagnostics) {
        Object.assign(diagnostics, { category, exitCode: code, signal: exitSignal });
        if (!success) {
          diagnostics.issue ??= providerIssue(stderr);
          if (diagnostics.event === 'turn.completed' || (!reason && code === 0)) diagnostics.missing = codex?.missing();
        }
      }
      resolve({ settled, pid, sessionId, model, status: success ? 'succeeded' : reason === 'canceled' ? 'canceled' : 'failed',
        category,
        assessment: success ? assessment : null });
    };
    const stop = (why, event) => {
      if (finished || reason) return; reason = why;
      if (diagnostics && event) {
        diagnostics.event = EVENT_TYPES.includes(event.type) ? event.type : 'unknown';
        const item = event.item?.type ?? event.subtype;
        if (item) diagnostics.item = ITEM_TYPES.includes(item) ? item : 'unknown';
        if (item === 'agent_message') {
          const phase = event.item?.phase;
          diagnostics.phase = phase == null ? 'unmarked' : MESSAGE_PHASES.includes(phase) ? phase : 'unknown';
        }
        diagnostics.issue = providerIssue(event.error?.message ?? event.message ?? event.item?.message);
      }
      if (!pid) return;
      try { process.kill(-pid, 'SIGTERM'); } catch { /* close and group inspection establish settlement */ }
      killTimer = setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* inspected below */ } }, 3000);
      abandonTimer = setTimeout(() => finish(null, true), 6000);
    };
    const cancel = () => stop('canceled');
    try {
      if (!codex && provider !== 'claude') throw new Error('Unsupported Background provider.');
      child = spawn(executable, args, { cwd: directory, env: jobEnvironment(process.env, provider), shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      pid = child.pid ?? null;
    } catch { reason = 'spawn-failed'; finish(null); return; }
    child.once('spawn', () => { onStarted(pid); if (signal?.aborted) cancel(); });
    child.once('error', () => { reason ??= 'spawn-failed'; });
    child.once('close', (code, exitSignal) => finish(code, false, exitSignal));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1048576) { stop('output-limit'); return; }
      pending += chunk;
      let at;
      while ((at = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, at); pending = pending.slice(at + 1);
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
          if (codex) {
            if (!codex.accept(event)) stop('adapter-restrictions', event);
            continue;
          }
          if (event.type === 'system' && event.subtype === 'init') {
            onInit({ tools: event.tools, mcp: event.mcp_servers?.map(s => ({ name: s.name, status: s.status })), plugins: event.plugins?.map(p => ({ name: p.name })) ?? [] });
            // Fail closed before accepting a reply if this installation has loaded inherited tools, plugins, or MCP servers.
            if (initialized || event.session_id !== sessionId || !Array.isArray(event.tools)
              || event.tools.some(name => name !== 'StructuredOutput' && !/^mcp__altcli_job__[a-z_]+$/.test(name))
              || !Array.isArray(event.mcp_servers) || event.mcp_servers.length !== 1
              || event.mcp_servers[0].name !== 'altcli_job' || event.mcp_servers[0].status !== 'connected'
              || (event.plugins?.length ?? 0) !== 0) { stop('adapter-restrictions', event); continue; }
            initialized = true; model = typeof event.model === 'string' ? event.model.slice(0, 200) : null;
          }
          if (event.type === 'system' && event.subtype?.startsWith('hook_')) stop('adapter-hooks', event);
          if (event.type === 'result') {
            if (result) stop('duplicate-result', event);
            else result = event;
            if (diagnostics && event.is_error) diagnostics.issue ??= providerIssue(event.result);
          }
        } catch { stop('invalid-output', event); }
      }
    });
    child.stderr.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 1048576) stop('output-limit');
      else if (diagnostics) stderr = (stderr + chunk.toString('utf8')).slice(-4096);
    });
    deadline = setTimeout(() => stop('deadline'), deadlineMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdin.end(prompt);
  });
}
