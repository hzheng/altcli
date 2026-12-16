import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { invokeJob, jobEnvironment } from './background-native.mjs';

test('native environment drops owner credentials, hook correlation and tmux identity', () => {
  const env = jobEnvironment({ HOME: '/synthetic', PATH: '/bin', ALTCLI_TOKEN: 'fixture', ALTCLI_ENV: '/secret', TMUX: '/socket', TMUX_PANE: '%1',
    NODE_OPTIONS: '--require /unsafe', CLAUDE_CODE_SKIP_PERMISSIONS: 'true' });
  const codex = jobEnvironment({ CODEX_HOME: '/login', CLAUDE_CONFIG_DIR: '/other', OPENAI_API_KEY: 'fixture', ALTCLI_TOKEN: 'fixture', NODE_OPTIONS: 'bad' }, 'codex');
  assert.deepEqual(codex, { CODEX_HOME: '/login' });
  assert.equal(env.HOME, '/synthetic'); for (const key of ['ALTCLI_TOKEN', 'ALTCLI_ENV', 'TMUX', 'TMUX_PANE', 'NODE_OPTIONS', 'CLAUDE_CODE_SKIP_PERMISSIONS']) assert.equal(env[key], undefined);
});
async function native(body: string, deadlineMs = 500) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-native-boundary-'))), sessionId = randomUUID();
  const path = join(directory, 'fixture.cjs');
  const prefix = `const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
    const sid=${JSON.stringify(sessionId)};
    send({type:'system',subtype:'init',session_id:sid,tools:['StructuredOutput'],mcp_servers:[{name:'altcli_job',status:'connected'}],plugins:[],model:'fixture'});`;
  try {
    await writeFile(path, prefix + body);
    return await invokeJob({ provider: 'claude', executable: process.execPath, args: [path], directory, prompt: 'synthetic', sessionId, deadlineMs });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
test('JSON before exit never settles the invocation; timeout terminates the exact native process group', async () => {
  const result = await native(`send({type:'result',subtype:'success',is_error:false,session_id:sid,structured_output:{ok:true}});setInterval(()=>{},1000);`);
  assert.equal(result.status, 'failed'); assert.equal(result.category, 'deadline'); assert.equal(result.settled, true); assert.equal(result.assessment, null);
});
test('wrong provider session, oversized output, duplicate results and inherited tools are refused', async () => {
  for (const body of [
    `send({type:'result',subtype:'success',is_error:false,session_id:'another',structured_output:{ok:true}});`,
    `process.stdout.write('x'.repeat(1048577));`,
    `send({type:'result',subtype:'success',is_error:false,session_id:sid,structured_output:{tooLarge:'x'.repeat(9000)}});`,
    `send({type:'result',subtype:'success',is_error:false,session_id:sid,structured_output:{ok:true}});process.stdout.write('unfinished');`,
    `const r={type:'result',subtype:'success',is_error:false,session_id:sid,structured_output:{ok:true}};send(r);send(r);`,
    `send({type:'system',subtype:'init',session_id:sid,tools:['Bash'],mcp_servers:[],plugins:[]});`,
  ]) { const result = await native(body); assert.equal(result.status, 'failed'); assert.equal(result.assessment, null); }
});
test('Codex refuses foreign tools, failed or incomplete turns, duplicate answers and other thread events', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-codex-stream-'))), sessionId = randomUUID();
  const call = { type: 'mcp_tool_call', id: 'tool', tool: 'get_attention_item', server: 'altcli_job' };
  const start = [{type:'thread.started',thread_id:randomUUID()}, {type:'turn.started'}];
  const read = [{type:'item.started',item:call}, {type:'item.completed',item:{...call,status:'completed'}}];
  const answer = {type:'item.completed',item:{type:'agent_message',text:'{"ok":true}'}}, done = {type:'turn.completed'};
  const progress = {type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'Checking the issue.'}};
  const partial = {...answer,item:{...answer.item,phase:'partial_answer',text:'{"partial":true}'}};
  const final = {...answer,item:{...answer.item,phase:'final_answer'}};
  const invoke = (events: object[]) => invokeJob({ provider:'codex', executable:process.execPath, directory, sessionId, prompt:'fixture',
    args:['-e', `for (const e of ${JSON.stringify([...start, ...events])}) console.log(JSON.stringify(e));`] });
  try {
    assert.equal((await invoke([...read, answer, done])).status, 'succeeded');
    const result = await invoke([progress, ...read, partial, final, done]);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.assessment, {ok:true});
    for (const events of [
      [progress, final, done], [...read, partial, done], [...read, final, progress, done],
      [...read, {...answer,item:{...answer.item,phase:'unknown'}}, done],
      [...read, {...final,item:{...final.item,text:'not JSON'}}, done],
      [answer, done], [...read, answer], [...read, answer, answer, done], [...read, answer, {type:'turn.failed'}],
      [...read, answer, done, done], [...read, answer, {...done,thread_id:randomUUID()}],
      [{type:'item.started',item:{...call,server:'other'}}, ...read, answer, done],
      [{type:'item.completed',item:{type:'command_execution'}}, ...read, answer, done],
      [...read, {type:'item.completed',item:{type:'agent_message',text:'invalid'}}, done],
    ]) {
      const result = await invoke(events);
      assert.equal(result.status, 'failed'); assert.equal(result.assessment, null);
    }
  } finally { await rm(directory, {recursive:true, force:true}); }
});
test('observed successful structured output is returned only after clean process-group exit', async () => {
  const result = await native(`send({type:'result',subtype:'success',is_error:false,session_id:sid,structured_output:{ok:true}});`);
  assert.equal(result.status, 'succeeded'); assert.equal(result.settled, true); assert.deepEqual(result.assessment, { ok: true });
});
