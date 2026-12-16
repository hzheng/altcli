import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { GitChange, Group, ImplementationStart, StandaloneStart } from '../src/contracts/implementation';
import type { WorkflowState } from '../src/contracts/workflow';
import type { ManualSession } from '../src/contracts/terminals';
import { afterSend, chooseAfter, recheckConsole, observationTransport, expandWorktree, editSettings, expand, handOff, openCard, pane, readiness, openAccess, takeControl, showSurface, backToControl, resetPreferences } from './ui';
const headers = { Authorization: `Bearer ${'a'.repeat(64)}` };

/** UI fixture for a validated proposal held by input elsewhere; actual publication and checkpoint checks live in implementation.test.ts. */
async function heldHandoff(page: Page, request: APIRequestContext) {
  const group: Group = await post(request, 'groups', { name: 'Held handoff', members: ['codex', 'claude'] });
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  const id = crypto.randomUUID(), head = 'a'.repeat(40), sha = 'b'.repeat(40), now = new Date().toISOString();
  const registrations = Object.fromEntries(state.sessions.filter(s => group.members.includes(s.id)).map(s => [s.id, s.registrationId!]));
  await post(request, 'instructions', { requestId: id, groupId: group.id, groupRevision: group.revision, registrations,
    agentId: 'claude', text: 'Revise the proposal.', policy: 'peer', confirmReady: true });
  await post(request, 'runs', { runId: id, action: 'pause' });
  const target = { agentId: 'codex', registrationId: registrations.codex! };
  const manual: ManualSession = { id: crypto.randomUUID(), revision: 4, bootId: crypto.randomUUID(), clientInstanceId: crypto.randomUUID(),
    connectionId: crypto.randomUUID(), generation: crypto.randomUUID(), target, targets: [target], live: true, reconciliationRequired: true,
    recoveryRequired: false, inputMayHaveOccurred: true, bytes: 7, createdAt: now, updatedAt: now, reason: 'Keyboard used elsewhere.',
    panes: [], runs: [{ id, commandId: id, priorStatus: 'running' }], writers: [] };
  manual.writers = [{ connectionId: manual.connectionId, clientInstanceId: manual.clientInstanceId, generation: manual.generation,
    target, identity: null, sessionId: null, revision: 2, live: true, bytes: 7, inputMayHaveOccurred: true }];
  const fixture = { manual: true, checkpoint: true, continued: false, checkpointRevision: 1, recovery: '' };
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(); const data: WorkflowState = await response.json(); const run = data.runs.find(r => r.id === id)!;
    const turn = data.executions.find(t => t.commandId === id)!;
    turn.status = 'finished'; delete run.standalone;
    run.status = 'paused'; run.pauseRequested = false; run.autoContinue = true;
    run.reason = 'Original turn validated. Review the terminal input before continuing.';
    run.interaction = { revision: 1, active: true, fault: false, origin: 'keyboard', disposition: 'automatic' };
    const proposal: ImplementationStart = { requestId: id, groupId: group.id, groupRevision: group.revision, registrations,
      agentId: 'claude', kind: 'work', text: 'Revise the proposal.', handoff: true, policy: 'peer', autoContinue: true, turnLimit: 20,
      branch: { branch: 'task/held', head }, confirmReady: true };
    run.implementation = { group, phase: 'implementation', handoff: 'commit', policy: 'peer', workerId: null, revision: 1,
      cwd: run.repository, worktree: { root: run.repository, gitDir: `${run.repository}/.git`, indexPath: `${run.repository}/.git/index` },
      branch: 'task/held', consent: proposal.branch, setup: 'ready', logPath: null, request: proposal, turn: 3,
      taskBaseSha: head, acceptedSha: head, candidateSha: sha, candidateAuthor: 'claude', expectedParentSha: sha, findings: null,
      next: { agentId: 'codex', action: 'review_and_improve', text: 'Review the candidate.', handoff: true },
      latestPublication: { sha, projectChanged: true, entry: { schema: 1, phase: 'implementation', runId: id, commandId: id,
        turn: 3, policyRevision: 1, action: 'work', agentId: 'claude', registrationId: registrations.claude!, parent: head, base: head,
        reviewBase: null, reviewHead: null, model: 'fixture', decision: null, reason: null, needsHuman: false,
        summary: 'Fixed all three image findings.', checks: ['Synthetic regression checks passed.'] } } };
    data.manualSessions = fixture.manual ? [manual] : [];
    data.checkpoints = fixture.checkpoint ? [{ runId: id, commandId: id, revision: fixture.checkpointRevision, kind: 'interaction',
      capturedAt: now, fingerprint: 'fixture', branch: 'task/held', result: sha, sessions: run.participants, processes: {}, external: {}, fault: false, reason: null }] : [];
    data.activities = run.participants.map(p => ({ agentId: p.id, state: 'idle', updatedAt: now, detail: 'Native turn is idle.' }));
    if (fixture.recovery && !fixture.continued) run.recovery = { state: 'confirm', revision: fixture.recovery, evidence: 'a'.repeat(64),
      detail: 'Manual input was recorded.', next: 'Send Codex the review assignment.', recipient: 'Codex',
      result: 'Verified publication bbbbbbbbbbbb', writers: ['Claude · pane %1 · phone · will stop · 3 writes'] };
    if (fixture.continued) { run.status = 'running'; run.implementation.next = null; run.interaction.active = false; data.checkpoints = []; }
    await route.fulfill({ json: data });
  });
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && !observationTransport(r.url())) writes.push(new URL(r.url()).pathname); });
  await page.route('**/api/v1/terminals/stop', async route => {
    const body = route.request().postDataJSON(); expect(body.manualSessionId).toBe(manual.id);
    manual.live = false; manual.revision++; manual.writers = manual.writers.map(w => ({ ...w, live: false, revision: w.revision + 1 }));
    await route.fulfill({ json: manual });
  });
  await page.route('**/api/v1/terminals/reconcile', async route => {
    expect(route.request().postDataJSON()).toMatchObject({ manualSessionId: manual.id, expectedRevision: manual.revision, confirmInspected: true });
    fixture.manual = false; await route.fulfill({ json: { ...manual, reconciliationRequired: false } });
  });
  await page.route('**/api/v1/checkpoints', async route => {
    expect(route.request().postDataJSON()).toMatchObject({ runId: id, commandId: id, expectedRevision: fixture.checkpointRevision, action: 'review_input', confirmReady: true });
    fixture.continued = true; await route.fulfill({ json: { ok: true } });
  });
  await openGroup(page, group);
  return { fixture, writes, id };
}

test('one recovery dialog keeps dismissal read-only and refuses a changed input revision', async ({page, request}) => {
  const {fixture, writes, id} = await heldHandoff(page, request);
  fixture.recovery = crypto.randomUUID();
  const dialog = page.getByRole('dialog', {name: 'Continue with Codex?'});
  await expect(dialog).toBeVisible(); await expect(dialog).toContainText('pane %1');
  await expect(dialog).toContainText('Verified publication'); await expect(dialog).toContainText('/demo/project');
  await expect(dialog.getByRole('button', {name: 'Keep paused'})).toBeFocused();
  await dialog.getByRole('button', {name: 'Keep paused'}).click();
  await expect(dialog).not.toBeVisible(); expect(writes).toEqual([]);
  await page.getByRole('button', {name: 'Review handoff…'}).click();
  fixture.recovery = crypto.randomUUID();
  await expect(dialog.getByRole('alert')).toContainText('activity changed');
  expect(writes).toEqual([]);
  await page.route('**/api/v1/runs', async route => {
    expect(route.request().postDataJSON()).toEqual({ runId: id, action: 'resume', expectedCommandId: id, expectedRevision: fixture.recovery, confirmReady: true });
    fixture.continued = true;
    await route.fulfill({json:{ok:true}});
  });
  await dialog.getByRole('button', {name: 'Review updated input'}).click();
  await dialog.getByRole('button', {name: 'Continue with Codex'}).click();
  await expect.poll(() => writes).toEqual(['/api/v1/runs']);
  await expect(dialog).not.toBeVisible();
});

test('a held peer result names the queued reviewer and continues its checkpoint without takeover', async ({ page, request }) => {
  const { fixture, writes } = await heldHandoff(page, request);
  await expect(page.getByText('Result received; Codex’s review is paused.')).toBeVisible();
  await page.getByRole('button', { name: 'Inspect queued handoff' }).click();
  const result = page.getByLabel('Published handoff result', { exact: true });
  await expect(result).toContainText('Latest validated result from Claude'); await expect(result).toContainText('commit bbbbbbbbbbbb');
  await result.locator('summary').click(); await expect(result).toContainText('Fixed all three image findings.');
  const queued = page.getByRole('status', { name: 'Queued handoff' });
  await expect(queued).toContainText('Queued: review by Codex'); await expect(queued).toContainText('Manual terminal input covering this worktree holds automatic handoffs');
  await expect(queued).toContainText('Take control ends this run');
  const checkpoint = page.getByRole('region', { name: 'Input checkpoint' });
  await expect(checkpoint.getByRole('list', { name: 'Consequences of continuing' })).toContainText('Typing stops');
  await expect(checkpoint).toContainText('This controller run is kept'); expect(writes).toEqual([]);
  await checkpoint.getByRole('button', { name: 'Review input and continue' }).click();
  await expect.poll(() => fixture.continued).toBe(true);
  expect(writes).toEqual(['/api/v1/terminals/stop', '/api/v1/terminals/reconcile', '/api/v1/checkpoints']);
});

test('a refused manual-input decision leaves the queued review untouched', async ({ page, request }) => {
  const { fixture, writes } = await heldHandoff(page, request);
  await page.route('**/api/v1/terminals/reconcile', route => route.fulfill({ status: 409, json: { error: { code: 'MANUAL_CHANGED', message: 'Another writer changed.' } } }));
  await page.getByRole('button', { name: 'Inspect queued handoff' }).click();
  const checkpoint = page.getByRole('region', { name: 'Input checkpoint' });
  await checkpoint.getByRole('button', { name: 'Review input and continue' }).click();
  await expect(checkpoint).toContainText('Another writer changed.');
  expect(fixture.continued).toBe(false); expect(writes).toEqual(['/api/v1/terminals/stop', '/api/v1/terminals/reconcile']);
});

test('leaving and returning while manual input is reconciled cancels the queued continuation', async ({ page, request }) => {
  const { fixture, writes } = await heldHandoff(page, request);
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/terminals/reconcile', async route => { await held; fixture.manual = false; await route.fulfill({ json: { ok: true } }); });
  await page.getByRole('button', { name: 'Inspect queued handoff' }).click();
  const checkpoint = page.getByRole('region', { name: 'Input checkpoint' });
  await checkpoint.getByRole('button', { name: 'Review input and continue' }).click();
  try {
    await expect.poll(() => writes.length).toBe(2);
    const tabs = page.getByRole('navigation', { name: 'Sections' });
    await tabs.getByRole('button', { name: 'Projects', exact: true }).click();
    await tabs.getByRole('button', { name: 'Console', exact: true }).click();
  } finally { release(); }
  await expect(checkpoint).toContainText('checkpoint or view changed');
  expect(fixture.continued).toBe(false); expect(writes).toEqual(['/api/v1/terminals/stop', '/api/v1/terminals/reconcile']);
});

async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(`/api/v1/${path}`, { headers, data }); expect(response.ok()).toBe(true); return response.json();
}
test.beforeEach(async ({ request, page }) => {
  await resetPreferences(request);
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON();
    await route.fulfill({ json: { base: input.base ?? 'b'.repeat(40), baseSubject: 'Baseline change', head: input.head, since: input.base ? 'explicit' : 'recipient', commits: [{ sha: input.head, subject: 'Latest changes' }], candidates: [{ sha: input.base ?? 'b'.repeat(40), subject: 'Baseline change' }] } });
  });
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  for (const run of state.runs.filter((r) => ['running','waiting','paused'].includes(r.status))) await post(request, 'runs', { runId: run.id, action: 'takeover', confirmReady: true });
  for (const repository of [...new Set(state.sessions.map((session) => session.repository))]) await post(request, 'workspaces/reset', { repository, confirmReady: true });
  await post(request, 'sessions', { paneId: '%0', label: 'Codex' }); await post(request, 'sessions', { paneId: '%1', label: 'Claude' });
});
// Finish intercepted polling requests before Playwright closes the page.
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });
test('blocked handoff details require fresh inspection and an explicit recheck click', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Blocked handoff', members: ['codex', 'claude'] });
  const id = crypto.randomUUID(); let revision = crypto.randomUUID(); const actions: unknown[] = [];
  await post(request, 'commands', { requestId: id, agentId: 'codex', kind: 'instruction', text: 'Prior task', confirmReady: true, pairId: group.id, stage: { branch: 'main', head: 'a'.repeat(40) } });
  await post(request, 'runs', { runId: id, action: 'pause' });
  // UI fixture only: real Git/lifecycle/recovery and concurrent decisions are exercised by server tests.
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.runs.find(r => r.id === id)!.blockedHandoff = { commandId: id, revision, backgroundState: 'active',
      backgroundSummary: { tasks: 1, crons: 0, taskTypes: ['local_bash'] }, publishedSha: 'c'.repeat(40), publicationError: null,
      gate: 'Background work remains active; ownership was not transferred.' };
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/runs', async route => { actions.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }); });
  await openGroup(page, group);
  await page.getByRole('button', { name: 'Inspect checkpoint', exact: true }).click();
  const panel = page.getByLabel('Blocked handoff', { exact: true });
  await expect(panel).toContainText('cccccccccccc'); await expect(panel).toContainText('Tasks: 1'); await expect(panel).toContainText('local_bash');
  const button = panel.getByRole('button', { name: 'Recheck and relay', exact: true });
  // One click: the text beside it says what continuing attests, with no checkbox; nothing is sent before the click.
  await expect(panel.getByRole('checkbox')).toHaveCount(0); await expect(panel).toContainText('every checkout writer is settled');
  await expect(button).toBeEnabled(); expect(actions).toEqual([]);
  revision = crypto.randomUUID(); await recheckConsole(page);
  await expect(page.getByRole('button', { name: 'Recheck', exact: true })).toBeEnabled(); expect(actions).toEqual([]);
  await button.click();
  await expect.poll(() => actions.length).toBe(1);
  // The click carries the revision now on screen.
  expect(actions[0]).toEqual({ runId: id, action: 'recheck', confirmReady: true, expectedCommandId: id, expectedRevision: revision });
});
test('the baseline selector lists every candidate, defaults to the earliest, and marks the latest', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Baseline choices', members: ['codex','claude'] });
  const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40) });
    await route.fulfill({ json: data });
  });
  const previews: { base?: string }[] = [];
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON(); previews.push(input);
    const chain = [{ sha: 'b'.repeat(40), subject: 'Reviewed by Claude' }, { sha: 'c'.repeat(40), subject: 'First change' }, { sha: 'd'.repeat(40), subject: 'Second change' }, { sha: input.head, subject: 'Third change' }];
    const at = chain.findIndex((commit) => commit.sha === (input.base ?? 'b'.repeat(40)));
    await route.fulfill({ json: { base: chain[at]!.sha, baseSubject: chain[at]!.subject, head: input.head, since: input.base ? 'explicit' : 'recipient',
      commits: chain.slice(at + 1).reverse(), candidates: chain.slice(at, -1) } });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  // An existing-commit review is asked of its recipient, so Relay Claude sits in Claude's own card.
  const claude = await openCard(page, 'Claude'); await expand(claude, 'Committed review');
  const baseline = claude.getByLabel('Review baseline', { exact: true });
  await expect(baseline.getByRole('option')).toHaveText([
    `bbbbbb · Reviewed by Claude — earliest: all since Claude's last commit`, 'cccccc · First change', 'dddddd · Second change — latest: last commit only', 'Another commit…']);
  await expect(baseline).toHaveValue('b'.repeat(40));
  const line = claude.getByText(/^Relay Claude: /);
  await expect(line).toContainText('3 commits after bbbbbb through aaaaaa'); await expect(line.locator('strong')).toHaveText(`earliest: all since Claude's last commit`);
  const relay = claude.getByRole('button', { name: 'Relay Claude', exact: true }); const ready = (await readiness(page));
  await expect(relay).toBeEnabled();
  await baseline.selectOption('d'.repeat(40));
  await expect(ready).toHaveCount(0); expect(starts).toEqual([]);
  // A chosen baseline is previewed as its own exact range on the server, not estimated from list positions.
  await expect(line).toContainText('1 commit after dddddd through aaaaaa'); await expect(line.locator('strong')).toHaveText('latest: last commit only');
  expect(previews.at(-1)).toMatchObject({ base: 'd'.repeat(40) });
  await baseline.selectOption('c'.repeat(40)); await expect(line).toContainText('2 commits after cccccc'); await expect(line.locator('strong')).toHaveCount(0);
  expect(previews.at(-1)).toMatchObject({ base: 'c'.repeat(40) });
  await editSettings(page); await page.getByLabel('Pause on a reviewer objection').check();
  await expect(relay).toBeEnabled(); expect(starts).toEqual([]);
  await page.screenshot({ path: info.outputPath('baseline-selector.png'), fullPage: true });
  await relay.click(); await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ agentId: 'claude', kind: 'review', reviewBase: 'c'.repeat(40), pauseOnObjection: true, branch: { head: 'a'.repeat(40) } });
});
test('cancelling a preset preview by choosing Another commit leaves the typed preview usable', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Cancelled preview', members: ['codex','claude'] });
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40) });
    await route.fulfill({ json: data });
  });
  let delayed = 0;
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON();
    const chain = [{ sha: 'b'.repeat(40), subject: 'Reviewed by Claude' }, { sha: 'c'.repeat(40), subject: 'First change' }, { sha: 'd'.repeat(40), subject: 'Second change' }, { sha: input.head, subject: 'Third change' }];
    // The preset preview is slow enough to be cancelled by the next selection; the typed preview answers at once.
    if (input.base === 'd'.repeat(40)) { delayed++; await new Promise((resolve) => setTimeout(resolve, 1500)); }
    const at = chain.findIndex((commit) => commit.sha === (input.base ?? 'b'.repeat(40)));
    await route.fulfill({ json: { base: chain[at]!.sha, baseSubject: chain[at]!.subject, head: input.head, since: input.base ? 'explicit' : 'recipient', commits: chain.slice(at + 1).reverse(), candidates: chain.slice(at, -1) } });
  });
  await openGroup(page, group);
  const claude = await openCard(page, 'Claude'); await expand(claude, 'Committed review');
  const baseline = claude.getByLabel('Review baseline', { exact: true }); await expect(baseline).toHaveValue('b'.repeat(40));
  await baseline.selectOption('d'.repeat(40)); await expect(claude.getByText(/^Reading the commits after dddddd/)).toBeVisible();
  await baseline.selectOption('other'); expect(delayed).toBe(1);
  const other = claude.getByRole('region', { name: 'Another baseline', exact: true });
  await other.getByLabel('Review baseline SHA').fill('c'.repeat(40));
  const preview = other.getByRole('button', { name: 'Preview commits', exact: true });
  await expect(preview).toBeEnabled(); await expect(preview).toHaveText('Preview commits');
  await preview.click(); await expect(other.getByRole('listitem')).toHaveCount(2);
  await expect(other).toContainText('Relay Claude: 2 commits after cccccc through aaaaaa');
  // Going back to a preset and returning also leaves nothing stuck.
  await baseline.selectOption('b'.repeat(40)); await expect(claude.getByText(/^Relay Claude: 3 commits after bbbbbb/)).toBeVisible();
  await baseline.selectOption('other'); await expect(preview).toBeEnabled(); await expect(preview).toHaveText('Preview commits');
});
for (const dirty of [false, true]) test(`another baseline requires preview and confirmation and rejects stale HEAD, dirty=${dirty}`, async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Recent commits', members: ['codex','claude'] });
  let head = 'a'.repeat(40); const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { head, clean: !dirty, changes: dirty ? [{ status: 'MM', path: 'app.ts', originalPath: null }] : [], changeCount: dirty ? 1 : 0,
      branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40) });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON();
    await route.fulfill({ json: { base: input.base ?? 'b'.repeat(40), baseSubject: 'Baseline change', head: input.head, since: input.base ? 'explicit' : 'task',
      commits: [{ sha: input.head, subject: 'Latest change' }, ...(input.base ? [{ sha: 'c'.repeat(40), subject: 'Earlier change' }] : [])], candidates: [{ sha: input.base ?? 'b'.repeat(40), subject: 'Baseline change' }] } });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  await chooseAfter((await openCard(page, 'Codex')), 'nothing');
  await expect((await openCard(page, 'Codex')).getByRole('button', {name:'Send Codex',exact:true})).toBeVisible();
  // A dirty checkout is snapshotted by Claude and relayed to Codex from Claude's card; a clean range is reviewed in Codex's own card.
  const scope = await openCard(page, dirty ? 'Claude' : 'Codex');
  await expect(page.locator('.control-pane .pane-actions')).toHaveCount(1);
  if (dirty) await handOff(scope, 'commit_relay'); else await expand(scope, 'Committed review');
  const send = scope.getByRole('button', { name: dirty ? 'Commit current changes & relay Codex' : 'Relay Codex', exact: true }); const baseline = scope.getByLabel('Review baseline', { exact: true });
  const ready = (await readiness(page));
  await expect(baseline.getByRole('option')).toHaveText([`bbbbbb · Baseline change — earliest: all since the task baseline · latest: ${dirty ? 'current changes only' : 'last commit only'}`, 'Another commit…']);
  await baseline.selectOption('other'); const other = scope.getByRole('region', { name: 'Another baseline', exact: true });
  if (dirty) await ready.check(); await expect(send).toBeDisabled(); await expect(send).toHaveAttribute('title', /Enter a baseline commit and preview it first/);
  await other.getByLabel('Review baseline SHA').fill('b'.repeat(40)); await other.getByRole('button', { name: 'Preview commits', exact: true }).click();
  await expect(other.getByRole('listitem')).toHaveCount(2); expect(starts).toEqual([]);
  await expect(other).toContainText(dirty ? 'Relay Codex: 2 commits plus current changes after bbbbbb through the new snapshot (current HEAD aaaaaa)' : 'Relay Codex: 2 commits after bbbbbb through aaaaaa');
  if (dirty) await expect(ready).not.toBeChecked(); else await expect(ready).toHaveCount(0); // a new preview is a new range
  if (dirty) await ready.check(); await expect(send).toBeEnabled();
  head = 'd'.repeat(40);
  await expect(other.getByRole('listitem')).toHaveCount(0, { timeout: 10000 }); await expect(send).toBeDisabled(); if (dirty) await expect(ready).not.toBeChecked();
  await other.getByRole('button', { name: 'Preview commits', exact: true }).click(); await expect(other.getByRole('listitem')).toHaveCount(2);
  if (dirty) await ready.check();
  await other.getByLabel('Review baseline SHA').fill('e'.repeat(40)); await expect(other.getByRole('listitem')).toHaveCount(0);
  await expect(send).toBeDisabled(); if (dirty) await expect(ready).not.toBeChecked(); expect(starts).toEqual([]);
  await other.getByRole('button', { name: 'Preview commits', exact: true }).click(); await expect(other.getByRole('listitem')).toHaveCount(2);
  if (dirty) await ready.check();
  await page.screenshot({ path: info.outputPath('explicit-recent-range.png'), fullPage: true });
  await send.click(); await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ agentId: dirty ? 'claude' : 'codex', kind: dirty ? 'commit' : 'review', reviewBase: 'e'.repeat(40), pauseOnObjection: false, branch: { head: 'd'.repeat(40) } });
  await backToControl(page); await expect(baseline).toHaveValue('b'.repeat(40)); // a delivered relay returns the selector to the earliest candidate
});
test('a log-only derived range has a disabled reason but recent commits can still be previewed', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Log only', members: ['codex','claude'] });
  await page.route('**/api/v1/implementation/preview', async (route) => {
    await route.fulfill({ status: 409, json: { error: { message: 'This range contains no project proposal to review.' } } });
  });
  await taskBranch(page); await openGroup(page, group); // Committed review belongs to task branches
  const claude = await openCard(page, 'Claude'); await expand(claude, 'Committed review');
  const relay = claude.getByRole('button', { name: 'Relay Claude', exact: true });
  await expect(relay).toBeDisabled(); await expect(claude.getByRole('alert')).toContainText('no project proposal');
  await expect(claude.getByLabel('Review baseline', { exact: true })).toHaveValue('other');
  await expect(claude.getByRole('region', { name: 'Another baseline', exact: true })).toBeVisible();
});
for (const dirty of [false, true]) test(`a refused derived range still relays a successfully previewed typed baseline, dirty=${dirty}`, async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Typed after refusal', members: ['codex','claude'] });
  const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40), clean: !dirty,
      changes: dirty ? [{ status: 'MM', path: 'app.ts', originalPath: null }] : [], changeCount: dirty ? 1 : 0 });
    await route.fulfill({ json: data });
  });
  // The derived range holds no project proposal; an older typed baseline does.
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON();
    if (!input.base) return route.fulfill({ status: 409, json: { error: { message: 'This range contains no project proposal to review.' } } });
    await route.fulfill({ json: { base: input.base, baseSubject: 'Older change', head: input.head, since: 'explicit', commits: [{ sha: input.head, subject: 'Journal only' }, { sha: 'd'.repeat(40), subject: 'Project change' }], candidates: [{ sha: input.base, subject: 'Older change' }] } });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  // A dirty checkout snapshots in Codex's card and relays to Claude; a clean one is reviewed in Claude's own card.
  const scope = await openCard(page, dirty ? 'Codex' : 'Claude');
  if (dirty) await handOff(scope, 'commit_relay'); else await expand(scope, 'Committed review');
  const send = scope.getByRole('button', { name: dirty ? 'Commit current changes & relay Claude' : 'Relay Claude', exact: true }); const ready = (await readiness(page));
  await expect(scope.getByLabel('Review baseline', { exact: true })).toHaveValue('other'); await expect(scope.getByRole('alert')).toContainText('no project proposal');
  if (dirty) await ready.check(); await expect(send).toBeDisabled(); await expect(send).toHaveAttribute('title', /Enter a baseline commit and preview it first/);
  const other = scope.getByRole('region', { name: 'Another baseline', exact: true });
  await other.getByLabel('Review baseline SHA').fill('c'.repeat(40)); await other.getByRole('button', { name: 'Preview commits', exact: true }).click();
  await expect(other.getByRole('listitem')).toHaveCount(2); if (dirty) await expect(ready).not.toBeChecked(); // a new preview is a new range
  await expect(scope.getByRole('alert')).toHaveCount(0); // the successful typed preview supersedes the refused derived range
  if (dirty) await ready.check(); await expect(send).toBeEnabled(); await expect(send).not.toHaveAttribute('title', /no project proposal/);
  await send.click(); await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ agentId: dirty ? 'codex' : 'claude', kind: dirty ? 'commit' : 'review', handoff: true, reviewBase: 'c'.repeat(40), branch: { head: 'a'.repeat(40) } });
});
async function openGroup(page: Page, group: Group) {
  await page.goto('/'); await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: `Project ${group.repository.split('/').pop()}`, exact: true }).click();
  await expandWorktree(page, group.repository.split('/').pop()!); await page.getByRole('button', { name: `Open ${group.cwd!.split('/').pop()}`, exact: true }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).click();
}
/** A clean task branch, where committed work and Committed review apply and Stage relay does not. */
async function taskBranch(page: Page) {
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: false, reason: 'A task branch uses committed handoffs.' }, taskBase: 'b'.repeat(40) });
    await route.fulfill({ json: data });
  });
}
async function snapshotAvailable(page: Page, task = true) {
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { ...(task ? { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40) } : {}),
      clean: false, changes: [{ status: 'MM', path: 'app.ts', originalPath: null }], changeCount: 1 });
    await route.fulfill({ json: data });
  });
}
test('committed implementation on a task branch takes explicit branch consent and carries fixed roles', async ({ page, request }, testInfo) => {
  await snapshotAvailable(page);
  const group = await post(request, 'groups', { name: 'Implementation', members: ['codex','claude'] });
  const starts: ImplementationStart[] = [];
  // Browser request contract only. Real Git/publication behavior is tested in implementation.test.ts.
  await page.route('**/api/v1/implementation', async (route) => {
    const input = route.request().postDataJSON() as ImplementationStart; starts.push(input);
    await route.fulfill({ json: { id: input.requestId, status: 'delivered', error: null } });
  });
  await openGroup(page, group);
  // Task branches open in Commit relay. Choosing fixed roles below limits this pair to committed handoffs.
  await showSurface(page, 'Control');
  await expect(afterSend(page, 'commit')).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  const codex = await openCard(page, 'Codex'); await handOff(codex, 'commit');
  await expect(codex.getByRole('button', { name: 'Commit current changes Codex', exact: true })).toBeDisabled();
  await editSettings(page);
  await page.getByLabel('Collaboration', { exact: true }).selectOption('worker_reviewer');
  await afterSend(codex, 'nothing').check();
  await expect(codex.getByRole('checkbox', { name: 'Relay', exact: true })).toBeDisabled();
  await expect(codex.getByRole('button', { name: /Stage-relay review/ })).toHaveCount(0);
  await page.getByLabel('Worker', { exact: true }).selectOption('claude');
  await page.getByLabel('Implementation branch').selectOption('new');
  await page.getByLabel('New branch name').fill('task/browser-fixture');
  const claude = await openCard(page, 'Claude'); await handOff(claude, 'commit');
  await expect(claude.getByRole('group', { name: 'Ready for implementation acknowledgement' })).toContainText('creating and switching to task/browser-fixture');
  expect(starts).toHaveLength(0);
  await (await readiness(page)).check();
  await page.screenshot({ path: testInfo.outputPath('implementation.png'), fullPage: true });
  await claude.getByRole('button', { name: 'Commit current changes Claude', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ groupId: group.id, agentId: 'claude', policy: 'worker_reviewer', workerId: 'claude', kind: 'commit', handoff: false, autoContinue: false,
    branch: { branch: 'task/current', head: 'a'.repeat(40), newBranch: 'task/browser-fixture' }, replaceDraft: true, confirmReady: true });
  expect(starts[0]).not.toHaveProperty('text'); // a hand-off as it stands carries no instruction
  expect(starts[0]).not.toHaveProperty('logPath'); // the journal stays in AltCLI unless the project opts into a tracked mirror
  await backToControl(page); await expect((await readiness(page))).not.toBeChecked();
  await page.getByRole('button', { name: 'Lock', exact: true }).click(); expect(starts).toHaveLength(1);
});
test('a tracked relay log is an explicit opt-in whose path is sent only when enabled', async ({ page, request }) => {
  await snapshotAvailable(page);
  const group = await post(request, 'groups', { name: 'Tracked log', members: ['codex','claude'] });
  const starts: ImplementationStart[] = []; const previews: { logPath?: string }[] = [];
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON(); previews.push(input);
    await route.fulfill({ json: { base: input.base ?? 'b'.repeat(40), baseSubject: 'Baseline change', head: input.head, since: 'task', commits: [], candidates: [{ sha: input.base ?? 'b'.repeat(40), subject: 'Baseline change' }, { sha: input.head, subject: 'Current' }] } });
  });
  await openGroup(page, group);
  // A snapshot relay previews its range, so the log preference must reach that preview.
  const codex = await openCard(page, 'Codex'); await handOff(codex, 'commit_relay');
  await editSettings(page);
  await expect(page.getByLabel('Tracked relay log')).toHaveCount(0);
  await expect(page.getByText(/journal stays in AltCLI/)).toBeVisible();
  await page.getByLabel('Implementation branch').selectOption('new'); await page.getByLabel('New branch name').fill('task/tracked');
  await expect.poll(() => previews.length).toBeGreaterThan(0); expect(previews.at(-1)).not.toHaveProperty('logPath');
  await page.getByLabel('Also track the journal in the repository').check();
  const path = page.getByLabel('Tracked relay log'); await expect(path).toHaveValue('RELAY-LOG.jsonl');
  await path.fill('docs/relay-log.jsonl');
  await expect.poll(() => previews.at(-1)?.logPath).toBe('docs/relay-log.jsonl');
  await handOff(codex, 'commit'); await (await readiness(page)).check();
  await codex.getByRole('button', { name: 'Commit current changes Codex', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ kind: 'commit', logPath: 'docs/relay-log.jsonl' });
});
test('solo implementation has one participant and no automatic review controls', async ({ page, request }) => {
  await post(request, 'sessions', { paneId: '%3', label: 'Solo worker' });
  const group = await post(request, 'groups', { name: 'Solo', members: ['solo-worker'] });
  let payload: StandaloneStart | null = null;
  await page.route('**/api/v1/instructions', async (route) => { payload = route.request().postDataJSON(); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  await editSettings(page);
  await expect(page.getByLabel('Collaboration', { exact: true })).toHaveValue('solo');
  const solo = await openCard(page, 'Solo worker');
  // A clean checkout has nothing to snapshot, and a solo card never offers a relay or a peer.
  await expect(solo.getByRole('button', { name: 'Commit current changes Solo worker', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Relay / })).toHaveCount(0);
  await expect(afterSend(solo).locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(page.getByLabel('Automatic collaboration after the initial review')).toHaveCount(0);
  await page.getByLabel('Implementation branch').selectOption('stay'); await solo.getByLabel('Instruction for Solo worker').fill('Work once.');
  await solo.getByRole('button', { name: 'Send Solo worker', exact: true }).click();
  await expect.poll(() => payload).toMatchObject({ policy: 'solo', agentId: 'solo-worker', text: 'Work once.' });
});
for (const policy of ['peer', 'worker_reviewer'] as const) test(`${policy} relay of new commits targets the named peer with the derived baseline`, async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Existing review', members: ['codex','claude'] });
  const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40) });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  const previews: { recipient?: string; taskBase?: string; base?: string; commitPending?: boolean }[] = [];
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON(); previews.push(input);
    await route.fulfill({ json: { base: 'b'.repeat(40), baseSubject: 'Reviewed', head: input.head, since: 'recipient', commits: [{ sha: input.head, subject: 'Latest changes' }], candidates: [{ sha: 'b'.repeat(40), subject: 'Reviewed' }] } });
  });
  await openGroup(page, group); await editSettings(page); await page.getByLabel('Collaboration', { exact: true }).selectOption(policy);
  const afterPolicy = previews.length;
  const claude = await openCard(page, 'Claude'); await expand(claude, 'Committed review');
  await expect(claude.getByText(/^Relay Claude: 1 commit after bbbbbb through aaaaaa — earliest: all since Claude's last commit · latest: last commit only\. Newest: Latest changes/)).toBeVisible();
  // Each card previews the range its own agent would review; Claude's card asks for Claude.
  expect(previews.filter((preview) => preview.recipient === 'claude').at(-1)).toMatchObject({ recipient: 'claude', taskBase: 'b'.repeat(40), commitPending: false });
  expect(previews.filter((preview) => preview.recipient === 'claude').at(-1)!.base).toBeUndefined();
  if (policy === 'worker_reviewer') expect(previews.slice(afterPolicy).some((preview) => preview.recipient === 'codex')).toBe(false); // the fixed worker never reviews
  const review = claude.getByRole('button', { name: 'Relay Claude', exact: true });
  await expect(review).toBeEnabled(); await expect(await readiness(page)).toHaveCount(0);
  await review.click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ kind: 'review', agentId: 'claude', policy, reviewBase: 'b'.repeat(40), branch: { head: 'a'.repeat(40) } });
});
test('an integration branch is a starting point only: no continue option, and the task-branch path is explained', async ({ page, request }) => {
  await snapshotAvailable(page, false);
  // A one-agent group: Stage relay needs two, so the committed-work settings (and their integration-branch guidance) apply.
  const group = await post(request, 'groups', { name: 'On main', members: ['codex'] }); let payload: ImplementationStart | null = null;
  await page.route('**/api/v1/implementation', async (route) => { payload = route.request().postDataJSON(); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); await editSettings(page);
  const picker = page.getByLabel('Implementation branch', { exact: true });
  await expect(picker).toHaveValue(''); await expect(picker.locator('option[value="stay"]')).toHaveCount(0);
  await expect(page.locator('#implementation-settings-editor')).toContainText('main is an integration branch');
  await expect(page.locator('#implementation-settings-editor')).toContainText('separate squash merge or pull request');
  const codex = await openCard(page, 'Codex');
  await expect(afterSend(codex).locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await picker.selectOption('new'); await page.getByLabel('New branch name').fill('task/from-main');
  // Preparing a branch choice does not change which branch is actually checked out.
  await expect(afterSend(codex).locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(codex.getByRole('button', { name: /Commit current changes/ })).toHaveCount(0); expect(payload).toBeNull();
});
test('reconciliation discovers the restarted peer for the next Commit without a workspace reset', async ({ page, request }, info) => {
  await snapshotAvailable(page);
  const group = await post(request, 'groups', { name: 'Recovery', members: ['codex', 'claude'] });
  const runId = crypto.randomUUID();
  await post(request, 'commands', { requestId: runId, agentId: 'codex', kind: 'instruction', text: 'Prior task', confirmReady: true, pairId: group.id, stage: { branch: 'main', head: 'a'.repeat(40) } });
  const starts: ImplementationStart[] = []; const resets: unknown[] = []; const renewed = crypto.randomUUID();
  // Discovery evidence is simulated; pause and takeover use the real API/store. Server tests cover actual rebinding.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    const owned = data.runs.some((run) => run.id === runId && run.status !== 'stopped');
    data.instances = data.instances.map((instance) => instance.agentId === 'claude' ? { ...instance, status: owned ? 'replaced' : 'current' } : instance);
    if (!owned) data.sessions = data.sessions.map((session) => session.id === 'claude' ? { ...session, registrationId: renewed } : session);
    await route.fulfill({ json: data });
  });
  page.on('request', (outgoing) => { if (outgoing.method() === 'POST' && outgoing.url().endsWith('/api/v1/workspaces/reset')) resets.push(outgoing.postDataJSON()); });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  await expect(page.getByRole('button', { name: 'Codex', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const warning = page.getByRole('button', { name: /^Details: CLI identity changed/ });
  await expect(warning).toHaveAccessibleName(/CLI identity changed for Claude/); await warning.click();
  await expect(page.locator('#access-item-identity')).toContainText('rediscovered');
  // The reset is offered once, in Control access, and stays blocked while the controller owns the checkout.
  await expect((await openAccess(page)).getByRole('group', { name: 'Workspace reset' }).getByRole('button', { name: 'Reset workspace…', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Pause the controller', exact: true }).click();
  await takeControl(page);
  await expect(page.getByRole('button', { name: /^(Pause the controller|Take control…)$/ })).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(pane(page, 'Claude').locator('.activity-word')).not.toHaveText('attention');
  expect(starts).toEqual([]); expect(resets).toEqual([]);
  await editSettings(page); await page.getByLabel('Implementation branch').selectOption('new');
  await page.getByLabel('New branch name').fill('task/after-recovery');
  const codex = await openCard(page, 'Codex'); await handOff(codex, 'commit');
  const send = codex.getByRole('button', { name: 'Commit current changes Codex', exact: true }); const ready = (await readiness(page));
  await expect(send).toBeDisabled(); await expect(ready).not.toBeChecked();
  await ready.check();
  await page.screenshot({ path: info.outputPath('reconciled-peer-ready.png'), fullPage: true });
  await send.click(); await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ groupId: group.id, kind: 'commit', handoff: false, autoContinue: false, confirmReady: true, registrations: { claude: renewed } });
  expect(resets).toEqual([]);
  // Finish the post-send state/discovery refresh before teardown removes their route handlers.
  await backToControl(page); await expect(await readiness(page)).toBeEnabled();
});
test('an unknown peer blocks sending and Recheck requires fresh readiness after identity recovers', async ({ page, request }) => {
  await snapshotAvailable(page);
  const group = await post(request, 'groups', { name: 'Peer identity', members: ['codex', 'claude'] });
  let unknown = false;
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.mode = 'tmux';
    data.instances = data.instances.map((instance) => ({ ...instance, status: unknown && instance.agentId === 'claude' ? 'unknown' : 'current' }));
    await route.fulfill({ json: data });
  });
  await openGroup(page, group);
  await editSettings(page); await page.getByLabel('Implementation branch').selectOption('new'); await page.getByLabel('New branch name').fill('task/identity');
  const codex = await openCard(page, 'Codex'); await handOff(codex, 'commit');
  const ready = (await readiness(page)); const send = codex.getByRole('button', { name: 'Commit current changes Codex', exact: true });
  await ready.check(); await expect(send).toBeEnabled(); unknown = true;
  await expect(ready).toBeDisabled({ timeout: 10000 }); await expect(ready).not.toBeChecked();
  await expect(send).toHaveAttribute('title', /^The host cannot confirm the CLI process for Claude/);
  await expect(page.getByRole('button', { name: /^Details: CLI identity changed/ })).toHaveCount(0);
  unknown = false; await recheckConsole(page);
  await expect(ready).toBeEnabled(); await expect(ready).not.toBeChecked(); await expect(send).toBeDisabled();
  await ready.check(); await expect(send).toBeEnabled();
});
test('an existing task branch keeps its baseline: inferred values are confirmed, missing ones must be entered', async ({ page, request }) => {
  await snapshotAvailable(page);
  const group = await post(request, 'groups', { name: 'Existing task', members: ['codex', 'claude'] }); let payload: ImplementationStart | null = null;
  let taskBase: string | null = 'c'.repeat(40);
  await page.route('**/api/v1/workspaces', async (route) => { const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) if (workspace.cwd === '/demo/project') workspace.git = { ...workspace.git, branch: 'task/existing', integration: false, stageRelay: { eligible: true, reason: null }, taskBase, clean: false, changes: [{ status: 'MM', path: 'app.ts', originalPath: null }], changeCount: 1 };
    await route.fulfill({ json: data }); });
  await page.route('**/api/v1/implementation', async (route) => { payload = route.request().postDataJSON(); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); await editSettings(page);
  await expect(page.getByLabel('Implementation branch', { exact: true })).toHaveValue('stay');
  await expect(page.getByLabel('Task baseline commit')).toHaveValue('c'.repeat(40));
  const codex = await openCard(page, 'Codex'); await handOff(codex, 'commit');
  const commit = codex.getByRole('button', { name: 'Commit current changes Codex', exact: true }); const ready = (await readiness(page));
  await ready.check(); await commit.click();
  await expect.poll(() => payload).toMatchObject({ branch: { branch: 'task/existing', head: 'a'.repeat(40), taskBase: 'c'.repeat(40) } });
  await backToControl(page);
  // When no baseline can be inferred, relay waits for a full commit ID even after readiness is confirmed.
  taskBase = null; await recheckConsole(page);
  await ready.check();
  await expect(page.getByLabel('Task baseline commit')).toHaveValue(''); await expect(commit).toBeDisabled();
  await page.getByLabel('Task baseline commit').fill('d'.repeat(40)); await ready.check();
  await expect(commit).toBeEnabled();
});
test('a changed branch tip invalidates the displayed readiness confirmation', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Current group', members: ['codex', 'claude'] });
  let head = 'a'.repeat(40);
  await page.route('**/api/v1/workspaces', async (route) => { const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { head, branch: 'task/tip', integration: false, taskBase: head, clean: false, changeCount: 1 });
    await route.fulfill({ json: data }); });
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex'); await codex.getByLabel('Instruction for Codex').fill('Check the tip.');
  await chooseAfter(codex, 'commit');
  const ready = (await readiness(page)); const send = codex.getByRole('button', { name: 'Send & commit Codex', exact: true });
  await ready.check(); await expect(send).toBeEnabled(); head = 'b'.repeat(40);
  await expect(ready).not.toBeChecked({ timeout: 10000 });
  await expect(send).toBeDisabled();
});
for (const phase of ['Plan', 'Implementation'] as const) test(`${phase} applies action-specific dirty-file gates and requires new consent after Recheck`, async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Clean start', members: ['codex','claude'] });
  const changes: GitChange[] = [
    { status: 'M ', path: 'src/staged.ts', originalPath: null },
    { status: ' M', path: 'src/unstaged.ts', originalPath: null },
    { status: 'MM', path: 'src/both.ts', originalPath: null },
    { status: '??', path: 'new <script>.txt', originalPath: null },
    { status: 'R ', path: 'new name.ts', originalPath: 'old name.ts' },
  ];
  let dirty = false; let starts = 0; let task = phase === 'Implementation';
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { ...(task ? { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40) } : {}),
      clean: !dirty, changes: dirty ? changes : [], changeCount: dirty ? changes.length : 0 });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts++; await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await page.route('**/api/v1/planning', async (route) => { starts++; await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  // Choose the card before confirming anything: choosing a pane is a view switch that revokes readiness.
  const codex = await openCard(page, 'Codex');
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: phase === 'Plan' ? 'Plan & Implement' : 'Implement', exact: true }).click();
  if (phase === 'Plan') await page.getByRole('radiogroup', { name: 'After planning' }).locator('input[value="commit"]').check();
  await editSettings(page);
  await page.getByLabel('Implementation branch', { exact: true }).selectOption('new');
  await page.getByLabel('New branch name').fill('task/clean-start');
  if (phase === 'Plan') await page.getByLabel('Task brief').fill('A scoped task.'); else await handOff(codex, 'commit');
  const ready = phase === 'Plan' ? (await readiness(page, 'Ready for planning')) : (await readiness(page));
  await ready.check(); dirty = true;
  // Let polling invalidate an existing confirmation, without a click clearing it for us.
  if (phase === 'Plan') await expect(ready).toBeDisabled({ timeout: 10000 });
  await expect(ready).not.toBeChecked({ timeout: 10000 });
  const warning = page.getByRole('region', { name: 'Uncommitted changes', exact: true });
  if (phase === 'Plan') {
    await warning.locator('summary').filter({ hasText: /changed path/ }).click();
    const files = warning.getByRole('list', { name: 'Blocking files' });
    await expect(files.getByRole('listitem')).toHaveCount(5);
    await expect(files.getByRole('listitem').filter({ hasText: 'src/staged.ts' })).toContainText('Staged');
    await expect(files.getByRole('listitem').filter({ hasText: 'src/unstaged.ts' })).toContainText('Unstaged');
    await expect(files.getByRole('listitem').filter({ hasText: 'src/both.ts' })).toContainText('Staged + Unstaged');
    await expect(files).toContainText('new <script>.txt'); await expect(files).toContainText('old name.ts → new name.ts');
    await expect(warning.locator('script')).toHaveCount(0);
    await expect(warning).toContainText('Creating a branch alone does not make the checkout clean');
    await expect(warning).toContainText('choose a Review baseline and use Relay'); await expect(warning).toContainText('After send → Nothing and Relay checked');
  } else {
    await expect(warning).toHaveCount(0);
    await codex.locator('summary').filter({ hasText: /changed path/ }).click();
    const files = codex.getByRole('list', { name: 'Paths included in this commit' });
    await expect(files.getByRole('listitem')).toHaveCount(5);
    await expect(files).toContainText('old name.ts → new name.ts');
    await expect(files).toContainText('new <script>.txt');
    await expect(files.locator('script')).toHaveCount(0);
  }
  await expect(page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true })).toBeEnabled();
  await expect(page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Implement', exact: true })).toBeEnabled();
  const start = phase === 'Plan' ? page.getByRole('button', { name: 'Start Plan', exact: true }) : codex.getByRole('button', { name: 'Commit current changes Codex', exact: true });
  await expect(start).toBeDisabled();
  if (phase === 'Implementation') {
    await ready.check(); await expect(start).toBeEnabled();
    // Dirty input never blocks an instruction: with text the same button does the work first, and a plain Send needs no branch at all.
    await codex.getByLabel('Instruction for Codex').fill('A scoped task.'); await ready.check();
    await expect(codex.getByRole('button', { name: 'Send & commit Codex', exact: true })).toBeEnabled();
    await chooseAfter(codex, 'nothing');
    await expect(codex.getByRole('button', { name: 'Send Codex', exact: true })).toBeEnabled();
    await handOff(codex, 'commit_relay'); await ready.check();
    const relay = codex.getByRole('button', { name: 'Commit current changes & relay Claude', exact: true });
    await expect(relay).toBeEnabled();
    await expect(relay).toHaveAttribute('title', /selected baseline through the new commit to Claude after validating/);
    await handOff(codex, 'commit');
  }
  await page.screenshot({ path: info.outputPath('dirty-workspace.png'), fullPage: true });
  // Returning to the same clean branch/head via polling cannot resurrect the old confirmation.
  dirty = false; await expect(page.locator('.context-bar')).toContainText('· clean', { timeout: 10000 });
  await expect(warning).toHaveCount(0);
  await expect(ready).toBeEnabled(); await expect(ready).not.toBeChecked();
  // A clean checkout has nothing to snapshot, so the Implementation card offers no Commit at all.
  if (phase === 'Plan') await expect(start).toBeDisabled(); else await expect(start).toHaveCount(0);
  await ready.check(); await recheckConsole(page);
  await expect(ready).toBeEnabled(); await expect(ready).not.toBeChecked(); expect(starts).toBe(0);
  if (phase === 'Implementation') { dirty = true; await recheckConsole(page); await expect(start).toBeVisible(); }
  await ready.check(); await start.click(); await expect.poll(() => starts).toBe(1);
  dirty = true; await recheckConsole(page);
  if (phase === 'Plan') await expect(warning).toBeVisible(); else await expect(warning).toHaveCount(0);
  // Main defaults to Stage relay. Committed work requires separate task branch consent.
  task = false; await recheckConsole(page);
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Implement', exact: true }).click(); await showSurface(page, 'Control');
  await expect(afterSend(page, 'nothing')).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  await expect((await readiness(page, 'Ready to send'))).toHaveCount(0); expect(starts).toBe(1);
  for (const name of ['Codex', 'Claude']) {
    const card = await openCard(page, name);
    await expect(card.getByRole('button', { name: `Stage-relay review by ${name}` })).toBeVisible();
  }
});
test('failed Git recheck blocks Send until inspection recovers', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Read failure', members: ['codex', 'claude'] }); let failure = false;
  await page.route('**/api/v1/workspaces', async (route) => {
    if (failure) await route.fulfill({ status: 503, json: { error: { message: 'Workspace inspection unavailable' } } });
    else await route.continue();
  });
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex'); await codex.getByLabel('Instruction for Codex').fill('Wait for reliable Git state.');
  await chooseAfter(codex, 'nothing');
  const send = codex.getByRole('button', { name: 'Send Codex', exact: true }); await expect(send).toBeEnabled(); failure = true;
  const recheck = page.locator('.context-bar').getByRole('button', { name: 'Recheck', exact: true });
  const position = await recheck.boundingBox();
  await recheckConsole(page);
  await expect(send).toBeDisabled();
  await expect(page.getByRole('alert').filter({ hasText: 'Workspace inspection unavailable' })).toBeVisible();
  await expect(recheck).toBeEnabled();
  await expect(recheck).toHaveAccessibleDescription(/Workspace inspection unavailable/);
  expect(await recheck.boundingBox()).toMatchObject({ x: position!.x, width: position!.width });
  failure = false; await recheckConsole(page);
  await expect(send).toBeEnabled(); await expect(await readiness(page)).toHaveCount(0);
});

for (const automatic of [false, true]) test(`After send offers Stage relay on main without committing, automatic=${automatic}`, async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Stage after send', members: ['codex', 'claude'] });
  await snapshotAvailable(page, false);
  const starts: Record<string, unknown>[] = []; let committed = 0;
  await page.route('**/api/v1/commands', async route => { starts.push(route.request().postDataJSON()); await route.continue(); });
  await page.route('**/api/v1/implementation', async route => { committed++; await route.abort(); });
  await openGroup(page, group);
  // On main the settings are Stage relay's: no implementation branch can be prepared, only continuation and the turn limit.
  await editSettings(page); await expect(page.getByLabel('Implementation branch')).toHaveCount(0);
  await page.getByLabel('Automatic collaboration after the initial review').setChecked(automatic);
  await page.getByLabel('Maximum automatic implementation turns').fill('7');
  const codex = await openCard(page, 'Codex'); const after = afterSend(codex);
  await expect(after.locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(after.locator('input[value="nothing"]')).toBeChecked(); await codex.getByRole('checkbox', { name: 'Relay', exact: true }).uncheck();
  const ready = await readiness(page);
  await codex.getByRole('checkbox', { name: 'Relay', exact: true }).check(); await expect(ready).toHaveCount(0);
  const send = codex.getByRole('button', { name: 'Send Codex & stage-relay to Claude', exact: true });
  // Even a dirty checkout needs an instruction; the Stage follow-up must never become a commit snapshot.
  await expect(send).toBeDisabled();
  await expect(codex.getByRole('button', { name: /Commit current changes/ })).toHaveCount(0);
  await codex.getByLabel('Instruction for Codex').fill('Fix the main checkout without committing.');
  await expect(ready).toHaveCount(0);
  await expect(send).toBeEnabled();
  await expect(send).toHaveAttribute('title', /accepted changes are staged/);
  await expect(codex).toContainText('main at aaaaaaa');
  expect(starts).toEqual([]); await page.screenshot({ path: info.outputPath('stage-after-send.png'), fullPage: true });
  const [response] = await Promise.all([page.waitForResponse('**/api/v1/commands'), send.click()]);
  expect(response.ok()).toBe(true); expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ agentId: 'codex', pairId: group.id, kind: 'instruction', text: 'Fix the main checkout without committing.',
    handoff: true, autoContinue: automatic, turnLimit: 7, stage: { branch: 'main', head: 'a'.repeat(40) }, confirmReady: true });
  expect(starts[0]).not.toHaveProperty('branch'); expect(starts[0]).not.toHaveProperty('keyboardSettlement'); expect(committed).toBe(0);
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  const run = state.runs.find(r => r.id === starts[0]!.requestId)!;
  expect(run.stage).toEqual({ branch: 'main', head: 'a'.repeat(40) }); expect(run.implementation).toBeUndefined(); expect(run.standalone).toBeUndefined();
  const turn = state.executions.find(t => t.commandId === run.currentCommandId)!;
  const agent = run.participants.find(p => p.id === turn.agentId)!;
  await post(request, 'events', { commandId: turn.commandId, event: 'turn_started', source: agent.agentType, paneId: agent.identity.paneId,
    socketPath: agent.identity.socketPath, identity: agent.identity, sessionId: 'stage-session', sourceTurnId: `stage-${turn.commandId}`, prompt: turn.wireText });
  await backToControl(page);
  const update = page.getByRole('region', { name: 'Update working agents' });
  await expect(update).toContainText('Sending an update stops further Stage relay handoffs.');
  await expect(update.getByRole('checkbox', { name: /I inspected/ })).toHaveCount(0);
  await update.getByLabel('Add detail to this task').fill('1\tInclude the small case.');
  const [receipt] = await Promise.all([page.waitForResponse('**/api/v1/interactions'), update.getByRole('button', { name: 'Send update to Codex' }).click()]);
  expect(await receipt.json()).toMatchObject({ status: 'delivered', input: { commandId: turn.commandId, text: '1 Include the small case.' } });
});

test('task peers explicitly choose Stage relay for one run, then return to Commit relay', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Task review', members: ['codex', 'claude'] });
  await snapshotAvailable(page);
  const starts: Record<string, unknown>[] = [];
  await page.route('**/api/v1/commands', async route => {
    starts.push(route.request().postDataJSON());
    await route.fulfill({ json: { status: 'delivered' } });
  });
  const commits: ImplementationStart[] = [];
  await page.route('**/api/v1/implementation', async route => {
    commits.push(route.request().postDataJSON());
    await route.fulfill({ json: { status: 'delivered' } });
  });
  await openGroup(page, group);
  await showSurface(page, 'Control');
  await expect(page.getByRole('radiogroup', { name: 'Relay mode' })).toHaveCount(0);
  const card = await openCard(page, 'Codex');
  await expect(afterSend(card, 'commit')).toBeChecked();
  await expect(card.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  await (await readiness(page)).check();
  await afterSend(card, 'nothing').check();
  await expect(card.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  await expect(afterSend(card, 'nothing')).toBeChecked();
  await expect(card.getByText('Committed review', { exact: true })).toHaveCount(0);
  const ready = await readiness(page, 'Ready to send');
  await expect(ready).toHaveCount(0);
  const review = page.getByRole('button', { name: 'Stage-relay review by Codex ↗' });
  await expect(review).toBeEnabled();
  await review.click(); await backToControl(page);
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ agentId: 'codex', pairId: group.id, kind: 'relay', stage: { branch: 'task/current', head: 'a'.repeat(40) } });
  await expect(afterSend(card, 'commit')).toBeChecked();
  await expect(card.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  await expect(afterSend(card).locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(await readiness(page)).not.toBeChecked();
  expect(commits).toHaveLength(0);
  const author = await openCard(page, 'Claude');
  await author.getByLabel('Instruction for Claude').fill('Implement the next change.');
  await chooseAfter(author, 'commit_relay');
  await (await readiness(page)).check();
  await author.getByRole('button', { name: 'Send & commit Claude → relay Codex' }).click();
  await expect.poll(() => commits.length).toBe(1);
  expect(commits[0]).toMatchObject({ agentId: 'claude', groupId: group.id, kind: 'work', handoff: true,
    branch: { branch: 'task/current', head: 'a'.repeat(40) } });
  expect(starts).toHaveLength(1);
});

test('After send follows the checked-out default branch and preserves Stage relay gates', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Default branch', members: ['codex', 'claude'] });
  let branch = 'task/current', enabled = true; const starts: Record<string, unknown>[] = [];
  await page.route('**/api/v1/workspaces', async route => {
    const response = await route.fetch(), data = await response.json();
    for (const workspace of data.workspaces) {
      workspace.branch = branch;
      Object.assign(workspace.git, { branch, head: 'c'.repeat(40), primary: 'develop', integration: branch === 'develop',
        taskBase: 'b'.repeat(40), stageRelay: { eligible: true, reason: null } });
    }
    for (const project of data.projects ?? []) for (const tree of project.worktrees) if (tree.path === '/demo/project') tree.branch = branch;
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/state', async route => { const response = await route.fetch(); const data = await response.json(); await route.fulfill({ json: { ...data, legacyEnabled: enabled } }); });
  await page.route('**/api/v1/commands', async route => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); const codex = await openCard(page, 'Codex'); const after = afterSend(codex);
  await expect(after.locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await codex.getByLabel('Instruction for Codex').fill('Make the requested change.');
  await chooseAfter(codex, 'commit_relay'); const ready = await readiness(page);
  branch = 'develop'; await recheckConsole(page);
  await expect(page.getByRole('combobox', { name: 'Switch worktree' }).locator('option:checked')).toContainText('develop');
  await openCard(page, 'Codex');
  await expect(after.locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']); await expect(after.locator('input[value="nothing"]')).toBeChecked(); await expect(ready).toHaveCount(0);
  await codex.getByRole('checkbox', { name: 'Relay', exact: true }).check(); const send = codex.getByRole('button', { name: 'Send Codex & stage-relay to Claude', exact: true });
  await expect(send).toBeEnabled();
  enabled = false; await recheckConsole(page);
  await expect(send).toBeDisabled(); await expect(codex.getByRole('status')).toContainText('Stage relay is disabled on this host');
  enabled = true; await recheckConsole(page); await expect(ready).toHaveCount(0);
  // Peer relay uses Stage on the default branch.
  await editSettings(page); await expect(page.getByLabel('Collaboration', { exact: true })).toBeEnabled(); await expect(page.getByLabel('Collaboration', { exact: true })).toHaveValue('peer');
  await expect(page.getByLabel('Implementation branch')).toHaveCount(0); await expect(page.getByLabel('Pause on a reviewer objection')).toHaveCount(0);
  await page.getByLabel('Maximum automatic implementation turns').fill('201');
  await expect(send).toBeDisabled(); await expect(codex.getByRole('status')).toContainText('1 to 200');
  await page.getByLabel('Maximum automatic implementation turns').fill('7'); await expect(ready).toHaveCount(0);
  expect(starts).toEqual([]); await send.click(); await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ kind: 'instruction', handoff: true, stage: { branch: 'develop', head: 'c'.repeat(40) }, turnLimit: 7 });
  // Leaving the default branch drops a saved Stage choice, as reaching it drops a commit choice, and committed review returns.
  branch = 'task/current'; await recheckConsole(page);
  await expect(page.getByRole('combobox', { name: 'Switch worktree' }).locator('option:checked')).toContainText('task/current'); await openCard(page, 'Codex');
  await expect(after.locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']); await expect(after.locator('input[value="commit"]')).toBeChecked();
  await expect(codex.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  await expect(codex.getByText('Committed review', { exact: true })).toBeVisible();
});

test('Stage-relay review in the card sends the staging review with optional context; ⌘/Ctrl+Enter sends only what the button could', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Card review', members: ['codex', 'claude'] });
  const starts: Record<string, unknown>[] = []; const sent: Record<string, unknown>[] = [];
  await page.route('**/api/v1/commands', async route => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await page.route('**/api/v1/instructions', async route => { sent.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  // Stage relay's continuation and turn limit are the saved Collaboration settings.
  await editSettings(page); const turns = page.getByLabel('Maximum automatic implementation turns'); await turns.fill('9'); await turns.press('Enter');
  const codex = await openCard(page, 'Codex'); const draft = codex.getByLabel('Instruction for Codex');
  await draft.fill('   ');
  await draft.press('ControlOrMeta+Enter'); await page.waitForTimeout(300); expect(sent).toEqual([]); expect(starts).toEqual([]);
  await draft.fill('Focus on the retry path.'); await expect(await readiness(page)).toHaveCount(0);
  await codex.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toEqual({ requestId: expect.any(String), agentId: 'codex', pairId: group.id, groupRevision: group.revision, kind: 'relay', text: 'Focus on the retry path.', handoff: false,
    stage: { branch: 'main', head: 'a'.repeat(40) }, autoContinue: true, turnLimit: 9, registrations: expect.any(Object), replaceDraft: true, confirmReady: true });
  await backToControl(page); await expect(draft).toHaveValue(''); // the review consumed its context
  await chooseAfter(codex, 'nothing'); await draft.fill('Explain only.'); await draft.press('ControlOrMeta+Enter');
  await expect.poll(() => sent.length).toBe(1); expect(sent[0]).toMatchObject({ agentId: 'codex', text: 'Explain only.' }); expect(starts).toHaveLength(1);
});
test('Stage relay after Send requires two selected agents on main', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'One agent on main', members: ['codex'] });
  await openGroup(page, group); const codex = await openCard(page, 'Codex');
  await expect(afterSend(codex).locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(page.getByRole('radiogroup', { name: 'Relay mode' })).toHaveCount(0);
  await expect(codex.getByRole('button', { name: /stage-relay/i })).toHaveCount(0);
  await expect(page.getByLabel('First agent')).toHaveCount(0);
});

test('a one-agent task branch keeps Commit relay without a Stage relay prompt', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Solo task', members: ['codex'] });
  await snapshotAvailable(page);
  await openGroup(page, group); await showSurface(page, 'Control');
  const codex = await openCard(page, 'Codex');
  await expect(afterSend(codex).locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(page.getByRole('radiogroup', { name: 'Relay mode' })).toHaveCount(0);
  await expect(page.getByText(/^Stage relay on .* needs a two-member group/)).toHaveCount(0);
});

test('plain Send ignores branch setup and automation; every action explains its commit behavior', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Button help', members: ['codex','claude'] });
  const sent: StandaloneStart[] = []; let commits = 0; let dirty = false;
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40),
      clean: !dirty, changes: dirty ? [{ status: 'MM', path: 'app.ts', originalPath: null }] : [], changeCount: dirty ? 1 : 0 });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/instructions', async (route) => { sent.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await page.route('**/api/v1/implementation', async (route) => { commits++; await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex');
  await chooseAfter(codex, 'nothing');
  await expect(codex.getByRole('button', { name: 'Send Codex', exact: true })).toHaveAttribute('title', /No automatic commit, branch change, or relay/);
  await chooseAfter(codex, 'commit');
  await expect(codex.getByRole('button', { name: 'Send & commit Codex', exact: true })).toHaveAttribute('title', /publishes one handoff commit.*and stops/);
  await chooseAfter(codex, 'commit_relay');
  await expect(codex.getByRole('button', { name: 'Send & commit Codex → relay Claude', exact: true })).toHaveAttribute('title', /relays that commit to Claude for review.*Claude reviews only what Codex commits/);
  await chooseAfter(codex, 'nothing');
  const claude = await openCard(page, 'Claude'); await expand(claude, 'Committed review');
  await expect(claude.getByRole('button', { name: 'Relay Claude', exact: true })).toHaveAttribute('title', /every commit after the chosen baseline.*everything new to Claude/);
  await expect(claude.getByText('Relay handoffs replace the recipient’s unsent prompt text. Further handoffs are automatic, up to 20 turns.', { exact: false })).toBeVisible();
  // With automatic collaboration, Pause on objection still holds an objection for Next turn.
  const pause = page.getByLabel('Pause on a reviewer objection');
  await editSettings(page); await expect(page.getByLabel('Automatic collaboration after the initial review')).toBeChecked(); await pause.check();
  await expect(claude.getByText('Further handoffs are automatic, up to 20 turns, except that a reviewer objection waits for Next turn.', { exact: false })).toBeVisible();
  await pause.uncheck(); await expect(claude.getByText('Further handoffs are automatic, up to 20 turns.', { exact: false })).toBeVisible();
  dirty = true; await recheckConsole(page);
  await handOff(await openCard(page, 'Codex'), 'commit');
  await expect(codex.getByRole('button', { name: 'Commit current changes Codex', exact: true })).toHaveAttribute('title', /Commit current changes Codex:.*local handoff commit with Git hooks disabled/);
  await editSettings(page);
  await page.getByLabel('Collaboration', { exact: true }).selectOption('worker_reviewer');
  await page.getByLabel('Worker', { exact: true }).selectOption('claude');
  await handOff(await openCard(page, 'Claude'), 'commit');
  await expect(claude.getByRole('button', { name: 'Commit current changes Claude', exact: true })).toHaveAttribute('title', /Commit current changes Claude:/);
  // The fixed reviewer's card only reviews: no Send and no snapshot of its own.
  await expect(page.getByRole('region', { name: 'Actions for Codex' }).getByRole('button', { name: /^Send / })).toHaveCount(0);
  dirty = false; await recheckConsole(page);
  const reviewer = await openCard(page, 'Codex'); await expand(reviewer, 'Committed review');
  await expect(reviewer.getByRole('button', { name: 'Relay Codex', exact: true })).toHaveAttribute('title', /reviewer reports without changing project content/);
  await page.getByLabel('Implementation branch').selectOption('new');
  await page.getByLabel('New branch name').fill('task/not-created-by-send');
  const worker = await openCard(page, 'Claude'); await chooseAfter(worker, 'nothing');
  await worker.getByLabel('Instruction for Claude').fill('Explain this code.');
  await worker.getByRole('button', { name: 'Send Claude', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ agentId: 'claude', workerId: 'claude', policy: 'worker_reviewer', text: 'Explain this code.' });
  expect(sent[0]).not.toHaveProperty('branch'); expect(sent[0]).not.toHaveProperty('autoContinue'); expect(commits).toBe(0);
});

test('an active plain Send may dirty the checkout without displaying a clean-checkout warning', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Standalone edits', members: ['codex','claude'] });
  let dirty = false;
  // Git discovery is mocked; instruction delivery and ownership use the mock backend API.
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) if (workspace.cwd === '/demo/project') Object.assign(workspace.git, {
      clean: !dirty, changes: dirty ? [{ status: ' M', path: 'src/work.ts', originalPath: null }] : [], changeCount: dirty ? 1 : 0,
    });
    await route.fulfill({ json: data });
  });
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex');
  await chooseAfter(codex, 'nothing');
  await codex.getByLabel('Instruction for Codex').fill('Make the requested edits without committing.');
  await codex.getByRole('button', { name: 'Send Codex', exact: true }).click(); await backToControl(page);
  await openAccess(page); await expect(page.getByRole('button', { name: 'Take control…', exact: true })).toBeVisible();
  dirty = true; await recheckConsole(page);
  await expect(page.locator('.context-bar')).toContainText('· 1 uncommitted');
  await expect(page.getByRole('status', { name: 'Worktree details', exact: true })).toHaveAccessibleDescription(/· 1 uncommitted/);
  await expect(page.getByRole('region', { name: 'Uncommitted changes', exact: true })).toHaveCount(0);
  // Owned work has a contextual draft; starting a second assignment or changing follow-up is unavailable.
  const update = page.getByRole('region', { name: 'Input for Codex', exact: true });
  // Open the peer's tab. Only the run's current agent can receive input.
  const tabs = page.getByRole('tablist', { name: 'Agent controls' });
  const codexTab = tabs.getByRole('tab', { name: 'Codex' }), claudeTab = tabs.getByRole('tab', { name: 'Claude' });
  await expect(codexTab).toHaveAttribute('aria-selected', 'true');
  const first = (await codexTab.boundingBox())!, second = (await claudeTab.boundingBox())!;
  expect(second.x - first.x - first.width).toBeGreaterThanOrEqual(12);
  expect(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await claudeTab.click();
  await expect(page.getByRole('tabpanel', { name: 'Claude' })).toBeVisible();
  await expect(page.locator('.control-pane .control-agent .pane-actions:visible')).toHaveCount(1);
  await expect(update).toBeHidden();
  const other = page.getByRole('region', { name: 'Input for Claude', exact: true });
  await expect(other).toBeVisible();
  await expect(other.getByRole('button', { name: 'Send update to Claude' })).toBeDisabled();
  await claudeTab.press('ArrowRight'); await expect(codexTab).toBeFocused();
  await expect(codexTab).toHaveAttribute('aria-selected', 'true');
  await expect(other).toBeHidden();
  await expect(update.locator('.zone-label')).toHaveText('⌨️ Input to Codex · run in progress');
  await update.getByLabel('Add detail for Codex').fill('Keep this draft while native acknowledgment is pending.');
  await expect(update.getByRole('button', { name: 'Send update to Codex' })).toBeDisabled();
  await expect(afterSend(update)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('send-in-progress.png'), fullPage: true });
  // The owned run sets the phase; the next-run phase switch returns once nothing owns the checkout.
  await expect(page.getByRole('group', { name: 'Phase' })).toHaveCount(0); await expect(page.getByRole('group', { name: 'Controller run' })).toContainText('STANDALONE');
  await expect(page.getByRole('region', { name: 'Uncommitted changes', exact: true })).toHaveCount(0);
});

for (const policy of ['peer', 'worker_reviewer'] as const) test(`Relay adapts to dirty input and snapshots before review with ${policy} roles`, async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Adaptive relay', members: ['codex','claude'] });
  let dirty = false; const starts: ImplementationStart[] = []; const previews: {base?: string; commitPending: boolean}[] = [];
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40), clean: !dirty,
      changes: dirty ? [{ status: 'MM', path: 'app.ts', originalPath: null }] : [], changeCount: dirty ? 1 : 0 });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON(); const base = input.base ?? 'b'.repeat(40);
    // Bind assertions to the visible completed preview; earlier reads can finish across a fixture transition.
    previews.push(input);
    await route.fulfill({ json: { base, baseSubject: 'Baseline change', head: input.head, since: input.base ? 'explicit' : 'task',
      commits: base === input.head ? [] : [{ sha: input.head, subject: 'Latest changes' }],
      candidates: [{ sha: base, subject: 'Baseline change' }, ...(!input.base ? [{ sha: 'c'.repeat(40), subject: 'Earlier change' }] : []),
        ...(input.commitPending && base !== input.head ? [{ sha: input.head, subject: 'Latest changes' }] : [])] } });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); await editSettings(page);
  await page.getByLabel('Collaboration', { exact: true }).selectOption(policy);
  if (policy === 'worker_reviewer') await page.getByLabel('Worker', { exact: true }).selectOption('claude');
  const peer = policy === 'peer' ? 'Claude' : 'Codex';
  const worker = policy === 'peer' ? 'codex' : 'claude';
  // On a clean checkout the peer's own card reviews committed work.
  const reviewer = await openCard(page, peer); await expand(reviewer, 'Committed review');
  await reviewer.getByLabel('Review baseline', { exact: true }).selectOption('c'.repeat(40));
  await expect(reviewer.getByText(new RegExp(`Relay ${peer}: 1 commit after cccccc`))).toBeVisible();
  expect(previews.at(-1)).toMatchObject({base:'c'.repeat(40),commitPending:false});
  await expect(reviewer.getByRole('button', { name: `Relay ${peer}`, exact: true })).toBeEnabled();
  dirty = true; await recheckConsole(page);
  await expect(reviewer.getByText('Committed review', { exact: true })).toHaveCount(0);
  // On a dirty checkout the worker snapshots the current changes and relays them to the same peer.
  const author = await openCard(page, worker === 'codex' ? 'Codex' : 'Claude'); await handOff(author, 'commit_relay');
  const ready = (await readiness(page)); const baseline = author.getByLabel('Review baseline', { exact: true });
  const relay = author.getByRole('button', { name: `Commit current changes & relay ${peer}`, exact: true });
  await expect(relay).toBeVisible(); await expect(relay).toBeDisabled(); await expect(ready).not.toBeChecked();
  await expect(baseline).toHaveValue('b'.repeat(40));
  await baseline.selectOption('a'.repeat(40));
  await expect(author.getByText(new RegExp(`Relay ${peer}: 0 commits plus current changes after aaaaaa`))).toBeVisible();
  expect(previews.at(-1)).toMatchObject({base:'a'.repeat(40),commitPending:true});
  await ready.check(); await expect(relay).toBeEnabled();
  await baseline.selectOption('c'.repeat(40));
  await expect(author.getByText(new RegExp(`Relay ${peer}: 1 commit plus current changes after cccccc`))).toBeVisible();
  expect(previews.at(-1)).toMatchObject({base:'c'.repeat(40),commitPending:true});
  await expect(ready).not.toBeChecked();
  await editSettings(page);
  await page.getByLabel('Automatic collaboration after the initial review').uncheck();
  await ready.check(); await expect(relay).toBeEnabled();
  // A clean/dirty transition revokes snapshot consent before changing the action back to a committed-range review.
  dirty = false; await recheckConsole(page);
  await expect(relay).toHaveCount(0); await expect(ready).toHaveCount(0);
  await openCard(page, peer); await expand(reviewer, 'Committed review');
  await expect(reviewer.getByRole('button', { name: `Relay ${peer}`, exact: true })).toBeEnabled();
  dirty = true; await recheckConsole(page);
  await expect(reviewer.getByText('Committed review', { exact: true })).toHaveCount(0);
  await openCard(page, worker === 'codex' ? 'Codex' : 'Claude');
  await expect(relay).toBeDisabled(); await expect(ready).not.toBeChecked(); await expect(baseline).toHaveValue('c'.repeat(40));
  await expect(author.getByText(new RegExp(`Relay ${peer}: 1 commit plus current changes after cccccc`))).toBeVisible();
  await ready.check(); await relay.click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ agentId: worker, kind: 'commit', handoff: true, autoContinue: false, policy, branch: { head: 'a'.repeat(40) } });
  expect(starts[0]).toHaveProperty('reviewBase', 'c'.repeat(40)); expect(starts[0]).not.toHaveProperty('text');
});
for (const policy of ['peer', 'worker_reviewer'] as const) test(`dirty Commit snapshots without an instruction with ${policy} roles`, async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Finish existing work', members: ['codex','claude'] });
  const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: workspace.git.head,
      clean: false, changes: [{ status: 'MM', path: 'src/work.ts', originalPath: null }], changeCount: 1, fingerprint: 'e'.repeat(64) });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); await editSettings(page);
  await page.getByLabel('Collaboration', { exact: true }).selectOption(policy);
  if (policy === 'worker_reviewer') await page.getByLabel('Worker', { exact: true }).selectOption('codex');
  const codex = await openCard(page, 'Codex'); await chooseAfter(codex, 'commit');
  // With an instruction the button does that work first; only an empty instruction hands the changes off as they stand.
  await codex.getByLabel('Instruction for Codex').fill('Implement retry support later.');
  await expect(codex.getByRole('button', { name: 'Send & commit Codex', exact: true })).toBeVisible();
  await handOff(codex, 'commit_relay');
  // The loaded range is part of what readiness confirms; confirming before it arrives would be revoked.
  await expect(codex.getByText(/^Relay Claude: 1 commit plus current changes after /)).toBeVisible();
  await (await readiness(page)).check();
  await expect(page.getByRole('region', { name: 'Uncommitted changes', exact: true })).toHaveCount(0);
  await expect(codex.getByRole('button', { name: 'Commit current changes & relay Claude', exact: true })).toBeEnabled();
  await handOff(codex, 'commit'); await (await readiness(page)).check();
  const send = codex.getByRole('button', { name: 'Commit current changes Codex', exact: true });
  await expect(send).toHaveAttribute('title', /snapshot all staged, unstaged and nonignored untracked changes as they stand/);
  await send.click(); await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]!.text).toBeUndefined();
  // The host refuses the start unless the checkout still matches the displayed changes that were confirmed.
  expect(starts[0]).toMatchObject({ kind: 'commit', handoff: false, autoContinue: false, policy, branch: { branch: 'task/current' }, existingChanges: 'e'.repeat(64) });
});

test('a finished human objection explains disabled input beside its check and requires deliberate takeover', async ({ page, request }, info) => {
  const group: Group = await post(request, 'groups', { name: 'Human objection', members: ['codex','claude'] });
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  const id = crypto.randomUUID();
  await post(request, 'instructions', { requestId: id, groupId: group.id, groupRevision: group.revision,
    registrations: Object.fromEntries(state.sessions.filter(s => group.members.includes(s.id)).map(s => [s.id, s.registrationId])),
    agentId: 'claude', text: 'Inspect the proposal.', policy: 'peer', confirmReady: true });
  await post(request, 'runs', { runId: id, action: 'pause' });
  const head = 'a'.repeat(40);
  const proposal: ImplementationStart = { requestId: id, groupId: group.id, groupRevision: group.revision,
    registrations: Object.fromEntries(state.sessions.filter(s => group.members.includes(s.id)).map(s => [s.id, s.registrationId!])),
    agentId: 'claude', kind: 'work', text: 'Inspect the proposal.', handoff: false, policy: 'peer', autoContinue: false, turnLimit: 20,
    branch: { branch: 'main', head, newBranch: 'task/objection' }, confirmReady: true };
  // Simulated publication/display state; real result correlation remains covered by workflow tests.
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(); const data: WorkflowState = await response.json(); const run = data.runs.find(r => r.id === id)!;
    if (run.status === 'paused') {
      const turn = data.executions.find(t => t.commandId === run.currentCommandId)!;
      turn.status = 'finished'; run.reason = 'Human direction required: choose the supported filter policy.';
      run.implementation = { group, phase: 'implementation', handoff: 'commit', policy: 'peer', workerId: null, revision: 1,
        cwd: run.repository, worktree: { root: run.repository, gitDir: `${run.repository}/.git`, indexPath: `${run.repository}/.git/index` },
        branch: 'task/objection', consent: proposal.branch, setup: 'ready', logPath: null, request: proposal, turn: 2,
        taskBaseSha: head, acceptedSha: head, candidateSha: head, candidateAuthor: 'codex', expectedParentSha: head, findings: 'Choose the supported filter policy.', next: null,
        latestPublication: { sha: head, projectChanged: false, entry: { schema: 1, phase: 'implementation', runId: id, commandId: run.currentCommandId,
          turn: 2, policyRevision: 1, action: 'review', agentId: 'claude', registrationId: proposal.registrations.claude!, parent: head, base: head, reviewBase: head, reviewHead: head,
          model: 'fixture', decision: 'object', reason: 'Choose the supported filter policy.', needsHuman: true, summary: 'Needs a decision.', checks: [] } } };
    }
    await route.fulfill({ json: data });
  });
  const writes: string[] = []; page.on('request', request => { if (request.method() === 'POST' && !observationTransport(request.url())) writes.push(new URL(request.url()).pathname); });
  await openGroup(page, group); await openCard(page, 'Claude'); const access = await openAccess(page);
  const update = page.getByRole('region', { name: 'Input for Claude', exact: true });
  await update.getByLabel('Add detail for Claude').fill('Use normal Git status behavior.');
  // The check sits beside the input; Take control is offered right there too, and in Control access.
  const check = update.getByRole('group', { name: 'Input check for Claude' });
  await expect(page.locator('#altcli-control').locator('details.take-control-here')).toHaveAttribute('open', '');
  await expect(check.getByRole('checkbox')).toHaveCount(0);
  await expect(check).toContainText('This run paused after an objection requiring human direction.');
  await expect(check).toContainText('Take control');
  await expect(update.locator('.zone-label')).toContainText('controller paused · turn finished');
  await expect(update).not.toContainText('After the current task:');
  await expect(update.getByRole('button', { name: 'Send update to Claude' })).toBeDisabled();
  await showSurface(page, 'Terminal'); await showSurface(page, 'Control');
  await expect(check.getByRole('checkbox')).toHaveCount(0); expect(writes).toEqual([]);
  await page.screenshot({ path: info.outputPath('objection-input-disabled.png'), fullPage: true });
  // Taking control needs no trip to Control access: one check beside the input lists what it ends.
  const here = page.locator('#altcli-control').locator('details.take-control-here');
  await expect(here.getByRole('list', { name: 'Consequences of proceeding' })).toContainText('paused run for');
  await expect(here.getByRole('button', { name: 'Take control', exact: true })).toBeDisabled();
  await here.getByRole('checkbox', { name: 'Take control here', exact: true }).check(); expect(writes).toEqual([]);
  await here.getByRole('button', { name: 'Take control', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Access · you', exact: true })).toBeVisible();
  await expect(update).toHaveCount(0); await expect(access).toBeVisible();
  expect(writes).toEqual(['/api/v1/runs']);
  await expect(await openCard(page, 'Claude')).toBeVisible();
});

test('owned composer sends literal input only to the acknowledged holder and checkpoints final release', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Input controls', members: ['codex','claude'] });
  await openGroup(page, group); const initial = await openCard(page, 'Codex');
  await chooseAfter(initial, 'nothing');
  await initial.getByLabel('Instruction for Codex').fill('Explain the current task.');
  await initial.getByRole('button', { name: 'Send Codex', exact: true }).click(); await backToControl(page);
  const update = page.getByRole('region', { name: 'Input for Codex', exact: true });
  await update.getByLabel('Add detail for Codex').fill('Explain empty input.');
  await expect(update.getByRole('button', { name: 'Send update to Codex' })).toBeDisabled();
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  const run = state.runs.find((r) => r.status === 'running' && r.standalone)!;
  const turn = state.executions.find((e) => e.commandId === run.currentCommandId)!; const agent = run.participants.find((p) => p.id === turn.agentId)!;
  const lifecycle = { commandId: turn.commandId, source: agent.agentType, paneId: agent.identity.paneId, socketPath: agent.identity.socketPath, identity: agent.identity,
    cliPid: agent.cliPid, startedAt: new Date().toISOString(), sessionId: 'fixture-input', sourceTurnId: 'fixture-input-turn',
    prompt: turn.wireText, settled: true, backgroundState: 'clear' };
  await post(request, 'events', { ...lifecycle, event: 'turn_started' });
  // The native acknowledgment enables sending directly to the working agent.
  const inspected = update.getByRole('checkbox', { name: /I inspected Codex/ }); await expect(inspected).toHaveCount(0);
  await expect(update.getByRole('button', { name: 'Send update to Codex' })).toBeEnabled({ timeout: 8000 });
  const tabs = page.getByRole('tablist', { name: 'Agent controls' });
  const codexTab = tabs.getByRole('tab', { name: 'Codex' }), claudeTab = tabs.getByRole('tab', { name: 'Claude' });
  await codexTab.press('End'); await expect(claudeTab).toBeFocused();
  const other = page.getByRole('region', { name: 'Input for Claude', exact: true });
  await other.getByLabel('Add detail for Claude').fill('Keep this separate draft.');
  await expect(update).toBeHidden();
  await expect(other.getByRole('checkbox', { name: /I inspected Claude/ })).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'Send update to Claude' })).toBeDisabled();
  await claudeTab.press('Home'); await expect(codexTab).toBeFocused();
  await expect(update.getByLabel('Add detail for Codex')).toHaveValue('Explain empty input.');
  await expect(inspected).toHaveCount(0);
  await codexTab.press('ArrowLeft');
  await expect(other.getByLabel('Add detail for Claude')).toHaveValue('Keep this separate draft.');
  await codexTab.click();
  await update.getByRole('button', { name: 'Send update to Codex' }).click(); await backToControl(page);
  await expect(update.getByLabel('Add detail for Codex')).toHaveValue('');
  await expand(update, 'Terminal controls'); await update.getByLabel('Literal answer for Codex').fill('1');
  await update.getByRole('button', { name: 'Send answer', exact: true }).click(); await backToControl(page);
  await expect(update.getByLabel('Literal answer for Codex')).toHaveValue('');
  await update.getByRole('button', { name: 'Esc…', exact: true }).click();
  await expect(update.getByRole('button', { name: 'Send Escape', exact: true })).toBeVisible();
  await update.getByRole('button', { name: 'Cancel', exact: true }).click();
  const current: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  expect(current.interactions!.filter((r) => r.input.runId === run.id).map((r) => r.input.text)).toEqual(['Explain empty input.', '1']);
  await post(request, 'events', { ...lifecycle, event: 'turn_complete' });
  const checkpoint = page.getByRole('dialog', { name: 'Finish this run?' });
  await expect(checkpoint.getByRole('checkbox')).toHaveCount(0);
  await expect(checkpoint).toContainText('Close this completed run.');
  const finish = checkpoint.getByRole('button', { name: 'Finish this run' });
  await expect(finish).toBeEnabled();
  await page.screenshot({ path: info.outputPath('input-checkpoint.png'), fullPage: true });
  await finish.click();
  await expect(page.getByRole('button', { name: 'Access · you', exact: true })).toBeVisible();
});
