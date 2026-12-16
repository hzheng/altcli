import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Group, ImplementationRun } from '../src/contracts/implementation';
import type { PlanDecision, PlanStart } from '../src/contracts/planning';
import type { RelayRun, WorkflowState } from '../src/contracts/workflow';
import { newPlanning } from '../src/server/planning-state';
import { captureViews, activeControl, recheckConsole, observationTransport, expandWorktree, editSettings, openAccess, readiness, resetPreferences, chooseLayout } from './ui';
const headers = { Authorization: `Bearer ${'a'.repeat(64)}` };
async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(`/api/v1/${path}`, { headers, data }); expect(response.ok()).toBe(true); return response.json();
}
test.beforeEach(async ({ request }) => {
  await resetPreferences(request);
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  for (const run of state.runs.filter((r) => ['running','waiting','paused'].includes(r.status))) await post(request, 'runs', { runId: run.id, action: 'takeover', confirmReady: true });
  for (const repository of [...new Set(state.sessions.map((session) => session.repository))]) await post(request, 'workspaces/reset', { repository, confirmReady: true });
  await post(request, 'sessions', { paneId: '%0', label: 'Codex' }); await post(request, 'sessions', { paneId: '%1', label: 'Claude' });
});
// Finish intercepted polling requests before Playwright closes the page.
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });
async function openGroup(page: Page, group: Group) {
  await page.goto('/'); await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: `Project ${group.repository.split('/').pop()}`, exact: true }).click();
  await expandWorktree(page, group.repository.split('/').pop()!); await page.getByRole('button', { name: `Open ${group.cwd!.split('/').pop()}`, exact: true }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).click();
}
test('Plan and Implementation are explicit readonly choices; Plan collects independent gate and branch settings', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Planners', members: ['codex','claude'] });
  const starts: PlanStart[] = [];
  await page.route('**/api/v1/planning', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Plan setup' })).toBeVisible();
  await expect(page.getByLabel('Require my approval before implementation')).toBeChecked();
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Implement', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Implementation settings' })).toBeVisible(); expect(starts).toHaveLength(0);
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await expect(page.getByLabel('After planning: implementation group')).toHaveCount(0);
  await page.getByLabel('Task brief').fill('Plan a scoped feature with verifiable acceptance checks.');
  await editSettings(page); // the settings editor is collapsed until opened; Collaboration settings inside it is always shown
  await page.getByLabel('Automatic collaboration across both phases').uncheck();
  await expect(page.getByLabel('Require my approval before implementation')).toBeChecked();
  await expect(page.getByLabel('Pause on a reviewer objection')).not.toBeChecked();
  const approval = page.getByLabel('Require my approval before implementation');
  await approval.uncheck();
  const settings = page.getByRole('button', { name: 'Run settings', exact: true });
  await settings.click();
  const readinessGroup = page.getByRole('group', { name: 'Readiness for Plan' });
  await expect(readinessGroup).toContainText('Implementation waits for your Next turn');
  await editSettings(page); await approval.check(); await settings.click();
  await expect(readinessGroup).toContainText('Implementation waits for your approval');
  await page.screenshot({ path: info.outputPath('planning-setup.png'), fullPage: true });
  await page.getByRole('button', { name: 'Start Plan', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ groupId: group.id, autoContinue: false, requireApproval: true, pauseOnObjection: false, confirmReady: true, implementation: { groupId: group.id, policy: 'peer', handoff: true, branch: null } });
  await page.getByRole('button', { name: 'Lock', exact: true }).click(); expect(starts).toHaveLength(1);
});
test('Start Plan explains blockers and enables itself when the brief and settings are valid', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Planners', members: ['codex','claude'] }); let starts = 0;
  await page.route('**/api/v1/planning', async (route) => { starts++; await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  const start = page.getByRole('button', { name: 'Start Plan', exact: true }); const ready = (await readiness(page, 'Ready for planning'));
  const reason = page.getByRole('region', { name: 'Plan setup' }).getByRole('status');
  await expect(start).toBeDisabled(); await expect(reason).toHaveText('Enter the task brief.');
  await expect(start).toHaveAccessibleDescription('Enter the task brief.');
  await page.getByLabel('Task brief').fill('Plan a scoped feature.');
  await expect(ready).toHaveCount(0);
  await expect(reason).toHaveCount(0); await expect(start).toBeEnabled(); await expect(start).toHaveAttribute('title', 'Start document-only planning.');
  await editSettings(page); await page.getByLabel('Maximum automatic turns across both phases').fill('0');
  await expect(ready).toHaveCount(0); await expect(reason).toHaveText('Set the maximum automatic turns to a whole number from 1 to 200.');
  await page.getByLabel('Maximum automatic turns across both phases').fill('20'); await expect(reason).toHaveCount(0);
  await start.click(); await expect.poll(() => starts).toBe(1);
});
test('a refused Start Plan shows the server reason beside its button and Recheck clears it', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Planners', members: ['codex','claude'] }); let starts = 0;
  await page.route('**/api/v1/planning', async (route) => { starts++; await route.fulfill({ status: 409, json: { error: { message: 'Planning must preserve its clean branch and code baseline.' } } }); });
  await openGroup(page, group); await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  const setup = page.getByRole('region', { name: 'Plan setup' });
  await page.getByLabel('Task brief').fill('Plan a scoped feature.');
  await page.getByRole('button', { name: 'Start Plan', exact: true }).click(); await expect.poll(() => starts).toBe(1);
  // The refusal appears beside Start Plan, not only in the console message below the history.
  await expect(setup.getByRole('alert')).toHaveText('Planning must preserve its clean branch and code baseline.');
  await expect(page.getByRole('status').filter({ hasText: 'Planning must preserve' })).toHaveCount(0);
  await recheckConsole(page); await expect(setup.getByRole('alert')).toHaveCount(0);
});
test('an unconfirmed Plan start reports the failure once and keeps the host error in request details', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Planners', members: ['codex','claude'] });
  const ids: string[] = [];
  await page.route('**/api/v1/planning', async route => {
    ids.push(route.request().postDataJSON().requestId);
    await route.fulfill({ status: 503, json: { error: { message: 'The host lost contact with tmux.' } } });
  });
  await openGroup(page, group); await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await page.getByLabel('Task brief').fill('Plan this feature.');
  await page.getByRole('button', { name: 'Start Plan', exact: true }).click();
  const warning = page.getByRole('alert').filter({ hasText: 'Request delivery uncertain' });
  await expect(warning).toBeInViewport();
  await expect(page.getByRole('region', { name: 'Plan setup' }).getByRole('alert')).toHaveCount(0);
  await warning.getByRole('button', { name: /Details/ }).click();
  const issue = page.locator('#access-item-request'); await expect(issue).toBeFocused();
  const diagnostic = issue.getByText('The host lost contact with tmux.', { exact: true });
  await expect(diagnostic).toBeHidden(); await issue.getByText('Request details', { exact: true }).click();
  await expect(diagnostic).toBeVisible(); expect(ids).toEqual([await issue.locator('code').innerText()]);
});
test('Plan needs two selected agents and can preauthorize automatic Implementation', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Plan', members: ['codex', 'claude'] }); let start: PlanStart | null = null;
  await page.route('**/api/v1/planning', async (route) => { start = route.request().postDataJSON(); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group); await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await page.getByRole('radiogroup', { name: 'After planning' }).locator('input[value="commit"]').check();
  await page.getByLabel('Task brief').fill('Plan first, then implement.');
  const planner = page.getByRole('group', { name: 'Planners' }).getByRole('checkbox').first();
  await planner.uncheck();
  await expect(page.getByRole('button', { name: 'Start Plan', exact: true })).toBeDisabled();
  await expect(page.getByText('Plan & Implement currently requires exactly two agents.')).toBeVisible();
  await planner.check();
  await editSettings(page); await page.getByLabel('Require my approval before implementation').uncheck();
  await page.getByLabel('Pause on a reviewer objection').check();
  await page.getByLabel('Implementation branch', { exact: true }).selectOption('new'); await page.getByLabel('New branch name').fill('task/after-plan');
  await page.getByRole('button', { name: 'Run settings', exact: true }).click();
  const effects = page.getByRole('group', { name: 'Readiness for Plan' });
  await expect(effects).toContainText('Implementation may start automatically'); await expect(effects).toContainText('create task/after-plan');
  await expect(effects).toContainText('20 automatic turns across both phases');
  await (await readiness(page, 'Ready for planning')).check(); await page.getByRole('button', { name: 'Start Plan', exact: true }).click();
  await expect.poll(() => start).toMatchObject({ autoContinue: true, requireApproval: false, pauseOnObjection: true, implementation: { policy: 'peer', handoff: true, branch: { newBranch: 'task/after-plan' } } });
});
async function checkpoint(page: Page, request: APIRequestContext, consent: 'upfront' | 'deferred' = 'upfront') {
  const group = await post(request, 'groups', { name: 'Plan checkpoint', members: ['codex', 'claude'] }) as Group;
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json(); const participants = group.members.map((id) => state.sessions.find((s) => s.id === id)!);
  const id = randomUUID(); const baseline = { branch: 'main', head: 'a'.repeat(40) };
  const registrations = Object.fromEntries(participants.map((p) => [p.id, p.registrationId]));
  const input: PlanStart = { requestId: id, groupId: group.id, groupRevision: 1, registrations, text: 'Plan the feature.', baseline, autoContinue: true, requireApproval: true, turnLimit: 20,
    // main is an integration branch, so recorded consent is always a new task branch; deferred consent is collected at the checkpoint.
    implementation: { groupId: group.id, groupRevision: 1, registrations, agentId: 'codex', policy: 'peer', handoff: true, relay: consent === 'upfront' ? 'commit' : null, branch: consent === 'upfront' ? { ...baseline, newBranch: 'task/planned' } : null }, confirmReady: true };
  const plan = newPlanning(input, group, participants, participants, '/demo/project', '/demo/data/plans');
  plan.current = { text: '# Shared plan\nImplement the scoped feature and test recovery.\n', hash: 'b'.repeat(64), path: plan.planPath, revision: 1, briefRevision: 1, author: 'codex', commandId: id };
  for (const member of group.members) { plan.drafts[member]!.status = 'finalized'; plan.drafts[member]!.document = { text: `Initial ${member} approach`, hash: 'c'.repeat(64) }; }
  plan.endorsements = { codex: 1, claude: 1 }; plan.step = 'checkpoint'; plan.next = null;
  const run: RelayRun = { id, repository: '/demo/project', lockKey: '/demo/project/.git/index', pairId: null, participants, planning: plan, status: 'waiting', reason: 'Plan agreed. Awaiting your approval before Implementation.',
    autoContinue: true, pauseOnObjection: false, pauseRequested: false, currentCommandId: id, automaticTurns: 3, turnLimit: 20, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await page.route('**/api/v1/state', async (route) => { const response = await route.fetch(); const data = await response.json(); await route.fulfill({ json: { ...data, runs: [run], executions: [] } }); });
  await openGroup(page, group);
  await expect(page.getByRole('button', { name: /^Access · system · waiting for you/ })).toBeVisible();
  await page.getByRole('button', { name: 'Review plan', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Plan progress' })).toBeVisible();
  return run;
}
test('Attention leads to the same Plan decision and only an explicit pause reserves it without approval', async ({ page, request }) => {
  const run = await checkpoint(page, request);
  const writes: unknown[] = [];
  page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push([new URL(r.url()).pathname, r.postDataJSON()]); });
  const { id: runId, repository, currentCommandId: commandId, createdAt } = run;
  const item = { id: randomUUID(), key: 'run:' + runId, kind: 'plan', facets: ['approval'], title: 'Review the plan', detail: run.reason,
    subject: { type: 'run', runId, repository, phase: 'plan', participants: ['codex', 'claude'], commandId },
    destination: { surface: 'control-access', runId, repository }, revision: 1, sourceVersion: 1, status: 'open', openedAt: createdAt, updatedAt: createdAt,
    seenRevision: 1, resolvedAt: null, resolution: null, stale: false };
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), runs: [run], executions: [],
      attention: { open: 1, unseen: 0, items: [item], recent: [], truncated: false, revision: '1', observedAt: createdAt } } });
  });
  await page.getByRole('button', { name: 'Attention · 1 open · 0 unseen' }).click();
  await page.getByRole('button', { name: 'Open Control access' }).click();
  const issue = page.locator('#access-item-workflow');
  await expect(issue).toContainText('Review the plan in Activity');
  await expect(issue).not.toContainText('Next turn');
  await issue.getByRole('button', { name: 'Show in Activity' }).click();
  await expect(page.locator('#run-panel')).toBeFocused();
  const tabs = page.getByRole('navigation', { name: 'Sections', exact: true });
  await tabs.getByRole('button', { name: 'Settings' }).click();
  await tabs.getByRole('button', { name: 'Console', exact: true }).click();
  const decision = page.getByRole('group', { name: 'Plan decision' });
  await expect(decision.getByRole('button', { name: 'Approve & implement', exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await page.route('**/api/v1/runs', async route => {
    run.status = 'paused'; run.pauseRequested = true; run.pauseCause = 'user';
    run.reason = 'Paused by owner.';
    await route.fulfill({ json: run });
  });
  await decision.getByRole('button', { name: 'Pause controller' }).click();
  await expect(decision).toBeHidden();
  await expect(page.locator('.feedback:visible')).toContainText('Controller paused. The worktree stays reserved. Pause leaves any active worker uninterrupted.');
  await openAccess(page);
  await expect(issue).toContainText('The paused run still holds this checkout');
  expect(writes).toEqual([['/api/v1/runs', { runId, action: 'pause' }]]);
});

test('Plan can preauthorize Stage for the chosen peer independently of the focused terminal', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Peer plan', members: ['codex','claude'] });
  const starts: PlanStart[] = [];
  await page.route('**/api/v1/planning', async route => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered' } }); });
  await openGroup(page, group);
  await activeControl(page).getByRole('button', { name: 'Plan & Implement' }).click();
  const setup = page.getByRole('region', { name: 'Plan setup' });
  await expect(setup).toContainText('Both draft at the same time, then take turns refining one plan.');
  await expect(setup).toContainText('selected prompts are empty');
  await page.getByLabel('Task brief').fill('Plan the small change.');
  await page.getByRole('button', { name: 'Swap agents' }).click();
  await expect(page.getByRole('combobox', { name: 'First implementer' })).toHaveValue('claude');
  await page.getByRole('combobox', { name: 'First implementer' }).selectOption('claude');
  await page.getByLabel('Require my approval before implementation').uncheck();
  const ready = await readiness(page, 'Ready for planning');
  await page.getByRole('radiogroup', { name: 'After planning' }).locator('input[value="stage"]').check();
  await expect(ready).toHaveCount(0); await expect(page.getByLabel('Attach image to brief')).toHaveCount(0);
  await page.getByRole('button', { name: 'Start Plan', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ firstPlannerId: 'claude', requireApproval: false, autoContinue: true, implementation: { relay: 'stage', agentId: 'claude', branch: { branch: 'main', head: 'a'.repeat(40) } } });
});

test('a deferred Stage choice at the checkpoint confirms the existing checkout without new branch setup', async ({ page, request }) => {
  await checkpoint(page, request, 'deferred');
  const decisions: PlanDecision[] = [];
  await page.route('**/api/v1/planning/decision', async route => { decisions.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }); });
  const ready = page.getByLabel('Ready for plan decision'), approve = page.getByRole('button', { name: 'Approve & implement' });
  await ready.check(); await expect(approve).toBeDisabled();
  await page.getByLabel('Implementation handoff').selectOption('stage');
  await expect(ready).not.toBeChecked(); await expect(page.getByLabel('Implementation branch consent')).toHaveCount(0);
  await ready.check(); await approve.click();
  await expect.poll(() => decisions.length).toBe(1);
  expect(decisions[0]).toMatchObject({ action: 'approve', relay: 'stage', branch: { branch: 'main', head: 'a'.repeat(40) } });
  expect(decisions[0]!.branch).not.toHaveProperty('newBranch');
});

test('deferred Commit consent on an integration branch offers only a new task branch', async ({ page, request }) => {
  await checkpoint(page, request, 'deferred'); const decisions: PlanDecision[] = [];
  await page.route('**/api/v1/planning/decision', async (route) => { decisions.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }); });
  await page.getByLabel('Implementation handoff').selectOption('commit');
  const consent = page.getByLabel('Implementation branch consent', { exact: true });
  await expect(consent.locator('option[value="stay"]')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Plan progress' })).toContainText('main is an integration branch');
  await page.getByLabel('Ready for plan decision').check();
  await expect(page.getByRole('button', { name: 'Approve & implement', exact: true })).toBeDisabled();
  // Choosing the branch changes the consent key, so readiness must be confirmed again against the displayed choice.
  await consent.selectOption('new'); await page.getByLabel('New implementation branch').fill('task/after-checkpoint');
  await expect(page.getByLabel('Ready for plan decision')).not.toBeChecked(); await page.getByLabel('Ready for plan decision').check();
  await page.getByRole('button', { name: 'Approve & implement', exact: true }).click();
  await expect.poll(() => decisions.length).toBe(1); expect(decisions[0]).toMatchObject({ action: 'approve', branch: { branch: 'main', head: 'a'.repeat(40), newBranch: 'task/after-checkpoint' } });
});
test('Review plan opens Activity and collapsing it or opening Control access clears the plan confirmation', async ({ page, request }) => {
  await checkpoint(page, request);
  const status = page.getByRole('group', { name: 'Controller run' }), progress = page.getByRole('region', { name: 'Plan progress' });
  await expect(status.getByRole('heading', { level: 2 })).toHaveText('Plan agreed · v1 — waiting for your decision');
  // The approval covers the scope agents will receive: the shared brief with its revision.
  await expect(progress).toContainText('Task brief · v1'); await expect(page.getByLabel('Task brief', { exact: true })).toHaveText('Plan the feature.');
  const posts: string[] = []; page.on('request', (r) => { if (r.method() !== 'GET' && !observationTransport(r.url())) posts.push(r.url()); });
  const ready = page.getByLabel('Ready for plan decision'); await ready.check();
  await page.getByRole('button', { name: 'Collapse Activity' }).click();
  await expect(progress).toBeHidden(); await expect(status).toBeVisible();
  await status.getByRole('button', { name: 'Review plan', exact: true }).click();
  await expect(page.locator('#run-panel')).toBeFocused();
  await expect(progress).toBeVisible();
  await expect(ready).not.toBeChecked(); await ready.check();
  await openAccess(page); await expect(progress).toBeVisible();
  await expect(ready).not.toBeChecked(); expect(posts).toEqual([]);
});
test('a refused approval is shown beside the decision', async ({ page, request }) => {
  await checkpoint(page, request);
  await page.route('**/api/v1/planning/decision', (route) => route.fulfill({ status: 409, json: { error: { code: 'PLAN_CHANGED', message: 'This run already entered Implementation with a different or unverifiable decision. Inspect the run.' } } }));
  await page.getByLabel('Ready for plan decision').check(); await page.getByRole('button', { name: 'Approve & implement', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Plan decision' }).getByRole('alert')).toContainText('different or unverifiable decision');
});
test('after approval the retained Plan shows the winning decision: frozen brief, authorized branch and authority', async ({ page, request }) => {
  const run = await checkpoint(page, request, 'deferred'); const plan = run.planning!; const now = new Date().toISOString();
  const consent = { branch: 'main', head: 'a'.repeat(40), newBranch: 'task/after-checkpoint' };
  plan.brief = 'Plan the feature.\n\nYou changes (brief revision 2):\nInclude failure recovery.'; plan.briefRevision = 2;
  plan.frozen = { transitionId: crypto.randomUUID(), checkpointCommandId: run.currentCommandId, authorizedAt: now, authority: 'human', overrideReason: null, epoch: 1, briefRevision: 2, policyRevision: 1,
    rosterRevision: 1, baseline: 'a'.repeat(40), brief: plan.brief, planningGroup: plan.group, planners: plan.participants,
    automaticPolicy: { autoContinue: true, requireApproval: true, turnLimit: 20, pauseOnObjection: false, automaticTurnsBeforeTransition: 3 },
    plan: plan.current!, endorsements: { codex: 1, claude: 1 }, objections: {}, implementation: { ...plan.request.implementation, branch: consent } };
  plan.step = 'implemented'; run.status = 'running';
  run.implementation = { policy: 'peer', phase: 'implementation', handoff: 'commit', group: plan.group, cwd: '/demo/project', worktree: plan.worktree, branch: 'task/after-checkpoint', consent,
    setup: 'pending', logPath: null, taskBaseSha: 'a'.repeat(40), acceptedSha: 'a'.repeat(40), candidateSha: null, candidateAuthor: null, expectedParentSha: 'a'.repeat(40),
    turn: 1, findings: null, latestPublication: null, next: null } as unknown as RelayRun['implementation'];
  const progress = page.getByRole('region', { name: 'Plan progress' });
  await expect(progress).toContainText('Frozen v1 · authorized by human approval');
  await expect(progress).toContainText('Branch: new branch task/after-checkpoint from main @ aaaaaaa · authorized; setup pending.');
  await expect(progress).not.toContainText('branch consent still required');
  await expect(progress).toContainText('Task brief · v2 (frozen)'); await expect(page.getByLabel('Task brief', { exact: true })).toContainText('Include failure recovery.');
  await expect(page.getByRole('group', { name: 'Controller run' })).toContainText('IMPLEMENTATION');
});
test('checkpoint shows the captured version; a changed version revokes UI confirmation before approval', async ({ page, request }, info) => {
  const run = await checkpoint(page, request); const decisions: PlanDecision[] = [];
  await page.route('**/api/v1/planning/decision', async (route) => { decisions.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }); });
  await expect(page.getByLabel('Captured shared plan')).toContainText('test recovery');
  await page.getByLabel('Ready for plan decision').check();
  run.planning!.current!.revision = 2; run.planning!.current!.hash = 'd'.repeat(64); run.planning!.endorsements = { codex: 2, claude: 2 };
  await expect(page.getByLabel('Ready for plan decision')).not.toBeChecked({ timeout: 8000 });
  await expect(page.getByRole('button', { name: 'Approve & implement', exact: true })).toBeDisabled();
  await page.getByLabel('Ready for plan decision').check();
  await captureViews(page, 'decision');
  await page.screenshot({ path: info.outputPath('plan-checkpoint.png'), fullPage: true });
  await page.getByRole('button', { name: 'Approve & implement', exact: true }).click();
  await expect.poll(() => decisions.length).toBe(1); expect(decisions[0]).toMatchObject({ action: 'approve', expectedRevision: 2, expectedHash: 'd'.repeat(64), expectedBriefRevision: 1, confirmReady: true });
});
test('checkpoint changes name a planner; disagreement requires an explicit override reason', async ({ page, request }) => {
  const run = await checkpoint(page, request); run.planning!.objections = { claude: 'Scope remains unclear.' }; delete run.planning!.endorsements.claude;
  const decisions: PlanDecision[] = []; await page.route('**/api/v1/planning/decision', async (route) => { decisions.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }); });
  await expect(page.getByLabel('Plan override reason')).toBeVisible(); await page.getByLabel('Ready for plan decision').check();
  await expect(page.getByRole('button', { name: 'Override & implement', exact: true })).toBeDisabled();
  await page.getByText('Request changes to the plan', { exact: true }).click(); await page.getByLabel('Planner for changes').selectOption('claude');
  await page.getByLabel('Requested plan changes').fill('Clarify the supported scope.'); await page.getByLabel('Ready for plan decision').check();
  await page.getByRole('button', { name: 'Request changes', exact: true }).click();
  await expect.poll(() => decisions.length).toBe(1); expect(decisions[0]).toMatchObject({ action: 'changes', agentId: 'claude', text: 'Clarify the supported scope.' });
});

test('an owned run shows its phase in place of the selector, which then starts from it, keeps a later choice, and Lock starts over', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Phase follow', members: ['codex', 'claude'] }) as Group;
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json(); const participants = group.members.map((id) => state.sessions.find((s) => s.id === id)!);
  const id = randomUUID(); const baseline = { branch: 'main', head: 'a'.repeat(40) }; const now = new Date().toISOString();
  const registrations = Object.fromEntries(participants.map((p) => [p.id, p.registrationId]));
  const input: PlanStart = { requestId: id, groupId: group.id, groupRevision: 1, registrations, text: 'Plan the feature.', baseline, autoContinue: true, requireApproval: false, turnLimit: 20,
    implementation: { groupId: group.id, groupRevision: 1, registrations, agentId: 'codex', policy: 'peer', handoff: true, branch: { ...baseline, newBranch: 'task/planned' } }, confirmReady: true };
  const plan = newPlanning(input, group, participants, participants, '/demo/project', '/demo/data/plans');
  const planning: RelayRun = { id, repository: '/demo/project', lockKey: '/demo/project/.git/index', pairId: null, participants, planning: plan, status: 'running', reason: 'Planners are drafting.',
    autoContinue: true, pauseOnObjection: false, pauseRequested: false, currentCommandId: id, automaticTurns: 1, turnLimit: 20, createdAt: now, updatedAt: now };
  const version = { text: '# Shared plan\n', hash: 'b'.repeat(64), path: plan.planPath, revision: 1, briefRevision: 1, author: 'codex', commandId: id };
  // The same run gains Implementation in place when its frozen, preauthorized transition begins; its planning record stays.
  const implementing: RelayRun = { ...planning, reason: 'Plan frozen and authorized; Implementation branch setup pending.',
    planning: { ...plan, current: version, step: 'implemented', next: null, frozen: { transitionId: randomUUID(), authorizedAt: now, authority: 'automatic', overrideReason: null, epoch: 1, briefRevision: 1, policyRevision: 1,
      rosterRevision: 1, baseline: baseline.head, brief: input.text!, planningGroup: group, planners: participants, automaticPolicy: { autoContinue: true, requireApproval: false, turnLimit: 20, pauseOnObjection: false, automaticTurnsBeforeTransition: 1 },
      plan: version, endorsements: { codex: 1, claude: 1 }, objections: {}, implementation: plan.request.implementation } },
    implementation: { policy: 'peer', phase: 'implementation', handoff: 'commit', group, cwd: '/demo/project', worktree: { root: '/demo/project', gitDir: '/demo/project/.git', indexPath: '/demo/project/.git/index' },
      branch: 'task/planned', setup: 'pending', logPath: null, taskBaseSha: baseline.head, acceptedSha: baseline.head, candidateSha: null, candidateAuthor: null, expectedParentSha: baseline.head,
      turn: 1, findings: null, latestPublication: null, next: null } as unknown as ImplementationRun };
  let current = planning;
  await page.route('**/api/v1/state', async (route) => { const response = await route.fetch(); const data = await response.json(); await route.fulfill({ json: { ...data, runs: [current], executions: [] } }); });
  await openGroup(page, group);
  const phase = page.getByRole('group', { name: 'Phase' }), status = page.getByRole('group', { name: 'Controller run' });
  const planButton = phase.getByRole('button', { name: 'Plan & Implement', exact: true }), implementationButton = phase.getByRole('button', { name: 'Implement', exact: true });
  // While the run owns the checkout its status replaces the next-run phase switch, and the layout follows the run's actual phase.
  const surface = activeControl(page);
  await expect(status).toContainText('PLAN'); await expect(phase).toHaveCount(0); await expect(surface).toHaveCount(1);
  // Following the phase is view state only: it sends nothing.
  const posts: string[] = []; page.on('request', (r) => { if (r.method() !== 'GET' && !observationTransport(r.url())) posts.push(r.url()); });
  await chooseLayout(page, 'Focus');
  await expect(page.getByRole('tablist', { name: 'Agent terminals' }).getByRole('tab')).toHaveText(['Codex', 'Claude']);
  await chooseLayout(page, 'Parallel');
  current = implementing;
  await expect(status).toContainText('IMPLEMENTATION'); await expect(surface).toBeVisible();
  // Once nothing owns the checkout, the next run starts from the phase the run reached, and a later deliberate choice is not overridden.
  current = { ...implementing, status: 'completed' };
  await expect(implementationButton).toHaveAttribute('aria-pressed', 'true');
  await planButton.click(); await page.waitForTimeout(4500);
  await expect(planButton).toHaveAttribute('aria-pressed', 'true'); expect(posts).toEqual([]);
  // Lock forgets the remembered phase: reopening starts on Implementation again.
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  await expect(implementationButton).toHaveAttribute('aria-pressed', 'true');
});
