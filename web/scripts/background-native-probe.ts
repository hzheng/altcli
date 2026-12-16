// Opt-in installed-provider probe. Uses synthetic issue evidence and a private temporary MCP descriptor; no workspace data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeBody } from './probe-request.ts';
import { probeInput, reportProbeFailure } from './qualification-process.ts';
import { jobArgs, invokeJob, VERIFIED_CLAUDE_VERSIONS } from './background-native.mjs';
import { ASSESSMENT_GUIDANCE, ASSESSMENT_SCHEMA, validateAssessment } from '../src/server/attention/assessment.ts';

const probe = await probeInput('native');
const diagnostics = {};
let requests = 0;
const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-background-probe-')));
const itemId = randomUUID(), sessionId = randomUUID(), evidenceId = randomUUID(), token = randomBytes(32).toString('hex');
let calls = 0;
const reply = { source: 'altcli:get_attention_item', observedAt: new Date().toISOString(), revision: 'b'.repeat(64), evidenceId,
  data: { item: { id: itemId, revision: 1, kind: 'run', facets: ['delivery_uncertain'], title: 'Delivery uncertain',
    detail: 'Synthetic probe: the transport did not return a receipt. Do not retry until the original delivery is inspected.' } } };
const server = createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
  const body = ++requests <= 20 ? await probeBody(request).catch(()=>null) : null;
  if (!body) { response.writeHead(400).end(); return; }
  if (body.method === 'list') response.end(JSON.stringify({ tools: [{ name: 'get_attention_item', description: 'Read this synthetic issue.',
    inputSchema: { type: 'object', properties: { itemId: { type: 'string' } }, required: ['itemId'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { source: { type: 'string' }, revision: { type: 'string' }, observedAt: { type: 'string' }, evidenceId: { type: 'string' }, data: { type: 'object' } }, required: ['source', 'revision', 'observedAt', 'evidenceId', 'data'] },
    annotations: { readOnlyHint: true } }] }));
  else if (body.method === 'call' && body.name === 'get_attention_item' && body.arguments?.itemId === itemId) { if (++calls>12) { response.writeHead(429).end(); return; } response.end(JSON.stringify(reply)); }
  else { response.writeHead(403); response.end(JSON.stringify({ error: { message: 'Out of scope.' } })); }
});
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const descriptor = join(directory, 'job.json');
  await writeFile(descriptor, JSON.stringify({ schema: 1, endpoint: `http://127.0.0.1:${address.port}/api/v1/background/tools`, token }), { mode: 0o600 });
  const version = execFileSync(probe.executable, ['--version'], { encoding: 'utf8',timeout:5000,maxBuffer:4096,killSignal:'SIGKILL' }).trim();
  assert.ok(probe.version ? version===probe.version : VERIFIED_CLAUDE_VERSIONS.includes(version), 'Unexpected provider version.');
  const profileArgs = probe.provider === 'codex' ? [] : ['--model', 'haiku', '--effort', 'low'];
  const args = await jobArgs(probe.provider, profileArgs, sessionId, ASSESSMENT_SCHEMA, fileURLToPath(new URL('./global-ai-mcp.mjs',import.meta.url)), descriptor);
  probe.intent('provider');
  const result = await invokeJob({ provider: probe.provider, args, executable: probe.executable, onStarted: (pid:number)=>probe.started('provider',pid), directory, sessionId, deadlineMs: 120000,
    onInit: event => { if (!probe.version) console.log(JSON.stringify({ initialization: event })); },
    prompt: `Read get_attention_item for itemId ${itemId}. Explain this synthetic issue, citing the returned evidenceId. Return itemId ${itemId}, itemRevision 1 and surface control_access in the structured assessment. Do not invent facts or claim the delivery completed. ${ASSESSMENT_GUIDANCE} For this check, use at most 12 words per text entry.` }, diagnostics);
  assert.equal(result.settled, true, JSON.stringify({ category: result.category }));
  assert.equal(result.status, 'succeeded', JSON.stringify({ category: result.category, model: result.model, calls }));
  assert.ok(calls >= 1 && calls <= 12);
  validateAssessment(result.assessment, { itemId, itemRevision: 1, kind: 'run', served: new Map([[evidenceId, reply]]) });
  console.log(JSON.stringify({ provider: version, model: result.model, toolCalls: calls, structuredAssessment: 'validated', processGroup: 'settled',
    ...(probe.provider === 'codex' ? { scopedToolCall: 'verified' } : { inheritedToolsAndPlugins: 'absent', hookEvents: 'absent' }), evidence: 'synthetic only' }));
} catch (error) {
  if (!probe.version) throw error;
  reportProbeFailure(error, diagnostics, calls);
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!probe.version) await rm(directory, { recursive: true, force: true });
}
