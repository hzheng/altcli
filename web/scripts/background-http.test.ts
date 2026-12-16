import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GET as exact } from '../src/app/api/v1/attention/route.ts';
import { GET as notices, PATCH as saveNotices } from '../src/app/api/v1/notices/route.ts';
import { GET as qualifications } from '../src/app/api/v1/cli-installations/[cli]/qualifications/route.ts';
import { withBackgroundAuthorization } from '../src/server/background/action-context.ts';
import type { BackgroundAuthorization } from '../src/contracts/background-actions.ts';
import { backgroundOwner } from '../src/server/background/http.ts';
import { controller } from '../src/server/runtime.ts';
import { terminalHost } from '../src/server/terminal-gateway.ts';

test('Background owner HTTP preserves asynchronous refusals and previews only verified versions without enabling', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-background-http-'))), saved = { ...process.env };
  const token = 'a'.repeat(64), origin = 'http://127.0.0.1:8787', executable = join(directory, 'claude');
  Object.assign(process.env, { ALTCLI_ADAPTER: 'mock', ALTCLI_TOKEN: token, ALTCLI_DATA_DIR: directory, ALTCLI_ALLOWED_ORIGINS: origin });
  const bridge = terminalHost(), previousOrigin = bridge.loopbackOrigin; bridge.loopbackOrigin = origin;
  let plane: ReturnType<typeof controller> | undefined;
  const request = (body: unknown, authenticated = true) => backgroundOwner(new Request(`${origin}/api/v1/background`, {
    method: 'POST', headers: { ...(authenticated ? { Authorization: `Bearer ${token}` } : {}), Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
  const binary = (version: string) => writeFile(executable, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o700 });
  try {
    plane = controller(); const service = plane.background;
    await t.test('owner-only routes enforce authentication and reject delegated calls and mixed paging',async()=>{
      const url=(path:string)=>origin+'/api/v1/'+path;
      const headers={Authorization:'Bearer '+token,Origin:origin};
      const owner=(path:string)=>new Request(url(path),{headers});
      assert.equal((await notices(new Request(url('notices')))).status,401);
      assert.equal((await notices(new Request(url('notices'),{headers:{...headers,Origin:'https://foreign.test'}}))).status,403);
      assert.equal((await notices(owner('notices'))).status,200);
      const path='attention?id='+randomUUID();
      assert.equal((await exact(owner(path+'&cursor=x'))).status,400);
      const missing=await exact(owner(path));assert.equal(missing.status,404);assert.equal((await missing.json()).error.code,'ATTENTION_UNKNOWN');
      await withBackgroundAuthorization({decision:'policy'} as BackgroundAuthorization,async()=>{
        assert.equal((await notices(owner('notices'))).status,403);
        assert.equal((await qualifications(owner('cli-installations/claude/qualifications'),{params:Promise.resolve({cli:'claude'})})).status,403);
        assert.equal((await exact(owner(path))).status,403);
      });
      const tooLarge=new Request(url('notices'),{method:'PATCH',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({topic:'x'.repeat(17000)})});
      assert.equal((await saveNotices(tooLarge)).status,413);
    });
    const profile = { id: randomUUID(), label: 'Fixture', executable, args: [], adapterHint: 'claude' as const, revision: 1, enabled: true, purpose: 'background' as const };
    service.services.profiles = () => [profile]; service.services.enabled = () => true;
    await t.test('only owners can save a bounded whole-second wait with a current revision', async () => {
      const body = { action: 'wait', expectedRevision: 0, settleMs: 1000 };
      assert.equal((await request(body, false)).status, 401);
      await withBackgroundAuthorization({decision:'policy'} as BackgroundAuthorization,async()=>{
        assert.equal((await request(body)).status, 403);
      });
      for (const settleMs of [null, 0, -1000, 1500, '60000', 86401000])
        assert.equal((await request({ ...body, settleMs })).status, 400);
      assert.equal((await request({ ...body, confirm: true })).status, 400);
      const saved = await request(body); assert.equal(saved.status, 200);
      assert.equal((await saved.json()).limits.settleMs, 1000);
      assert.equal((await request(body)).status, 409);
      assert.equal(service.settings().enabled, false);
    });
    await binary('0.0.0 (Claude Code)');
    await t.test('version refusal reaches the owner with its actionable code and message', async () => {
      const response = await request({ action: 'preview', profileId: profile.id });
      assert.equal(response.status, 409);
      const { error } = await response.json(); assert.equal(error.code, 'ADAPTER_VERSION');
      assert.match(error.message, /0\.0\.0/); assert.match(error.message, /native capability probe/);
    });
    for (const version of ['2.1.288 (Claude Code)', '2.1.289 (Claude Code)']) await t.test(`preview accepts ${version}`, async () => {
      await binary(version);
      const response = await request({ action: 'preview', profileId: profile.id });
      assert.equal(response.status, 200); const preview = await response.json();
      assert.equal(preview.providerVersion, version); assert.equal(preview.executable, executable);
      assert.equal(service.settings().enabled, false); assert.equal(service.settings().instance, null);
    });
    await t.test('Codex qualifications are owner-only and the CLI route excludes other programs', async () => {
      const list = (cli: string) => qualifications(new Request(`${origin}/api/v1/cli-installations/${cli}/qualifications`,
        {headers:{Authorization:'Bearer '+token,Origin:origin}}), { params: Promise.resolve({cli}) });
      assert.equal((await list('codex')).status, 200);
      assert.equal((await list('agy')).status, 404);
      await withBackgroundAuthorization({decision:'policy'} as BackgroundAuthorization,async()=>assert.equal((await list('codex')).status, 403));
      await binary('codex-cli 0.177.4');
      assert.equal((await request({ action: 'preview', profileId: profile.id })).status, 409);
    });
    await t.test('missing executable is reported without a generic controller error', async () => {
      await rm(executable);
      const response = await request({ action: 'preview', profileId: profile.id });
      assert.equal(response.status, 409); assert.equal((await response.json()).error.code, 'CLI_MISSING');
    });
    await t.test('enable and control refusals retain their status and code', async () => {
      service.services.enabled = () => false;
      for (const body of [
        { action: 'enable', id: randomUUID(), requestId: randomUUID(), digest: 'b'.repeat(64), confirm: true },
        { action: 'inspect', instanceId: randomUUID() },
      ]) {
        const response = await request(body); assert.equal(response.status, body.action === 'enable' ? 403 : 409);
        assert.equal((await response.json()).error.code, body.action === 'enable' ? 'BACKGROUND_DISABLED' : 'INSTANCE_CHANGED');
      }
    });
    await t.test('owner authentication is still required', async () => {
      assert.equal((await request({ action: 'preview', profileId: profile.id }, false)).status, 401);
    });
  } finally {
    if (plane) { plane.attention.stop(); await plane.background.shutdown(); plane.store.close(); }
    bridge.loopbackOrigin = previousOrigin;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved);
    await rm(directory, { recursive: true, force: true });
  }
});
