import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileReadDiagnostic } from '../contracts/launches.ts';
import { messageOf } from '../core/errors.ts';
import { diagnosticDescendants } from './processes.ts';

const TIME_LIMIT_MS = 15_000;
const CLEANUP_MS = 750;
// The private model endpoint issues one fixed code-mode call. Only the CLI's tool response can supply the digest.
const readFixture = 'const r = await tools.exec_command({cmd:"shasum -a 256 fixture",login:false}); if(r.exit_code !== 0) throw Error(r.output); text(r.output.trim());';

function reply(res: ServerResponse, item: object) {
  const id = randomUUID();
  const events = [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
  ];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
}

export async function checkCodexFileRead(executable: string): Promise<FileReadDiagnostic> {
  const directory = await mkdtemp(join(tmpdir(), 'altcli-codex-read-'));
  const bytes = randomBytes(32), expected = createHash('sha256').update(bytes).digest('hex');
  const endpoint = '/' + randomUUID(), callId = randomUUID();
  const failed = (detail: string): FileReadDiagnostic => ({
    status: /timed?\s*out|timeout/i.test(detail) ? 'timeout' : 'error', executable, detail: detail.slice(-1600),
  });
  let issued = false, result: FileReadDiagnostic | undefined;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== endpoint + '/responses') { res.writeHead(404).end(); return; }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw new Error('Codex diagnostic request exceeded 2 MiB.');
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!issued) {
        issued = true;
        reply(res, { type: 'custom_tool_call', name: 'exec', id: callId, call_id: callId, input: readFixture, status: 'completed' });
        return;
      }
      const output = request.input?.find((i: { type: string; call_id?: string }) => i.type === 'custom_tool_call_output' && i.call_id === callId)?.output;
      const detail = Array.isArray(output) ? output.map(part => part.text).join('\n') : String(output ?? '');
      const digest = /^([0-9a-f]{64})  fixture$/m.exec(detail)?.[1];
      if (digest === expected) result = { status: 'verified', executable, digest };
      else result ??= failed(digest ? `The tool returned SHA-256 ${digest}, which differs from the host digest.` : detail.trim() || 'Codex returned no file-read tool output.');
      reply(res, { type: 'message', id: 'msg_done', role: 'assistant', content: [{ type: 'output_text', text: 'Check finished.' }], status: 'completed' });
    } catch (error) {
      result ??= failed(messageOf(error));
      res.writeHead(400).end();
    }
  });
  try {
    await writeFile(join(directory, 'fixture'), bytes, { mode: 0o600 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not open the local diagnostic endpoint.');
    const env: Record<string, string> = { HOME: directory, CODEX_HOME: directory, PATH: '/usr/bin:/bin', SHELL: '/bin/sh' };
    const child = spawn(executable, [
      '--no-daemon', '--enable', 'code_mode', '--enable', 'code_mode_host', '-c', 'approval_policy="never"',
      '-c', 'model_provider="probe"', '-c', 'model_providers.probe.name="File read"',
      '-c', `model_providers.probe.base_url="http://127.0.0.1:${address.port}${endpoint}"`,
      '-m', 'gpt-5.5', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
      '--sandbox', 'read-only', '--color', 'never', 'Read the fixture.',
    ], { cwd: directory, detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: env as NodeJS.ProcessEnv });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
    return await new Promise<FileReadDiagnostic>(resolve => {
      const deadline = setTimeout(() => {
        resolve(result ?? failed(`Timed out waiting for ${issued ? 'the Codex file-read tool to respond' : 'Codex to start the diagnostic turn'} (15-second check).`));
      }, TIME_LIMIT_MS - CLEANUP_MS);
      child.once('error', error => { clearTimeout(deadline); resolve(failed(messageOf(error))); });
      child.once('close', code => {
        clearTimeout(deadline);
        resolve(result ?? failed(`Codex exited (${code}) without a file-read tool result. ${stderr.trim()}`.trim()));
      });
    }).finally(async () => {
      // Codex starts its helper in another process group. Keep the stalled CLI alive until we have identified its descendants.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(child.pid, 'SIGSTOP');
          for (const pid of await diagnosticDescendants(child.pid, CLEANUP_MS)) {
            try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already exited */ }
          }
        } catch { /* still clean up the dedicated group */ }
      }
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      child.stderr.destroy();
    });
  } catch (error) { return failed(messageOf(error)); }
  finally {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
}
