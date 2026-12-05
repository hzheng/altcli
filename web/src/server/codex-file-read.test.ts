import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { checkCodexFileRead } from './codex-file-read';

// A fixture Responses client exits zero in every case. Only an exact, correlated tool result proves file access.
test.each(['match', 'wrong digest', 'wrong call', 'tool error'] as const)('file-read diagnostic with %s', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'altcli-read-test-')), executable = join(dir, 'codex.mjs');
  try {
    const log = join(dir, 'observation');
    await writeFile(executable, `#!${process.execPath}
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const url = JSON.parse(process.argv.find(a => a.startsWith('model_providers.probe.base_url=')).split('=')[1]) + '/responses';
const post = input => fetch(url, { method: 'POST', body: JSON.stringify({ input }) }).then(r => r.text());
const response = await post([]);
const item = response.split('\\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))).find(e => e.item).item;
const digest = createHash('sha256').update(readFileSync('fixture')).digest('hex');
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ digest, cwd: process.cwd(), issued: item.input }));
const mode = ${JSON.stringify(mode)};
let text = digest + '  fixture';
if (mode === 'tool error') text = 'Permission denied opening fixture';
if (mode === 'wrong digest') text = '0'.repeat(64) + '  fixture';
await post([{ type: 'custom_tool_call_output', call_id: mode === 'wrong call' ? 'unrelated' : item.call_id,
  output: [{ type: 'input_text', text }] }]);
console.log(digest);
`, { mode: 0o700 });
    const result = await checkCodexFileRead(executable);
    const { digest, cwd, issued } = JSON.parse(await readFile(log, 'utf8'));
    expect(issued).toContain('tools.exec_command'); expect(issued).not.toContain(digest);
    await expect(readFile(join(cwd, 'fixture'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (mode === 'match') expect(result).toEqual({ status: 'verified', digest, executable });
    else expect(result).toMatchObject({ status: 'error', detail: expect.stringContaining(
      mode === 'wrong call' ? 'no file-read tool output' : mode === 'wrong digest' ? 'differs' : 'Permission denied opening fixture') });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
