import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { loadConfig } from '../src/server/config.ts';
import { Store } from '../src/server/store.ts';
import { createRunner, TmuxAdapter } from '../src/server/adapters/tmux.ts';
import { planHash } from '../src/server/planning-documents.ts';
import type { LaunchInstance } from '../src/contracts/launches.ts';

test('Codex upgrade during a managed tmux session and a frozen two-agent Plan', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'altcli-upgrade-')));
  const root = join(dir, 'repo'), fixture = join(root, 'fixture'), marker = join(dir, 'helper-started');
  const config = loadConfig({ ALTCLI_TMUX_SOCKET: join(dir, 'tmux.sock'), ALTCLI_DATA_DIR: join(dir, 'data'),
    ALTCLI_ENABLE_AGENT_LAUNCH: 'true', ALTCLI_TOKEN: 'a'.repeat(64) });
  const tmux = createRunner(config.tmuxBin, config.tmuxSocket), store = new Store(config.dataDir);
  const plane = new ControlPlane(new Controller(config, store, new TmuxAdapter(tmux)));
  try {
    await mkdir(root);
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
    const bytes = randomBytes(32), digest = createHash('sha256').update(bytes).digest('hex');
    await writeFile(fixture, bytes);
    git('init', '-b', 'main'); git('add', 'fixture'); git('commit', '-m', 'fixture'); git('switch', '-c', 'task');
    const project = await plane.projects.add({ path: root });
    const tree = (await plane.projects.discover([], []))[0]!.worktrees[0]!;
    // A deterministic fixture CLI with a real tty and foreground process. Draw the composer and footer the transport verifies.
    const binary = join(dir, 'codex'), source = join(dir, 'composer.c');
    await writeFile(source, String.raw`#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  char input[8192];
  if (argc > 1 && !strcmp(argv[1], "--no-daemon")) {
    snprintf(input, sizeof input, "%s-diagnostic.sh", argv[0]);
    execl("/bin/sh", "sh", input, (char *)NULL); return 1;
  }
  for (;;) {
    fputs("> \0337\r\n\r\nFixture footer\0338", stdout); fflush(stdout);
    if (!fgets(input, sizeof input, stdin)) return 0;
    fputs("\033[J", stdout); fflush(stdout);
    if (!strncmp(input, "Hash ", 5) && system("shasum -a 256 fixture")) return 1;
  }
}
`);
    execFileSync('cc', [source, '-o', binary]);
    const oldVersion = join(dir, 'v1'), newVersion = join(dir, 'v2'), link = join(dir, 'current');
    const helperName = 'codex-code-mode-host';
    for (const version of [oldVersion, newVersion, join(dir, 'custom')]) {
      await mkdir(version);
      const exe = join(version, 'codex');
      // In diagnostic mode the fixture CLI starts a real stalled sibling, reports its startup timeout and exits zero.
      await copyFile(binary, exe);
      await writeFile(exe + '-diagnostic.sh', `#!/bin/sh
  "${version}/${helperName}" &
  helper=$!
  sleep 0.2
  kill "$helper"
  wait "$helper" 2>/dev/null
  echo "gRPC code-mode host timed out waiting for session opening response" >&2
  exit 0
`, { mode: 0o700 });
      if (version !== join(dir, 'custom')) await writeFile(join(version, helperName),
        `#!/bin/sh\necho start >> "${marker}"\nexec /bin/sleep 300\n`, { mode: 0o700 });
    }
    await symlink(oldVersion, link);
    async function profile(label: string, executable: string) {
      return (await plane.launches.profile({ label, executable, args: [], adapterHint: 'codex', enabled: true }))!;
    }
    async function launch(profileId: string) {
      const preview = await plane.launches.preview({ projectId: project.id, items: [{ worktreeId: tree.id, profileId, count: 1 }] });
      assert.deepEqual(preview.blockers, []);
      let item = (await plane.launches.confirm({ requestId: preview.requestId, previewDigest: preview.digest, confirm: true })).items[0]!;
      for (let i = 0; i < 20 && item.status === 'starting'; i++) {
        await new Promise(resolve => setTimeout(resolve, 50)); item = await plane.launches.inspect(item.id);
      }
      assert.equal(item.status, 'running', item.message + (await plane.launches.capture(item.id)).text.trim());
      await tmux(['resize-window', '-t', item.windowId!, '-x', '800', '-y', '30']);
      return item;
    }
    plane.cliInstallations.save('codex',{expectedRevision:0,executable:join(oldVersion,'codex')});
    const pinned = await profile('CX', 'codex');
    const old = await launch(pinned.id);
    const peer = await launch((await profile('Custom peer', join(dir, 'custom', 'codex'))).id);
    assert.equal(old.codeModeHost, true); assert.equal(peer.codeModeHost, undefined);
    await symlink(newVersion, link + '-new'); await rename(link + '-new', link);
    const stale = await plane.launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:pinned.id,count:1}]});
    plane.cliInstallations.save('codex',{expectedRevision:1,executable:join(link,'codex')});
    await assert.rejects(plane.launches.confirm({requestId:stale.requestId,previewDigest:stale.digest,confirm:true}),/changed/i);
    const fresh = await launch(pinned.id);
    assert.equal(old.executable, join(oldVersion, 'codex')); assert.equal(fresh.executable, join(newVersion, 'codex'));

    const state = await plane.state();
    function session(item: LaunchInstance) { return state.sessions.find(s => s.identity.paneId === item.identity!.paneId)!; }
    const original = session(old), healthy = session(peer), replacement = session(fresh);
    async function select(members: typeof state.sessions) {
      const prior = (await plane.state()).groups[0]!;
      const registrations = Object.fromEntries(members.map(s => [s.id, s.registrationId!]));
      const group = await plane.selectGroup(prior.id, { expectedRevision: prior.revision, members: members.map(s => s.id), registrations });
      return { groupId: group.id, groupRevision: group.revision, registrations };
    }
    const selected = await select([healthy, original]);
    const send = (agentId: string, text: string) => plane.submitStandalone({ ...selected, agentId, text, policy: 'peer', confirmReady: true, requestId: randomUUID() });
    const release = (runId: string) => plane.action({ action: 'takeover', runId, confirmReady: true });
    const screen = (item: LaunchInstance) => tmux(['capture-pane', '-p', '-S', '-', '-t', item.identity!.paneId]);
    async function expectDigest(item: LaunchInstance) {
      for (let attempt = 0; attempt < 50; attempt++) {
        if ((await screen(item)).includes(digest + '  fixture')) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('The delivered assignment did not return the independent fixture digest.');
    }
    const initial = await send(original.id, 'Hash the private fixture');
    assert.equal(initial.status, 'delivered', initial.error ?? ''); await expectDigest(old);
    await release(initial.id);
    for (const fault of ['helper', 'installation'] as const) {
      const path = fault === 'helper' ? join(oldVersion, helperName) : old.executable;
      if (fault === 'helper') {
        await chmod(path, 0o600);
        assert.throws(() => plane.launches.assertDispatchComponents(original), /codex-code-mode-host/);
        await rm(path);
      } else await rm(oldVersion, { recursive: true });
      const before = await screen(old), untouched = await screen(fresh);
      const denied = await send(original.id, 'Unsuitable installation');
      assert.equal(denied.status, 'rejected'); assert.ok(denied.error?.includes(path)); assert.ok(denied.error?.includes(old.sessionName));
      assert.match(denied.error!, /Once the session is idle, use Relaunch in Agents → CLI installations/);
      assert.equal(store.activeFor(root), null); assert.equal(await screen(old), before);
      // A refused plain Send ends its run and releases the checkout without a takeover.
      assert.equal(plane.workflow.run(denied.id)!.status, 'completed'); assert.equal(plane.workflow.owner(tree.identity!.indexPath), null);

      const requestId = randomUUID(), baseline = { branch: 'task', head: git('rev-parse', 'HEAD') };
      const work = await plane.submitImplementation({ ...selected, requestId: randomUUID(), agentId: original.id, kind: 'work',
        text: 'Implement the fixture', autoContinue: false, handoff: false, turnLimit: 1, policy: 'peer', confirmReady: true, branch: baseline });
      assert.equal(work.status, 'rejected'); assert.ok(work.error?.includes(path)); assert.equal(await screen(old), before);
      await release(work.id);
      const first = await plane.submitPlan({ ...selected, requestId, text: 'Plan the fixture', baseline, autoContinue: true, requireApproval: true,
        turnLimit: 8, confirmReady: true, implementation: { ...selected, relay: 'commit', agentId: healthy.id, policy: 'peer', handoff: true, branch: baseline } });
      assert.equal(first.status, 'delivered', first.error ?? '');
      const turn = plane.workflow.execution(first.id)!, draft = turn.planning!, document = '# Fixture plan\n';
      await mkdir(dirname(draft.identity.outputPath), { recursive: true }); await writeFile(draft.identity.outputPath, document);
      await writeFile(draft.resultPath, JSON.stringify({ identity: draft.identity, model: 'fixture', outcome: 'complete',
        outputHash: planHash(document), summary: 'Draft complete', reason: null }));
      // The second planner is refused at Start. Capturing the healthy peer cannot clear that refusal.
      assert.equal(plane.workflow.run(requestId)!.status, 'paused');
      await plane.recordEvent({ event: 'turn_complete', source: 'codex', commandId: first.id, paneId: healthy.identity.paneId,
        identity: healthy.identity, socketPath: healthy.identity.socketPath, sessionId: 'peer', sourceTurnId: first.id,
        prompt: turn.wireText, backgroundState: 'clear', settled: true });
      const run = plane.workflow.run(requestId)!;
      assert.equal(run.status, 'paused', run.reason); assert.ok(run.reason.includes(path), run.reason);
      assert.equal(store.get(run.currentCommandId)?.status, 'rejected'); assert.equal(plane.workflow.owner(tree.identity!.indexPath), run.id);
      assert.equal(await screen(old), before); assert.equal(await screen(fresh), untouched);
      if (fault === 'helper') {
        await plane.observedState(); await plane.observedWorkspaces(); await plane.launches.inspect(fresh.id);
        await assert.rejects(readFile(marker), { code: 'ENOENT' });
        const started = Date.now();
        const [diagnostic, concurrent] = await Promise.all([plane.launches.checkFileRead(fresh.id), plane.launches.checkFileRead(fresh.id)]);
        assert.deepEqual(diagnostic, concurrent);
        assert.equal(diagnostic.status, 'timeout'); assert.ok(Date.now() - started < 15_000);
        assert.match(await readFile(marker, 'utf8'), /^start\n$/);
        // Like Codex, launch the silent helper in a separate process group. This time the CLI has no internal timeout.
        const pidFile = join(dir, 'helper.pid'), stalled = join(dir, 'stalled.mjs');
        await writeFile(stalled, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
          const helper = spawn(${JSON.stringify(join(newVersion, helperName))}, [], { detached: true, stdio: 'ignore' });
          writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));`);
        await writeFile(fresh.executable + '-diagnostic.sh', `exec "${process.execPath}" "${stalled}"\n`);
        const start = Date.now();
        assert.equal((await plane.launches.checkFileRead(fresh.id)).status, 'timeout');
        assert.ok(Date.now() - start < 15_500, 'the bounded check includes process cleanup');
        const pid = Number(await readFile(pidFile, 'utf8'));
        // init reaps the terminated helper after the diagnostic CLI exits.
        for (let i = 0; i < 20; i++) {
          try { process.kill(pid, 0); } catch { break; }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        assert.deepEqual(plane.workflow.run(run.id), run); assert.equal(plane.workflow.owner(tree.identity!.indexPath), run.id);
      }
      await release(run.id);
    }
    const next = await select([replacement]);
    const result = await plane.submitStandalone({ ...next, agentId: replacement.id, text: 'Hash the private fixture', policy: 'solo', confirmReady: true, requestId: randomUUID() });
    assert.equal(result.status, 'delivered', result.error ?? ''); await expectDigest(fresh);
    await release(result.id);

    // Change the shared default after the inert pane is marked, immediately before the respawn check.
    const lastPreview = await plane.launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:pinned.id,count:1}]});
    const admission = plane.launches.assertUpgradeAvailable;
    plane.launches.assertUpgradeAvailable = item => {
      admission(item);
      if ('placeholder' in item && item.placeholder) {
        plane.cliInstallations.save('codex',{expectedRevision:2,executable:join(dir,'custom','codex')});
      }
    };
    const retained = (await plane.launches.confirm({requestId:lastPreview.requestId,previewDigest:lastPreview.digest,confirm:true})).items[0]!;
    assert.ok(retained.placeholder);
    assert.equal(retained.status,'uncertain');
    assert.match(retained.message,/changed before startup/);
    assert.equal((await tmux(['display-message','-p','-t',retained.placeholder.paneId,'#{pane_current_command}'])).trim(),'sleep');
  } finally {
    await tmux(['kill-server']).catch(() => {});
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});
