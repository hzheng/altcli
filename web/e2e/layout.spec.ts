import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Group, ImplementationStart, StandaloneStart } from '../src/contracts/implementation';
import type { WorkflowState, WorkspaceDiscovery } from '../src/contracts/workflow';
import { THEMES } from '../src/client/themes';
import { captureViews, afterSend, chooseAfter, openThemePicker, revealTerminalTools, selectAgent, activeControl, worktreeDetails, chooseLayout, recheckConsole, observationTransport, backToControl, expandWorktree, editSettings, expand, openAccess, openCard, pane, readiness, showSurface, resetPreferences, DEFAULT_PREFERENCES } from './ui';
const headers = { Authorization: `Bearer ${'a'.repeat(64)}` };
async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(`/api/v1/${path}`, { headers, data }); expect(response.ok()).toBe(true); return response.json();
}
test.beforeEach(async ({ request, page }) => {
  await resetPreferences(request);
  await page.route('**/api/v1/implementation/preview', async (route) => {
    const input = route.request().postDataJSON();
    await route.fulfill({ json: { base: input.base ?? 'b'.repeat(40), baseSubject: 'Baseline change', head: input.head, since: input.base ? 'explicit' : 'task', commits: [{ sha: input.head, subject: 'Latest changes' }], candidates: [{ sha: input.base ?? 'b'.repeat(40), subject: 'Baseline change' }] } });
  });
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  for (const run of state.runs.filter((r) => ['running','waiting','paused'].includes(r.status))) await post(request, 'runs', { runId: run.id, action: 'takeover', confirmReady: true });
  for (const repository of [...new Set(state.sessions.map((session) => session.repository))]) await post(request, 'workspaces/reset', { repository, confirmReady: true });
  await post(request, 'sessions', { paneId: '%0', label: 'Codex' }); await post(request, 'sessions', { paneId: '%1', label: 'Claude' });
});
// Finish intercepted polling requests before Playwright closes the page.
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });
async function unlock(page: Page) {
  await page.goto('/'); await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
}
async function openGroup(page: Page, group: Group) {
  await unlock(page);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: `Project ${group.repository.split('/').pop()}`, exact: true }).click();
  await expandWorktree(page, group.repository.split('/').pop()!); await page.getByRole('button', { name: `Open ${group.cwd!.split('/').pop()}`, exact: true }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).click();
}
/** A task branch with `changes` uncommitted paths, so committed follow-ups need no further branch choice. */
async function taskBranch(page: Page, changes = 0) {
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, stageRelay: { eligible: true, reason: null }, taskBase: 'b'.repeat(40), clean: !changes,
      changes: Array.from({ length: changes }, (_, i) => ({ status: ' M', path: `src/file${i}.ts`, originalPath: null })), changeCount: changes });
    await route.fulfill({ json: data });
  });
}
/** Records every request that could start or change work; previews and reads are not mutations. */
function mutations(page: Page) {
  const sent: string[] = [];
  page.on('request', (outgoing) => {
    const path = new URL(outgoing.url()).pathname;
    if (outgoing.method() !== 'GET' && !observationTransport(outgoing.url()) && !path.endsWith('/implementation/preview')) sent.push(`${outgoing.method()} ${path}`);
  });
  return sent;
}
test('a valid instruction enables Send directly without claiming keyboard or sending on edit', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Send readiness hint', members: ['codex','claude'] });
  await openGroup(page, group);
  const sent = mutations(page), actions = await openCard(page, 'Codex');
  await chooseAfter(actions, 'nothing');
  const draft = actions.getByLabel('Instruction for Codex'), send = actions.getByRole('button', { name: 'Send Codex', exact: true });
  const hint = actions.getByRole('status');
  await expect(send).toBeDisabled(); await expect(hint).toHaveCount(0);
  await draft.fill('Explain the change.'); await expect(send).toBeEnabled();
  await expect(send).toHaveAccessibleDescription(/carries out this instruction only/);
  await expect(page.locator('.topbar').getByRole('img', { name: 'Input: 0 active', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('send-ready.png'), fullPage: true });
  await draft.fill('   '); await expect(send).toBeDisabled(); await expect(hint).toHaveCount(0);
  await draft.fill('Explain the change.');
  await expect(send).toBeEnabled(); await expect(hint).toHaveCount(0); await expect(await readiness(page)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Control access', exact: true })).toBeHidden();
  await expect(draft).toHaveValue('Explain the change.');
  await expect(page.locator('.topbar').getByRole('img', { name: 'Input: 0 active', exact: true })).toBeVisible();
  expect(sent).toEqual([]);
});
test('Access sits in the Control bar while the heading keeps host status', async ({ page }, info) => {
  await unlock(page);
  const heading = page.locator('.topbar'), context = page.locator('.context-bar');
  const bar = activeControl(page).locator('.control-heading');
  const entry = bar.getByRole('button', { name: 'Access · you' }), keyboard = heading.getByRole('img', { name: /^Input: / });
  await expect(entry).toBeVisible(); await expect(keyboard).toBeVisible();
  await expect(heading.locator('[aria-controls="control-access"]')).toHaveCount(0);
  await expect(context.locator('[aria-controls="control-access"]')).toHaveCount(0);
  await expect(bar.locator('.panel-alert')).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Run settings' })).toBeVisible();
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(entry).toBeVisible(); await expect(context.getByRole('combobox', { name: 'Switch worktree' })).toBeVisible();
    expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await context.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await bar.screenshot({ path: info.outputPath(`control-access-${width}.png`) });
  }
  await bar.getByRole('button', { name: 'Collapse Control' }).click();
  const access = await openAccess(page);
  await expect(activeControl(page).locator('.control-heading + #control-access')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Expand Control' })).toBeVisible();
  await expect(page.locator('#altcli-control')).toBeHidden();
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(entry).toBeFocused();
});
for (const layout of ['Focus', 'Parallel'] as const) test(`${layout} keeps one request and an explicit first agent across terminal and phase changes`, async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Shared request', members: ['codex', 'claude'] });
  await openGroup(page, group); await chooseLayout(page, layout);
  const sent = mutations(page), control = activeControl(page);
  await expect(control).toHaveCount(1); await expect(page.locator('article.pane .pane-actions')).toHaveCount(0);
  await expect(control.locator('.ask-agents label:has(input:checked)')).toHaveText(['Codex', 'Claude']);
  const actor = control.getByLabel('First agent'), phases = control.getByRole('group', { name: 'Phase' });
  await expect(phases.getByRole('button')).toHaveText(['Discuss', 'Plan & Implement', 'Implement']);
  await actor.selectOption('claude');
  const draft = control.getByLabel('Instruction for Claude'), ready = await readiness(page);
  await draft.fill('Compare the options.');
  await selectAgent(page, 'Codex'); await selectAgent(page, 'Claude'); await selectAgent(page, 'Codex');
  await expect(actor).toHaveValue('claude'); await expect(draft).toHaveValue('Compare the options.');
  await expect(page.getByLabel('Codex native output')).toBeVisible();
  if (layout === 'Parallel') await expect(page.getByLabel('Claude native output')).toBeVisible();
  else await expect(page.getByLabel('Claude native output')).toBeHidden();
  await draft.fill('Compare two options.'); await expect(ready).toHaveCount(0);
  await actor.selectOption('codex'); await expect(ready).toHaveCount(0);
  await expect(control.getByLabel('Instruction for Codex')).toHaveValue('Compare two options.');
  await phases.getByRole('button', { name: 'Discuss' }).press('Enter');
  await expect(control.getByLabel('Question', { exact: true })).toHaveValue('Compare two options.');
  await expect(control.getByRole('checkbox', { name: 'Ready to discuss' })).toHaveCount(0);
  await phases.getByRole('button', { name: 'Plan & Implement' }).press('Enter');
  await expect(control.getByLabel('Task brief')).toHaveValue('Compare two options.');
  await expect(control.getByRole('checkbox', { name: 'Ready for planning' })).toHaveCount(0);
  await phases.getByRole('button', { name: 'Implement', exact: true }).press('Enter');
  await expect(ready).toHaveCount(0); await expect(page.getByLabel('Codex native output')).toBeVisible();
  expect(sent).toEqual([]);
});

test('Swap agents remembers panel order, preserves the draft and keeps explicit and fixed roles available', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Panel order', members: ['codex', 'claude'] });
  await openGroup(page, group); await chooseLayout(page, 'Parallel');
  const sent = mutations(page), control = activeControl(page);
  const swap = page.getByRole('button', { name: 'Swap agents' });
  await expect(swap.locator('svg.swap[aria-hidden=true]')).toBeVisible();
  await expect(swap).toHaveAccessibleDescription(/Swap the two agent panes/);
  const names = page.locator('article.pane .pane-name');
  await expect(names).toHaveText(['Codex', 'Claude']);
  await control.getByLabel('Instruction for Codex').fill('Keep the draft.');
  const ready = await readiness(page); await swap.click();
  await expect(names).toHaveText(['Claude', 'Codex']);
  await expect(control.getByLabel('First agent')).toHaveValue('claude');
  await expect(control.getByLabel('Instruction for Claude')).toHaveValue('Keep the draft.');
  await expect(ready).toHaveCount(0);
  await control.getByLabel('First agent').selectOption('codex');
  await expect(control.getByLabel('Instruction for Codex')).toHaveValue('Keep the draft.');
  await control.getByRole('button', { name: 'Plan & Implement' }).click();
  await expect(control.getByLabel('First implementer')).toHaveValue('claude');
  await expect(control.getByRole('radiogroup', { name: 'After planning' }).getByLabel('Decide at checkpoint')).toBeChecked();
  await unlock(page);
  await expect(names).toHaveText(['Claude', 'Codex']);
  await expect(control.getByLabel('First agent')).toHaveValue('claude');
  await editSettings(page); await page.getByLabel('Collaboration', { exact: true }).selectOption('worker_reviewer');
  await swap.click(); await expect(names).toHaveText(['Codex', 'Claude']);
  await expect(control).toContainText('Claude works · Codex reviews');
  expect(sent).toEqual([]);
});

test('larger groups can drag panels and use the keyboard without enabling larger runs', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop', 'Mouse drag between visible panels');
  const group = await post(request, 'groups', { name: 'Three panels', members: ['codex', 'claude'] });
  await page.route('**/api/v1/state', async route => {
    const data = await (await route.fetch()).json();
    data.sessions.push({ ...data.sessions[0], id: 'third', registrationId: undefined, label: 'Third' });
    data.groups.find((g: Group) => g.id === group.id).members.push('third');
    await route.fulfill({ json: data });
  });
  await openGroup(page, group); await chooseLayout(page, 'Parallel');
  const sent = mutations(page);
  const grip = page.getByRole('button', { name: 'Reorder Third' });
  await grip.dragTo(page.getByRole('button', { name: 'Reorder Codex' }));
  await expect(page.locator('article.pane .pane-name')).toHaveText(['Third', 'Codex', 'Claude']);
  await grip.press('ArrowRight');
  await expect(page.locator('article.pane .pane-name')).toHaveText(['Codex', 'Third', 'Claude']);
  await chooseLayout(page, 'Focus');
  const tabs = page.getByRole('tablist', { name: 'Agent terminals' });
  await expect(tabs.getByRole('tab')).toHaveText(['Codex', 'Third', 'Claude']);
  await tabs.getByRole('tab', { name: 'Third' }).click();
  await expect(pane(page, 'Third')).toBeVisible();
  await expect(activeControl(page).getByLabel('First agent')).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('Discuss sends live detail to the checked native turns without queuing a new run', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Live answers', members: ['codex', 'claude'] });
  await openGroup(page, group);
  const control = activeControl(page);
  await control.getByRole('button', { name: 'Discuss', exact: true }).click();
  await control.getByLabel('Question', { exact: true }).fill('Which design is simpler?');
  await control.getByRole('button', { name: 'Ask', exact: true }).click();
  await backToControl(page);
  const update = control.getByRole('region', { name: 'Update working agents' });
  const draft = update.getByLabel('Add detail to this task');
  await draft.fill('Include memory costs.');
  await expect(update.getByRole('button', { name: 'Send update' })).toBeDisabled();
  const read = async (): Promise<WorkflowState> => (await request.get('/api/v1/state', { headers })).json();
  const before = await read();
  const run = before.runs.find(r => r.status === 'running' && r.discussion)!;
  expect(before.interactions?.filter(r => r.input.runId === run.id)).toEqual([]);
  for (const t of before.executions.filter(t => t.runId === run.id)) {
    const p = run.participants.find(a => a.id === t.agentId)!;
    await post(request, 'events', { commandId: t.commandId, event: 'turn_started', source: p.agentType, paneId: p.identity.paneId,
      socketPath: p.identity.socketPath, identity: p.identity, sessionId: `session-${p.id}`, sourceTurnId: `turn-${p.id}`, prompt: t.wireText });
  }
  const codex = update.getByRole('checkbox', { name: 'Codex', exact: true });
  await expect(codex).toBeChecked(); await expect(update.getByRole('checkbox', { name: 'Claude', exact: true })).toBeChecked();
  await expect(draft).toHaveValue('Include memory costs.');
  await update.getByRole('button', { name: 'Send update to Codex and Claude' }).click();
  await backToControl(page); await expect(draft).toHaveValue('');
  await codex.uncheck(); await draft.fill('2\tAlso cover latency.');
  await expect(update.getByRole('checkbox', { name: /I inspected/ })).toHaveCount(0);
  await update.getByRole('button', { name: 'Send update to Claude' }).click();
  await expect(draft).toHaveValue('');
  const after = await read();
  expect(after.runs.map(r => r.id)).toEqual(before.runs.map(r => r.id));
  expect(after.interactions?.filter(r => r.input.runId === run.id).map(r => [r.input.agentId, r.input.expectedRevision, r.input.text])).toEqual([
    ['codex', 0, 'Include memory costs.'], ['claude', 1, 'Include memory costs.'], ['claude', 2, '2 Also cover latency.']]);
  // A refusal on the second turn leaves the draft only for the recipient who missed it.
  await backToControl(page); await codex.check(); await draft.fill('Check the boundary case.');
  const attempts: string[] = [];
  await page.route('**/api/v1/interactions', async route => {
    const { agentId } = route.request().postDataJSON(); attempts.push(agentId);
    if (agentId === 'claude') await route.fulfill({ status: 409, json: { error: { message: 'Turn changed.' } } });
    else await route.continue();
  });
  await update.getByRole('button', { name: 'Send update to Codex and Claude' }).click();
  await expect(update.getByRole('status')).toContainText('Delivered to Codex. Claude: Turn changed.');
  await expect(draft).toHaveValue('Check the boundary case.'); await expect(codex).not.toBeChecked();
  await expect(update.getByRole('button', { name: 'Send update to Claude' })).toBeEnabled();
  expect(attempts).toEqual(['codex', 'claude']);
  // A collected answer stays final even while a stale delivery reading is still on screen.
  await page.route('**/api/v1/state', async route => {
    const data = await (await route.fetch()).json();
    const discussion = data.runs.find((r: { id: string }) => r.id === run.id).discussion;
    discussion.answers = [{ agentId: 'codex', commandId: run.id, text: 'Already submitted.' }];
    await route.fulfill({ json: data });
  });
  await expect(update.getByRole('checkbox', { name: /Codex · Answer submitted/ })).toBeDisabled();
  await expect(update.getByRole('button', { name: 'Send update to Claude' })).toBeEnabled();
  await expect(draft).toHaveValue('Check the boundary case.');
});
test('Discuss reuses only the selected attributed answer on an explicit new start', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'New topic', members: ['codex', 'claude'] });
  const id = crypto.randomUUID();
  const data: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  const participants = data.sessions.filter(s => group.members.includes(s.id));
  const completed = { id, repository: group.repository, status: 'completed', participants, updatedAt: new Date().toISOString(),
    discussion: { request: { text: 'What should change?' }, answers: [{ agentId: 'codex', text: 'Keep the parser.' }, { agentId: 'claude', text: 'Replace it.' }] } };
  await page.route('**/api/v1/state', route => route.fulfill({ json: { ...data, runs: [completed, ...data.runs] } }));
  const starts: unknown[] = [];
  await page.route('**/api/v1/discussions', async route => {
    starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered' } });
  });
  await openGroup(page, group);
  const sent = mutations(page), control = activeControl(page);
  await control.getByRole('button', { name: 'Discuss', exact: true }).click();
  await control.getByLabel('Include Codex’s answer').check();
  await captureViews(page, 'answers');
  const toggle = control.getByRole('button', { name: 'Independent answers' });
  await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(control.getByLabel('Include Codex’s answer')).toBeHidden();
  await toggle.click(); await expect(control.getByLabel('Include Codex’s answer')).toBeChecked();
  await control.getByRole('button', { name: 'Add selected answers to request' }).click();
  const draft = control.getByLabel('Question', { exact: true });
  await expect(draft).toHaveValue('Reference from Codex:\nKeep the parser.');
  await draft.fill('Reference from Codex:\nKeep the parser. Why?');
  const ready = control.getByRole('checkbox', { name: 'Ready to discuss' });
  const ask = control.getByRole('button', { name: 'Ask', exact: true });
  const recipients = control.getByRole('group', { name: 'Agents to ask' });
  await expect(recipients.getByLabel('Codex')).toBeChecked(); await expect(recipients.getByLabel('Claude')).toBeChecked();
  await recipients.getByLabel('Codex').uncheck(); await expect(ready).toHaveCount(0);
  await recipients.getByLabel('Claude').uncheck(); await expect(ask).toBeDisabled(); await expect(ready).toHaveCount(0);
  await recipients.getByLabel('Claude').check(); expect(sent).toEqual([]);
  await ask.click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ text: 'Reference from Codex:\nKeep the parser. Why?', groupId: group.id });
  expect(Object.keys((starts[0] as { registrations: object }).registrations)).toEqual(['claude']);
  expect(JSON.stringify(starts[0])).not.toContain('Replace it.');
  await expect(draft).toHaveValue('');
});
test('Control access stays in the worktree console; viewing it sends nothing, and the action remains available', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Access', members: ['codex','claude'] });
  await taskBranch(page);
  await openGroup(page, group);
  const sent = mutations(page);
  const entry = activeControl(page).getByRole('button', { name: /^Access · / });
  await expect(entry).toHaveAccessibleName('Access · you'); await expect(entry).toHaveAttribute('aria-expanded', 'false');
  const access = await openAccess(page); await expect(access).toBeFocused();
  // Control access explains holds; it hosts no readiness check. Back to action returns to Control.
  await expect(access.getByRole('checkbox')).toHaveCount(0);
  await expect(access.getByRole('button', { name: 'Back to action' })).toBeVisible();
  await access.getByRole('button', { name: 'Back to action', exact: true }).click();
  const codex = page.getByRole('region', { name: 'Actions for Codex', exact: true });
  await chooseAfter(codex, 'nothing');
  await codex.getByLabel('Instruction for Codex').fill('Explain the change.');
  const ready = codex.getByLabel('Ready for implementation', { exact: true });
  await expect(codex.getByRole('checkbox')).toHaveCount(1);
  await expect(codex.getByRole('checkbox', { name: 'Relay', exact: true })).not.toBeChecked();
  await expect(ready).toHaveCount(0); await expect(codex.getByRole('status')).toHaveCount(0);
  await expect(codex.locator('.pane-line')).toContainText('Codex carries out this instruction only');
  await entry.click(); await expect(access).toBeHidden(); await expect(entry).toBeFocused();
  await entry.click(); await expect(ready).toHaveCount(0);
  await access.getByRole('button', { name: 'Back to action', exact: true }).click();
  await expect(activeControl(page)).toBeFocused(); await expect(ready).toHaveCount(0);
  await expect(codex.getByRole('button', { name: 'Send Codex', exact: true })).toBeEnabled();
  // Worktree recovery leaves the page on global tabs; switching tabs keeps the draft.
  const sections = page.getByRole('navigation', { name: 'Sections' });
  for (const name of ['Projects', 'Settings', 'Agents']) {
    await sections.getByRole('button', { name, exact: true }).click();
    await expect(access).toBeHidden(); await expect(entry).toBeHidden(); await expect(ready).toBeHidden();
  }
  await sections.getByRole('button', { name: 'Console', exact: true }).click();
  await expect(access).toBeVisible(); await expect(codex).toBeVisible(); await expect(ready).toHaveCount(0);
  expect(sent).toEqual([]);
});
test('Implement selects one agent for one request and hides all peer controls', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Recipients', members: ['codex','claude'] });
  await taskBranch(page);
  const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/implementation', async route => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered' } }); });
  await openGroup(page, group);
  const control = activeControl(page), agents = control.getByRole('group', { name: 'Agents to implement' });
  const relay = control.getByRole('checkbox', { name: 'Relay', exact: true });
  await expect(relay).toBeChecked();
  await afterSend(control, 'nothing').check();
  await expect(relay).toBeEnabled(); await expect(relay).toBeChecked();
  await expect(control.getByRole('button', { name: 'Send Codex & stage-relay to Claude' })).toBeVisible();
  await agents.getByLabel('Codex').uncheck(); await agents.getByLabel('Claude').uncheck();
  await expect(control.getByRole('button', { name: /^Send / })).toHaveCount(0);
  await agents.getByLabel('Claude').check();
  await expect(relay).toHaveCount(0); await expect(control.getByRole('radiogroup', { name: 'Relay mode' })).toHaveCount(0);
  await expect(control.getByText('Committed review', { exact: true })).toHaveCount(0);
  await control.getByLabel('Instruction for Claude').fill('Use the selected worker.');
  await afterSend(control, 'commit').check();
  await control.getByRole('button', { name: 'Send & commit Claude', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ agentId: 'claude', policy: 'solo', handoff: false, autoContinue: false, groupId: group.id });
  expect(Object.keys(starts[0]!.registrations)).toEqual(['claude']);
  await backToControl(page); await expect(agents.getByLabel('Codex')).toBeChecked();
  await expect(agents.getByLabel('Claude')).toBeChecked();
});
test('Squash names the tip, requires fresh consent and sends its parent with the optional relay', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Squash', members: ['codex','claude'] });
  const parent = 'c'.repeat(40); let head = 'a'.repeat(40); let checked = false;
  let otherPort = true;
  await page.route('**/api/v1/state', async route => {
    const data: WorkflowState = await (await route.fetch()).json();
    if (otherPort) data.instances.find(i => i.agentId === 'claude')!.hookPortMismatch = 'Claude reports to port 8787. This server listens on 8788.';
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/workspaces', async route => {
    const data = await (await route.fetch()).json();
    for (const workspace of data.workspaces) Object.assign(workspace.git, { branch: 'task/current', integration: false, taskBase: 'b'.repeat(40), head, squashLast: checked ? { parent, subject: 'Fix the parser' } : undefined });
    await route.fulfill({ json: data });
  });
  const starts: ImplementationStart[] = [];
  await page.route('**/api/v1/implementation', async route => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered' } }); });
  await openGroup(page, group); const card = await openCard(page, 'Codex');
  const draft = card.getByLabel('Instruction for Codex'); await draft.fill('Fix one more case.');
  await expect(afterSend(card, 'squash')).toBeDisabled();
  await expect(afterSend(card).locator('label').filter({ hasText: 'Squash' })).toHaveAttribute('title', /server did not report squash eligibility/);
  checked = true; await recheckConsole(page);
  await expect(card).toContainText('Squash requires direct completion reports. Claude reports to port 8787.');
  await expect(afterSend(card, 'squash')).toBeDisabled();
  const relay = card.getByRole('checkbox', { name: 'Relay', exact: true });
  await relay.uncheck(); await expect(afterSend(card, 'squash')).toBeEnabled();
  await relay.check(); await expect(afterSend(card, 'squash')).toBeDisabled();
  otherPort = false; await recheckConsole(page);
  await afterSend(card, 'squash').check();
  const send = card.getByRole('button', { name: 'Send & squash Codex → relay Claude', exact: true });
  await expect(send).toBeDisabled(); await expect(card).toContainText('Fix the parser');
  await draft.press('ControlOrMeta+Enter'); expect(starts).toEqual([]);
  const consent = await readiness(page); await consent.check(); await expect(send).toBeEnabled();
  head = 'd'.repeat(40); await recheckConsole(page);
  await expect(send).toBeDisabled(); await expect(afterSend(card).getByRole('radio', { checked: true })).toHaveCount(0);
  await afterSend(card, 'squash').check();
  await expect(consent).not.toBeChecked(); await consent.check();
  await relay.uncheck(); await relay.check(); await expect(consent).not.toBeChecked();
  await consent.check(); await send.click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ branch: { head }, squashLast: { parent, confirm: true }, handoff: true });
  expect(starts[0]).not.toHaveProperty('reviewBase');
});
test('one Control targets either peer; After send maps to a plain Send, work with commit, or work with commit and relay', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Card actions', members: ['codex','claude'] });
  await taskBranch(page, 2);
  const starts: ImplementationStart[] = []; const sent: StandaloneStart[] = [];
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await page.route('**/api/v1/instructions', async (route) => { sent.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  // The worktree has one composer outside the terminals.
  await expect(page.locator('article.pane .control-agent')).toHaveCount(0); await expect(activeControl(page)).toHaveCount(1);
  await expect(activeControl(page).locator('.pane-actions:visible')).toHaveCount(1);
  const claude = await openCard(page, 'Claude');
  await expect(activeControl(page)).toHaveCount(1);
  await claude.getByLabel('Instruction for Claude').fill('Fix the parser.');
  await chooseAfter(claude, 'commit');
  const sendCommit = claude.getByRole('button', { name: 'Send & commit Claude', exact: true });
  await expect(claude.locator('.pane-line')).toContainText('including the 2 uncommitted paths already present');
  await (await readiness(page)).check(); await sendCommit.click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0]).toMatchObject({ agentId: 'claude', kind: 'work', text: 'Fix the parser.', handoff: false, autoContinue: false, policy: 'peer', branch: { branch: 'task/current', head: 'a'.repeat(40) } });
  expect(starts[0]).not.toHaveProperty('reviewBase');
  // An accepted start shows the terminals again; Control keeps its drafts behind the switch.
  await backToControl(page); await expect(claude.getByLabel('Instruction for Claude')).toHaveValue(''); // a started instruction clears only its own draft
  const codex = await openCard(page, 'Codex');
  await codex.getByLabel('Instruction for Codex').fill('Add the retry.');
  await chooseAfter(codex, 'commit_relay');
  await codex.getByLabel('Relay note for Claude').fill('Check the retry path first.');
  // New work is reviewed from the pre-send HEAD; no existing-commit baseline is attached to it.
  await expect(codex.getByLabel('Review baseline')).toBeHidden();
  await expect(codex.locator('.pane-line')).toContainText('Claude reviews only what Codex commits');
  await (await readiness(page)).check();
  await codex.getByRole('button', { name: 'Send & commit Codex → relay Claude', exact: true }).click();
  await expect.poll(() => starts.length).toBe(2);
  expect(starts[1]).toMatchObject({ agentId: 'codex', kind: 'work', text: 'Add the retry.', handoff: true, autoContinue: true, policy: 'peer', reviewNote: 'Check the retry path first.' });
  expect(starts[1]).not.toHaveProperty('reviewBase');
  await backToControl(page); await expect(codex.getByLabel('Relay note for Claude')).toHaveValue(''); // consumed with the start
  await codex.getByLabel('Instruction for Codex').fill('Only explain.'); await chooseAfter(codex, 'nothing');
  await codex.getByRole('button', { name: 'Send Codex', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ agentId: 'codex', text: 'Only explain.', policy: 'peer' }); expect(sent[0]).not.toHaveProperty('branch');
  // Dirty input must go to the fixed worker. No existing-commit review is available here.
  await editSettings(page); await page.getByLabel('Collaboration', { exact: true }).selectOption('worker_reviewer');
  await page.getByLabel('Worker', { exact: true }).selectOption('claude');
  await page.getByLabel('Automatic collaboration after the initial review').uncheck();
  await expect(activeControl(page)).toContainText('Claude works · Codex reviews');
  await expect(activeControl(page).getByRole('region', { name: 'Actions for Codex' })).toHaveCount(0);
  await expect(activeControl(page).getByRole('button', { name: /Review existing changes/ })).toHaveCount(0);
  const worker = await openCard(page, 'Claude');
  await worker.getByLabel('Instruction for Claude').fill('Implement the fix.'); await chooseAfter(worker, 'commit_relay');
  await (await readiness(page)).check(); await worker.getByRole('button', { name: 'Send & commit Claude → relay Codex', exact: true }).click();
  await expect.poll(() => starts.length).toBe(3);
  expect(starts[2]).toMatchObject({ agentId: 'claude', workerId: 'claude', policy: 'worker_reviewer', kind: 'work', handoff: true, autoContinue: false });
});
test('on main After send defaults to Stage and choosing Commit requires a task branch', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'From main', members: ['codex','claude'] });
  const starts: ImplementationStart[] = []; let sent = 0;
  await page.route('**/api/v1/implementation', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await page.route('**/api/v1/instructions', async (route) => { sent++; await route.fulfill({ json: { status: 'delivered', error: null } }); });
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex'); const ready = (await readiness(page));
  await codex.getByLabel('Instruction for Codex').fill('Start the task.');
  const after = afterSend(codex);
  await expect(after.locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  const relay = codex.getByRole('checkbox', { name: 'Relay', exact: true });
  await expect(after.locator('input[value="nothing"]')).toBeChecked(); await expect(relay).toBeChecked();
  await expect(after.locator('input[value="squash"]')).toBeDisabled();
  await expect(codex.getByRole('button', { name: 'Send Codex & stage-relay to Claude', exact: true })).toBeEnabled();
  // The Settings toggle stays where it is when the editor opens below the summary row.
  const toggle = page.getByRole('region', { name: 'Implementation settings' }).getByRole('button', { name: 'Run settings', exact: true });
  const place = () => toggle.evaluate((element) => { const box = element.getBoundingClientRect(); return [Math.round(box.left + window.scrollX), Math.round(box.top + window.scrollY)]; });
  const before = await place(); await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(await place()).toEqual(before); await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await relay.uncheck(); await expect(ready).toHaveCount(0);
  await expect(codex.getByRole('button', { name: 'Send Codex', exact: true })).toBeEnabled();
  await relay.check(); await toggle.click();
  await expect(page.getByLabel('Implementation branch')).toHaveCount(0); await expect(page.getByLabel('Collaboration', { exact: true })).toHaveValue('peer');
  await expect(after.locator('label')).toHaveText(['Nothing', 'Squash to last commit', 'Commit']);
  await expect(page.getByRole('radiogroup', { name: 'Relay mode' })).toHaveCount(0);
  await after.locator('input[value="commit"]').check(); await expect(relay).toBeChecked();
  await expect(codex.getByRole('button', { name: 'Send & commit Codex → relay Claude' })).toBeDisabled();
  await expect(page.getByLabel('Implementation branch').locator('option[value="stay"]')).toHaveCount(0);
  await expect(page.getByLabel('Implementation branch').locator('option[value="new"]')).toHaveCount(1);
  await chooseAfter(codex, 'nothing');
  await codex.getByRole('button', { name: 'Send Codex', exact: true }).click();
  await expect.poll(() => sent).toBe(1); expect(starts).toEqual([]);
});
test('consent to include existing work is one slot, revoked by After send, view switches and runs, and old values never revive it', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'One slot', members: ['codex','claude'] });
  await taskBranch(page, 1);
  await openGroup(page, group); await chooseLayout(page, 'Parallel');
  await openCard(page, 'Codex'); const ready = await readiness(page);
  await expect(ready).toHaveCount(1); await ready.check();
  // Choosing a new first agent revokes the confirmation.
  const claude = await openCard(page, 'Claude');
  await expect(ready).toHaveCount(1); await expect(ready).not.toBeChecked();
  await ready.check();
  await chooseAfter(claude, 'commit'); await expect(ready).not.toBeChecked();
  await chooseAfter(claude, 'nothing'); await expect(ready).toHaveCount(0);
  await chooseAfter(claude, 'commit');
  // Editing a confirmed request revokes readiness even when it returns to the old value.
  await ready.check(); await claude.getByLabel('Instruction for Claude').fill('Changed');
  await claude.getByLabel('Instruction for Claude').fill(''); await expect(ready).not.toBeChecked();
  await (await openAccess(page)).getByRole('button', { name: 'Back to action', exact: true }).click();
  await expect(ready).not.toBeChecked(); await ready.check();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).click();
  await expect(ready).not.toBeChecked();
  await ready.check();
  // A run started elsewhere (another card or client) revokes it too, even after that run is released. The run does not block:
  // the fresh check lists that proceeding ends it.
  const id = crypto.randomUUID();
  await post(request, 'commands', { requestId: id, agentId: 'codex', kind: 'instruction', text: 'Elsewhere', confirmReady: true, pairId: group.id, stage: { branch: 'main', head: 'a'.repeat(40) } });
  await expect(ready).not.toBeChecked({ timeout: 10000 }); await expect(ready).toBeEnabled();
  await expect(activeControl(page).getByRole('list', { name: 'Consequences of proceeding' })).toContainText('run for Codex ⇄ Claude ends');
  await ready.check();
  await post(request, 'runs', { runId: id, action: 'takeover', confirmReady: true });
  await expect(ready).not.toBeChecked({ timeout: 10000 }); await expect(ready).toBeEnabled();
});
test('drafts, choices and disclosures survive tab, layout, phase, section and workspace switches without sending anything', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Keep state', members: ['codex','claude'] });
  await taskBranch(page);
  const sent = mutations(page);
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex');
  await codex.getByLabel('Instruction for Codex').fill('Codex draft'); await chooseAfter(codex, 'commit');
  await expand(codex, 'Committed review'); await codex.getByLabel('Review context for Codex (optional)').fill('Check the parser.');
  const claude = await openCard(page, 'Claude'); await claude.getByLabel('Instruction for Claude').fill('Claude draft');
  await editSettings(page); await page.getByLabel('Implementation branch').selectOption('new'); await page.getByLabel('New branch name').fill('task/draft');
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click(); await page.getByLabel('Task brief').fill('Plan draft');
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Implement', exact: true }).click();
  await showSurface(page, 'Terminal'); await chooseLayout(page, 'Focus'); await openCard(page, 'Codex');
  await showSurface(page, 'Terminal'); await chooseLayout(page, 'Parallel');
  // Visit another workspace and come back: each keeps its own drafts, never another's.
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: 'Project other', exact: true }).click(); await expandWorktree(page, 'other'); await page.getByRole('button', { name: 'Open other', exact: true }).click();
  await expect(page.getByLabel('Instruction for Codex')).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: 'Project project', exact: true }).click(); await expandWorktree(page, 'project'); await page.getByRole('button', { name: 'Open project', exact: true }).click();
  const back = await openCard(page, 'Codex');
  await expect(back.getByLabel('Instruction for Codex')).toHaveValue('Plan draft'); await expect(afterSend(back, 'commit')).toBeChecked(); await expect(back.getByRole('checkbox', { name: 'Relay', exact: true })).not.toBeChecked();
  await expect(back.getByLabel('Review context for Codex (optional)')).toBeVisible(); await expect(back.getByLabel('Review context for Codex (optional)')).toHaveValue('Check the parser.');
  await expect((await openCard(page, 'Claude')).getByLabel('Instruction for Claude')).toHaveValue('Plan draft');
  await expect(page.getByLabel('New branch name')).toBeVisible(); await expect(page.getByLabel('New branch name')).toHaveValue('task/draft');
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click(); await expect(page.getByLabel('Task brief')).toHaveValue('Plan draft');
  // Projects keeps its own selection and creation draft across a Console round trip.
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: 'Project other', exact: true }).click();
  await page.getByRole('button', { name: 'Create task worktree', exact: true }).click(); await page.getByLabel('New task branch').fill('feature/draft');
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project other', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('New task branch')).toHaveValue('feature/draft');
  expect(sent).toEqual([]);
});
test('Lock forgets drafts and page settings within the same document, keeps saved Collaboration settings, and revokes terminal connections', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Lock drafts', members: ['codex','claude'] });
  await taskBranch(page); // the implementation-branch fields belong to a task branch
  const sent = mutations(page);
  await openGroup(page, group);
  await editSettings(page); await page.getByLabel('Implementation branch').selectOption('new'); await page.getByLabel('New branch name').fill('task/locked-away');
  // Collaboration settings are saved for the project on the host, as one explicit write per change.
  await page.getByLabel('Pause on a reviewer objection').check(); await expect.poll(() => sent).toEqual(['POST /api/v1/projects/preferences']);
  const codex = await openCard(page, 'Codex');
  await codex.getByLabel('Instruction for Codex').fill('Secret draft'); await chooseAfter(codex, 'commit');
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  // Unlock in the same document, without navigating or reloading: hooks that stay mounted must not keep the old values.
  await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  // Unlock starts a fresh worktree editor alongside the terminals.
  await expect(activeControl(page)).toHaveCount(1); await expect(page.getByLabel('Codex native output')).toBeVisible();
  const back = await openCard(page, 'Codex');
  await expect(back.getByLabel('Instruction for Codex')).toHaveValue(''); await expect(afterSend(back, 'commit')).toBeChecked(); await expect(back.getByRole('checkbox', { name: 'Relay', exact: true })).toBeChecked();
  await editSettings(page);
  await expect(page.getByLabel('Implementation branch')).toHaveValue('stay'); await expect(page.getByLabel('New branch name')).toHaveCount(0);
  await expect(page.getByLabel('Pause on a reviewer objection')).toBeChecked();
  expect(sent).toEqual(['POST /api/v1/projects/preferences', 'POST /api/v1/terminals/revoke']);
});
test('Collaboration settings are saved for the project: reloads, Lock and another page show them, and a stale save conflicts', async ({ page, context, request }) => {
  const group = await post(request, 'groups', { name: 'Saved settings', members: ['codex','claude'] });
  const automatic = (p: Page) => p.getByLabel('Automatic collaboration after the initial review'), turns = (p: Page) => p.getByLabel('Maximum automatic implementation turns');
  // A second page whose discovery stays at what it first showed, so its next save names an old revision.
  const stale = await context.newPage(); let shown: unknown = null;
  await stale.route('**/api/v1/workspaces', async (route) => { shown ??= await (await route.fetch()).json(); await route.fulfill({ json: shown }); });
  await openGroup(stale, group); await editSettings(stale); await expect(automatic(stale)).toBeChecked();
  await openGroup(page, group); await editSettings(page);
  const sent = mutations(page);
  await automatic(page).uncheck(); await turns(page).fill('7'); await turns(page).press('Enter');
  await expect.poll(() => sent).toEqual(['POST /api/v1/projects/preferences', 'POST /api/v1/projects/preferences']);
  // Manual Stage relay stops after one review and a paused run keeps the checkout.
  await expect(page.locator('.settings-facts:visible li')).toHaveText(['Stage relay on main', 'One review, then stop', '7 turns']);
  await expect(page.getByRole('region', { name: 'Collaboration settings', exact: true })).toContainText('use Take control before starting another review');
  await page.reload(); await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  await editSettings(page); await expect(automatic(page)).not.toBeChecked(); await expect(turns(page)).toHaveValue('7');
  await page.getByRole('button', { name: 'Lock', exact: true }).click(); await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  await editSettings(page); await expect(automatic(page)).not.toBeChecked(); await expect(turns(page)).toHaveValue('7');
  // The stale page's save is refused; it then shows the saved values instead of its own.
  await turns(stale).fill('12'); await turns(stale).press('Enter');
  await expect(stale.locator('.feedback[role="status"]:visible')).toContainText('changed in another window');
  await stale.unroute('**/api/v1/workspaces');
  await expect(turns(stale)).toHaveValue('7', { timeout: 10000 }); await expect(automatic(stale)).not.toBeChecked();
  await stale.close();
});
test('a queued settings edit is checked against the revision it was made from and never overwrites a save made meanwhile', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Queued settings', members: ['codex','claude'] });
  await openGroup(page, group); await editSettings(page);
  const automatic = page.getByLabel('Automatic collaboration after the initial review'), turns = page.getByLabel('Maximum automatic implementation turns');
  const project = async () => ((await (await request.get('/api/v1/workspaces', { headers })).json()) as WorkspaceDiscovery).projects!.find((p) => p.worktrees.some((w) => w.path === '/demo/project'))!;
  // Hold this page's first save in flight; the next edit queues behind it, built on its unsaved values.
  let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; }); const posted: unknown[] = [];
  await page.route('**/api/v1/projects/preferences', async (route) => { posted.push(route.request().postDataJSON()); if (posted.length === 1) await held; await route.continue(); });
  await automatic.uncheck(); await expect.poll(() => posted.length).toBe(1);
  await turns.fill('7'); await turns.press('Enter');
  // Another window saves meanwhile, and this page's discovery poll sees that newer revision before the held save returns.
  const before = await project(), other = { ...DEFAULT_PREFERENCES, turnLimit: 33 };
  expect((await request.post('/api/v1/projects/preferences', { headers, data: { projectId: before.id, expectedRevision: before.preferences?.revision ?? 0, plan: DEFAULT_PREFERENCES, implementation: other } })).ok()).toBe(true);
  await page.waitForResponse((response) => response.url().endsWith('/api/v1/workspaces'));
  release();
  // The held save names its own revision and conflicts; the edit built on it is not sent. The other window's save stands.
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('changed in another window');
  await expect(turns).toHaveValue('33', { timeout: 10000 }); await expect(automatic).toBeChecked();
  expect(posted).toHaveLength(1);
  expect((await project()).preferences).toMatchObject({ revision: (before.preferences?.revision ?? 0) + 1, implementation: other });
});
test('a settings save that finishes while the user is typing preserves the newer draft', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Settings draft', members: ['codex','claude'] });
  await openGroup(page, group); await editSettings(page);
  const turns = page.getByLabel('Maximum automatic implementation turns');
  const preferences = '**/api/v1/projects/preferences';
  let release!: () => void;
  const reply = new Promise<void>((resolve) => { release = resolve; });
  await page.route(preferences, async (route) => {
    await reply;
    await route.fulfill({ status: 409, json: { error: { code: 'PREFERENCES_CHANGED', message: 'Settings changed in another window.' } } });
  }, { times: 1 });
  await turns.fill('7');
  try {
    await Promise.all([page.waitForRequest(preferences), turns.press('Enter')]);
    await turns.fill('12');
  } finally { release(); }
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Settings changed in another window.');
  await expect(turns).toHaveValue('12');
  const [saved] = await Promise.all([page.waitForResponse(preferences), turns.press('Enter')]);
  expect(saved.ok()).toBe(true);
  expect((await saved.json()).implementation.turnLimit).toBe(12);
});
test('Settings shows the effective host configuration and the console preference; Helper holds the general explanation', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Tabs', members: ['codex','claude'] });
  await openGroup(page, group);
  // Neither the deprecated toggle nor the general explanation belongs in the Console.
  await expect(page.locator('summary').filter({ hasText: /^(Advanced|How this works)$/ })).toHaveCount(0);
  const sections = page.getByRole('navigation', { name: 'Sections', exact: true });
  await sections.getByRole('button', { name: 'Settings', exact: true }).click();
  // Console preferences is the first subtab and opens by default; Host configuration is one click away.
  const subtabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(subtabs.getByRole('button')).toHaveText(['Console preferences', 'Host configuration']);
  await expect(subtabs.getByRole('button', { name: 'Console preferences', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const host = page.getByRole('region', { name: 'Host configuration' });
  await expect(page.getByRole('region', { name: 'Console preferences' })).toBeVisible(); await expect(host).toBeHidden();
  await subtabs.getByRole('button', { name: 'Host configuration', exact: true }).click();
  await expand(host, 'Deployment settings · read only'); await expect(host).toContainText('restart the host');
  const row = (name: string) => host.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(row('Adapter')).toContainText('mock (simulated panes)'); await expect(row('Adapter')).toContainText('ALTCLI_ADAPTER (set)');
  await expect(row('Data store')).toContainText(/altcli-e2e-\d+-\d+\/mock/); await expect(row('Data store')).toContainText('ALTCLI_DATA_DIR (set)');
  await expect(row('tmux binary')).toContainText('ALTCLI_TMUX_BIN · default tmux from PATH');
  await expect(row('Integration branches')).toContainText(`main, master + each project's default branch`);
  await expect(host.getByLabel('Stage relay availability')).toBeChecked();
  await expect(host.getByLabel('Automatic agent recovery')).toBeChecked();
  await expect(host).not.toContainText('a'.repeat(64)); // the token never reaches the page
  await subtabs.getByRole('button', { name: 'Console preferences', exact: true }).click();
  const preferences = page.getByRole('region', { name: 'Console preferences' });
  const stayUnlocked = preferences.getByRole('region', { name: 'Browser access' }).getByRole('checkbox', { name: 'Stay unlocked on this device', exact: true });
  await expect(stayUnlocked).toBeVisible();
  await expect(stayUnlocked).toHaveAccessibleDescription(/does not ask for it\. Anyone who can use this browser profile can then open the console/);
  await expect(preferences.getByLabel('Staging fallback', { exact: true })).toHaveCount(0); // Stage relay is offered in the agent card on main, not as a preference
  // Settings keeps no profile editor: each kind's profiles live under Agents, which the preferences link to.
  await expect(preferences.getByRole('region', { name: 'Launch profiles' })).toHaveCount(0);
  await expect(preferences.getByRole('navigation', { name: 'Launch profiles' }).getByRole('button')).toHaveText(['Agents → Workspace agents → Profiles', 'Agents → Helper → Profiles', 'Agents → Background assistant → Profiles']);
  await expect(preferences.getByRole('button', { name: 'Agents → CLI installations' })).toBeVisible();
  await sections.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  const kinds = page.getByRole('navigation', { name: 'Agent kinds' });
  // The Background kind also shows how many attention items are not yet seen.
  await expect(kinds.getByRole('button')).toHaveText(['Workspace agents', 'Helper', /^Background assistant/, 'CLI installations']);
  await kinds.getByRole('button', { name: 'Helper', exact: true }).click();
  // Helper opens on Chat; Guide explains worktree controls without showing them globally.
  const helper = page.getByRole('navigation', { name: 'Helper sections' });
  await expect(helper.getByRole('button')).toHaveText(['Chat', 'Session', 'Profiles', 'Evidence', 'Guide']);
  await expect(helper.getByRole('button', { name: 'Chat', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await helper.getByRole('button', { name: 'Guide', exact: true }).click();
  await expect(page.getByRole('region', { name: 'How this works' })).toContainText('Switching views never sends a command');
  await expect(page.getByRole('button', { name: /^(Access|Control access) · / })).toHaveCount(0);
  await sections.getByRole('button', { name: 'Console', exact: true }).click(); await showSurface(page, 'Control');
  await expect(page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true })).toBeVisible(); // main's Stage relay action in the card
});
test('host preference changes reach a second open browser and preserve independent choices', async ({ page, browser, request, baseURL }) => {
  const context = await browser.newContext({ baseURL });
  try {
    const second = await context.newPage();
    for (const client of [page, second]) {
      await unlock(client);
      await client.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Settings', exact: true }).click();
      await client.getByRole('button', { name: 'Host configuration', exact: true }).click();
    }
    await page.getByLabel('Automatic agent recovery').uncheck();
    await expect(second.getByLabel('Automatic agent recovery')).not.toBeChecked();
    await second.getByLabel('Stage relay availability').uncheck();
    await expect(page.getByLabel('Stage relay availability')).not.toBeChecked();
    await expect(page.getByLabel('Automatic agent recovery')).not.toBeChecked();
    const saved = await request.get('/api/v1/config', { headers });
    expect(await saved.json()).toMatchObject({ autoRecovery: false, legacyEnabled: false });
    expect((await request.patch('/api/v1/config', { headers, data: { setting: 'inputEnabled', enabled: true } })).status()).toBe(400);
    expect((await request.patch('/api/v1/config', { data: { setting: 'autoRecovery', enabled: true } })).status()).toBe(401);
  } finally {
    await context.close();
    for (const setting of ['autoRecovery', 'legacyEnabled']) {
      expect((await request.patch('/api/v1/config', { headers, data: { setting, enabled: true } })).ok()).toBe(true);
    }
  }
});
test('Stay unlocked is an explicit preference: reopening skips the token, Lock forgets it, a refused token is dropped', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Stay unlocked', members: ['codex','claude'] });
  await openGroup(page, group);
  // Off by default: a reload asks for the token.
  await page.reload(); await expect(page.getByLabel('Host access token')).toBeVisible();
  await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  const sections = page.getByRole('navigation', { name: 'Sections' });
  await sections.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Stay unlocked on this device').check();
  await page.reload(); await expect(page.getByRole('heading', { name: 'Agent console', exact: true })).toBeVisible();
  await expect(page.getByLabel('Host access token')).toHaveCount(0);
  // Lock always forgets the token; the preference itself stays on for the next unlock.
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await expect(page.getByLabel('Host access token')).toBeVisible(); await expect(page.getByText(/This device stays unlocked until you press Lock/)).toBeVisible();
  await page.reload(); await expect(page.getByLabel('Host access token')).toBeVisible();
  await page.getByLabel('Host access token').fill('a'.repeat(64)); await page.getByRole('button', { name: 'Open console' }).click();
  await page.reload(); await expect(page.getByRole('heading', { name: 'Agent console', exact: true })).toBeVisible();
  // A remembered token the host refuses is dropped rather than retried on every load.
  await page.evaluate(() => localStorage.setItem('altcli.token', 'b'.repeat(64)));
  await page.reload(); await expect(page.getByRole('alert').filter({ hasText: /access token/ })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('altcli.token'))).toBeNull();
  await page.reload(); await expect(page.getByLabel('Host access token')).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('altcli.stayUnlocked'));
});
test('a double click starts once, and a refused start stays in its own card with the text kept', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Refusal', members: ['codex','claude'] });
  let calls = 0;
  await page.route('**/api/v1/instructions', async (route) => {
    calls++; await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ json: { status: 'rejected', error: 'Another turn is starting.' } });
  });
  await openGroup(page, group);
  const codex = await openCard(page, 'Codex');
  await chooseAfter(codex, 'nothing');
  await codex.getByLabel('Instruction for Codex').fill('Do it once.');
  await codex.getByRole('button', { name: 'Send Codex', exact: true }).dblclick();
  await expect(codex.getByRole('alert')).toHaveText('REJECTED: Another turn is starting.'); expect(calls).toBe(1);
  await expect(codex.getByLabel('Instruction for Codex')).toHaveValue('Do it once.');
  await expect(page.getByRole('region', { name: 'Actions for Claude' }).getByRole('alert')).toHaveCount(0);
});
test('every field ID is unique and every label points to exactly one control', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Unique IDs', members: ['codex','claude'] });
  await taskBranch(page, 1);
  await openGroup(page, group); await editSettings(page);
  for (const name of ['Codex', 'Claude']) await chooseAfter((await openCard(page, name)), 'commit_relay');
  const problems = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map((element) => element.id);
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
    const orphans = [...document.querySelectorAll('label[for]')].map((label) => label.getAttribute('for')!).filter((id) => document.querySelectorAll(`[id="${CSS.escape(id)}"]`).length !== 1);
    return { duplicates, orphans };
  });
  expect(problems).toEqual({ duplicates: [], orphans: [] });
});
test('either agent can be targeted from the same Send control', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop', 'The shared control viewport target applies to a desktop window.');
  await page.setViewportSize({ width: 1440, height: 900 });
  const group = await post(request, 'groups', { name: 'Viewport', members: ['codex','claude'] });
  await openGroup(page, group);
  for (const name of ['Codex', 'Claude']) {
    const actions = await openCard(page, name); await chooseAfter(actions, 'nothing');
    const send = actions.getByRole('button', { name: `Send ${name}`, exact: true });
    await send.evaluate(button => button.scrollIntoView({ block: 'center' }));
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(activeControl(page).getByRole('region', { name: `Actions for ${name}` })).toBeVisible();
    // A safety margin, so added chrome above the panes fails here before it clips a Send button.
    const box = (await send.boundingBox())!;
    expect(900 - (box.y + box.height), `${name} Send margin`).toBeGreaterThanOrEqual(16);
  }
  await page.screenshot({ path: info.outputPath('console-1440x900.png') });
});
test('terminal captures grow with the window and stand apart from settings and commands across themes', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop', 'Window heights are resized from the desktop project.');
  await page.setViewportSize({ width: 1440, height: 900 });
  const group = await post(request, 'groups', { name: 'Stage', members: ['codex','claude'] });
  await openGroup(page, group);
  const height = (name: string) => page.getByLabel(`${name} output`).evaluate((el) => el.clientHeight);
  const background = (element: Locator) => element.evaluate((el) => getComputedStyle(el).backgroundColor);
  const stage = page.locator('.terminal-stage');
  await expect(stage.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await expect(stage.locator('.pane-name')).toHaveText(['Codex', 'Claude']);
  // Guards only: the watch, command and settings surfaces differ; exact colours are a design choice.
  expect(await background(stage)).not.toBe(await background(page.getByRole('region', { name: 'Implementation settings' })));
  for (const name of ['Codex', 'Claude']) {
    await selectAgent(page, name); await showSurface(page, 'Terminal');
    await revealTerminalTools(pane(page, name));
    await page.getByRole('region',{name:`${name} terminal`,exact:true}).getByRole('button',{name:'Captured text',exact:true}).click();
    expect(await height(name), `${name} capture at 1440×900`).toBeGreaterThanOrEqual(252);
    const actions = await openCard(page, name);
    expect(await background(page.getByLabel(`${name} output`))).not.toBe(await background(actions));
    await expect(actions.locator('.zone-label')).toHaveCount(0); // the card's heading names its agent
  }
  for (const label of ['AltCLI Light', 'Nord']) {
    const picker = await openThemePicker(page);
    await picker.getByRole('radio', { name: label, exact: true }).check();
    await page.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Console', exact: true }).click();
    expect(await background(stage)).not.toBe(await background(page.getByRole('region', { name: 'Implementation settings' })));
    const actions = await openCard(page, 'Codex');
    expect(await background(page.getByLabel('Codex output'))).not.toBe(await background(actions));
  }
  await showSurface(page, 'Terminal'); await selectAgent(page, 'Codex'); await showSurface(page, 'Terminal'); const parallel = await height('Codex');
  await chooseLayout(page, 'Focus');
  await expect.poll(() => page.locator('article.pane:not([hidden]) pre').evaluate((el) => el.clientHeight)).toBeGreaterThan(parallel);
  await chooseLayout(page, 'Parallel');
  await page.setViewportSize({ width: 1440, height: 1200 });
  await expect.poll(() => height('Codex')).toBeGreaterThan(parallel);
});
test('secondary terminal tools fit inline or open beside their own overflow button', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await unlock(page);
  await chooseLayout(page, 'Focus');
  await selectAgent(page, 'Codex');
  const card = pane(page, 'Codex');
  const more = card.getByRole('button', { name: 'More terminal tools' });
  const capture = card.getByRole('button', { name: 'Captured text', exact: true });
  await expect(capture).toBeVisible();
  await expect(more).toHaveCount(0);

  // Constrain just this pane so both desktop and touch exercise the fit decision.
  await card.evaluate(el => { el.style.width = '210px'; });
  await expect(more).toBeVisible();
  await expect(capture).toBeHidden();
  await more.click();
  await expect(capture).toBeVisible();
  const popup = card.locator('.extra-tools');
  const bounds = (await card.boundingBox())!, anchor = (await more.boundingBox())!, tools = (await popup.boundingBox())!;
  expect(tools.y - (anchor.y + anchor.height)).toBeCloseTo(4, 0);
  expect(tools.x).toBeLessThanOrEqual(anchor.x + 1);
  expect(tools.x + tools.width).toBeGreaterThanOrEqual(anchor.x + anchor.width);
  expect(tools.x).toBeGreaterThanOrEqual(bounds.x);
  expect(tools.x + tools.width).toBeLessThanOrEqual(bounds.x + bounds.width);
  await capture.focus();
  await capture.press('Escape');
  await expect(more).toBeFocused();
  await expect(capture).toBeHidden();
  await more.click();
  await card.evaluate(el => { el.style.removeProperty('width'); });
  await expect(more).toHaveCount(0);
  await expect(capture).toBeVisible();
  await capture.click();
  await expect(card.getByRole('button', { name: 'Show terminal' })).toBeVisible();
});
test('terminal tool help starts at its control and stays inside the pane', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Hover bubbles are measured in a desktop window.');
  await unlock(page);
  const terminal = page.getByRole('region', { name: 'Codex terminal', exact: true });
  await expect(terminal).toBeVisible();
  // Connecting removes the status and reconnect controls; wait before capturing positional locators.
  await expect(terminal.getByRole('img', { name: 'Disconnected', exact: true })).toHaveCount(0);
  await revealTerminalTools(terminal);
  const tools = terminal.locator('.terminal-tools .hint:visible');
  const card = (await pane(page, 'Codex').boundingBox())!;
  await expect(tools.last().getByRole('button', { name: 'Terminal tools help' })).toBeVisible();
  for (const hint of await tools.all()) {
    const control = hint.locator('> :first-child'); await control.hover();
    const at = (await control.boundingBox())!, bubble = (await hint.getByRole('tooltip').boundingBox())!;
    const name = await control.getAttribute('aria-label');
    expect(bubble.x, `${name} tooltip starts inside pane`).toBeGreaterThanOrEqual(card.x);
    expect(bubble.y).toBeGreaterThanOrEqual(at.y);
    expect(bubble.x + bubble.width, `${name} bubble fits the pane`).toBeLessThanOrEqual(card.x + card.width);
    // The pane clips overflow, so a long bubble must end inside it.
    expect(bubble.y + bubble.height, `${name} bubble ends inside the pane`).toBeLessThanOrEqual(card.y + card.height);
  }
});
/** Opens the live Codex terminal's tool legend, which is longer than the space the pane gives it. */
async function openLegend(page: Page, focus = false) {
  await unlock(page);
  if (focus) { await chooseLayout(page, 'Focus'); await selectAgent(page, 'Codex'); }
  const terminal = page.getByRole('region', { name: 'Codex terminal', exact: true });
  await expect(terminal.getByRole('img', { name: 'Disconnected', exact: true })).toHaveCount(0);
  // A phone pane measures its toolbar after layout; wait for its overflow menu before opening it.
  if (test.info().project.name === 'iphone') await expect(terminal.getByRole('button', { name: 'More terminal tools', exact: true })).toBeVisible();
  await revealTerminalTools(terminal);
  const help = terminal.getByRole('button', { name: 'Terminal tools help' });
  await help.click();
  const legend = page.locator(`[id="${await help.getAttribute('aria-describedby')}"]`);
  await expect(legend).toBeVisible();
  const last = legend.locator('.legend-line').last();
  await expect(last).toContainText('Attach image');
  /** The last entry lies entirely within the legend, the pane that clips it and the window. */
  const lastShown = async () => {
    const line = (await last.boundingBox())!, screen = { y: 0, height: await page.evaluate(() => innerHeight) };
    const edges = [(await legend.boundingBox())!, (await pane(page, 'Codex').boundingBox())!, screen];
    return edges.every(box => line.y >= box.y && line.y + line.height <= box.y + box.height);
  };
  const pageY = () => page.evaluate(() => window.scrollY);
  const reset = async () => { await legend.evaluate(el => { el.scrollTop = 0; }); expect(await lastShown()).toBe(false); };
  return { help, legend, last, lastShown, pageY, reset };
}
// The live terminal, not captured text, sets a pane's height; Focus mode and tall windows leave it unchanged.
for (const { name, size, focus } of [
  { name: 'in the default window', size: undefined, focus: false },
  { name: 'in Focus mode at 1440 × 900', size: { width: 1440, height: 900 }, focus: true },
  { name: 'in Focus mode at 1440 × 1080', size: { width: 1440, height: 1080 }, focus: true },
]) test(`a long tool legend scrolls by wheel and keys without moving the page, and Escape returns to ? ${name}`, async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Wheel and keyboard scrolling are measured in a desktop window.');
  if (size) await page.setViewportSize(size);
  const { help, legend, lastShown, pageY, reset } = await openLegend(page, focus);
  await reset();
  const before = await pageY();
  const box = (await legend.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 2000);
  await expect.poll(lastShown).toBe(true);
  expect(await pageY()).toBe(before); await expect(legend).toBeVisible();
  // Keys scroll the visible legend while ? keeps focus.
  await reset(); await expect(help).toBeFocused();
  await page.keyboard.press('PageDown'); await page.keyboard.press('End');
  await expect.poll(lastShown).toBe(true);
  expect(await pageY()).toBe(before); await expect(legend).toBeVisible();
  await page.keyboard.press('Home'); await expect.poll(lastShown).toBe(false);
  // A shorter window refits the open legend, so End still shows its last entry.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 });
  await expect.poll(async () => { const box = (await legend.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual(600);
  const shorter = await pageY();
  await page.keyboard.press('End'); await expect.poll(lastShown).toBe(true);
  expect(await pageY()).toBe(shorter);
  await page.keyboard.press('Escape');
  await expect(legend).toBeHidden(); await expect(help).toBeFocused();
});
for (const { name, size } of [{ name: '', size: undefined }, { name: ' at 390 × 844', size: { width: 390, height: 844 } }]) test(`the tapped tool legend is readable in a phone pane and scrolls by swipe without moving the page${name}`, async ({ page }, info) => {
  test.skip(info.project.name !== 'iphone', 'The overflow menu appears in a phone-width pane.');
  if (size) await page.setViewportSize(size);
  const { help, legend, lastShown, pageY, reset } = await openLegend(page);
  const card = (await pane(page, 'Codex').boundingBox())!, bubble = (await legend.boundingBox())!;
  // Measured from the popup, not the 32 px help button, so lines are not one word wide.
  expect(bubble.width).toBeGreaterThanOrEqual(200);
  expect(bubble.x).toBeGreaterThanOrEqual(card.x);
  expect(bubble.x + bubble.width).toBeLessThanOrEqual(card.x + card.width);
  expect(bubble.y + bubble.height).toBeLessThanOrEqual(card.y + card.height);
  // Opening brings the whole legend on screen, so its last entry can be read.
  await expect(legend).toBeInViewport({ ratio: 1 });
  await reset();
  const before = await pageY(), box = (await legend.boundingBox())!;
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.synthesizeScrollGesture', { x: box.x + box.width / 2, y: box.y + box.height * 0.8, yDistance: -600, gestureSourceType: 'touch', speed: 1200 });
  await expect.poll(lastShown).toBe(true);
  expect(await pageY()).toBe(before);
  await expect(legend).toBeVisible(); await expect(help).toBeVisible();
  // The first Escape hides only the legend; the next closes the overflow menu.
  await help.focus(); await page.keyboard.press('Escape');
  await expect(legend).toBeHidden(); await expect(help).toBeVisible(); await expect(help).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(help).toBeHidden();
  await expect(page.getByRole('region', { name: 'Codex terminal', exact: true }).getByRole('button', { name: 'More terminal tools', exact: true })).toBeFocused();
});
test('Plan setup sits below the terminal stage as the command zone', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop', 'The Plan screenshot is taken on a desktop window.');
  await page.setViewportSize({ width: 1440, height: 900 });
  const group = await post(request, 'groups', { name: 'Plan divider', members: ['codex','claude'] });
  await openGroup(page, group); await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  const setup = page.getByRole('region', { name: 'Plan setup' });
  await expect(setup).toBeVisible();
  // Plan setup is the one control addressed to the whole group, whichever agent is selected.
  await expect(activeControl(page).locator('.control-heading h2')).toHaveText(/^Control(?: [▾▸])?$/);
  await expect(activeControl(page).locator('.ask-agents label:has(input:checked)')).toHaveText(['Codex', 'Claude']);
  expect(await setup.evaluate((el) => ({
    outside: !el.closest('.terminal-stage'),
    after: !!(document.querySelector('.terminal-stage')!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
    zone: el.classList.contains('command-zone'),
  }))).toEqual({ outside: true, after: true, zone: true });
  await page.screenshot({ path: info.outputPath('console-plan-1440x900.png') });
});
test('the panel headers keep Status and Run settings reachable at intermediate widths', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop', 'Intermediate widths are resized from the desktop project.');
  // Only a committed action needs a task branch.
  const group = await post(request, 'groups', { name: 'Narrow desktop', members: ['codex'] });
  await openGroup(page, group);
  const settings = page.getByRole('region', { name: 'Implementation settings' });
  await expect(settings.getByRole('button', { name: 'Check branch settings' })).toHaveCount(0);
  await chooseAfter(await openCard(page, 'Codex'), 'commit');
  await expect(settings.getByRole('button', { name: 'Check branch settings' })).toHaveAttribute('title', /Choose the implementation branch/);
  for (const width of [1100, 900, 800, 761]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), { message: `overflow at ${width}` }).toBeLessThanOrEqual(0);
    await page.evaluate(() => scrollTo(0, 0));
    for (const [header, name] of [['.terminal-stage', 'Status (2)'], ['.control-pane', 'Access · you'], ['.control-pane', 'Run settings']] as const) {
      const bar = page.locator(`${header} > .control-heading`);
      const toggle = bar.getByRole('button', { name, exact: true });
      await toggle.scrollIntoViewIfNeeded();
      await expect(toggle).toBeInViewport({ ratio: 1 });
      const box = (await toggle.boundingBox())!; const panel = (await bar.boundingBox())!;
      expect(box.x + box.width, `${String(name)} inside the panel at ${width}`).toBeLessThanOrEqual(panel.x + panel.width);
    }
    await settings.getByRole('button', { name: 'Run settings', exact: true }).click();
    await expect(page.getByLabel('Implementation branch')).toBeVisible(); await settings.getByRole('button', { name: 'Run settings', exact: true }).click();
  }
});
test('Focus tabs keep long names compact and switch terminals by click and keyboard', async ({ page }, info) => {
  const phone = info.project.name === 'iphone';
  await page.setViewportSize(phone ? { width: 320, height: 680 } : { width: 1440, height: 900 });
  const names: [string, string] = ['Codex running the workspace implementation', 'Claude reviewing the workspace implementation'];
  await page.route('**/api/v1/state', async route => {
    const state: WorkflowState = await (await route.fetch()).json();
    for (const session of state.sessions) session.label = names[session.id === 'codex' ? 0 : 1];
    await route.fulfill({ json: state });
  });
  await unlock(page);
  const tabs = page.getByRole('tablist', { name: 'Agent terminals' });
  await expect(tabs).toHaveCount(0);
  const sent = mutations(page);
  await chooseLayout(page, 'Focus');
  await expect(tabs.getByRole('tab')).toHaveText(names);
  const first = tabs.getByRole('tab', { name: names[0], exact: true }), second = tabs.getByRole('tab', { name: names[1], exact: true });
  for (const tab of [first, second]) {
    await expect(tab).toBeInViewport({ ratio: 1 });
    const box = (await tab.boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(160);
    if (phone) expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await tab.locator('span').last().evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis')).toBe(true);
  }
  expect((await first.boundingBox())!.y).toBe((await second.boundingBox())!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await second.click();
  const panel = page.getByRole('tabpanel', { name: names[1], exact: true });
  await expect(panel).toBeVisible();
  await expect(second).toHaveAttribute('aria-controls', (await panel.getAttribute('id'))!);
  await expect(panel.getByRole('heading', { name: names[1], exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('focus-tabs.png') });
  for (const [key, target] of [['ArrowRight', first], ['ArrowLeft', second], ['Home', first], ['End', second]] as const) {
    await page.keyboard.press(key);
    await expect(target).toBeFocused(); await expect(target).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.locator('[tabindex="0"]')).toHaveCount(1);
    await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', (await target.getAttribute('id'))!);
  }
  await page.getByRole('button', { name: 'Stacked' }).click();
  await expect(tabs).toHaveCount(0); await expect(page.locator('article.pane:visible')).toHaveCount(2);
  expect(sent).toEqual([]);
});
test('the console starts on a working agent; in Focus the terminal follows the next agent that starts working', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Start on working', members: ['codex','claude'] });
  let busy = 'claude';
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.activities = data.sessions.map((s) => ({ agentId: s.id, state: s.id === busy ? 'working' : 'idle', updatedAt: new Date().toISOString(), detail: 'Native activity.' }));
    await route.fulfill({ json: data });
  });
  await openGroup(page, group); await chooseLayout(page, 'Focus');
  const sent = mutations(page);
  const focused = page.getByRole('tablist', { name: 'Agent terminals' }).getByRole('tab', { selected: true });
  await expect(focused).toHaveText('Claude'); await expect(page.getByLabel('Claude native output')).toBeVisible();
  await expect(activeControl(page).getByLabel('First agent')).toHaveValue('codex');
  // A newly busy agent changes terminal focus without choosing a first actor.
  await showSurface(page, 'Control'); await expect(page.getByRole('group', { name: 'Pane layout' })).toBeVisible();
  busy = 'codex'; await recheckConsole(page);
  await expect(focused).toHaveText('Codex');
  await expect(activeControl(page).getByLabel('First agent')).toHaveValue('codex');
  await showSurface(page, 'Terminal');
  await expect(page.getByLabel('Codex native output')).toBeVisible(); await expect(page.getByLabel('Claude native output')).toBeHidden();
  // A click holds until the working agent changes again.
  await selectAgent(page, 'Claude'); await recheckConsole(page);
  await expect(pane(page, 'Codex').locator('.activity-word')).toHaveText('working');
  await expect(focused).toHaveText('Claude');
  expect(sent).toEqual([]);
});
test('Focus follows a new worker while its peer remains busy, and a completion does not retarget Control', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Overlapping work', members: ['codex','claude'] });
  let working = ['codex'];
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.activities = data.sessions.map((s) => ({ agentId: s.id, state: working.includes(s.id) ? 'working' : 'idle', updatedAt: new Date().toISOString(), detail: 'Native activity.' }));
    await route.fulfill({ json: data });
  });
  await openGroup(page, group); await chooseLayout(page, 'Focus');
  const sent = mutations(page), focused = page.getByRole('tablist', { name: 'Agent terminals' }).getByRole('tab', { selected: true });
  await expect(focused).toHaveText('Codex');
  await showSurface(page, 'Control');
  working = ['codex','claude']; await recheckConsole(page);
  await expect(focused).toHaveText('Claude');
  await expect(activeControl(page).getByLabel('First agent')).toHaveValue('codex');
  await showSurface(page, 'Terminal'); await expect(page.getByLabel('Claude native output')).toBeVisible();
  await selectAgent(page, 'Codex');
  working = ['claude']; await recheckConsole(page);
  await expect(pane(page, 'Codex').locator('.activity-word')).toHaveText('idle');
  await expect(focused).toHaveText('Codex');
  expect(sent).toEqual([]);
});
test('in Parallel a newly working agent never takes the chosen agent away', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Chosen pane', members: ['codex','claude'] });
  let working = false;
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.activities = data.sessions.map((s) => ({ agentId: s.id, state: working && s.id === 'codex' ? 'working' : 'idle', updatedAt: new Date().toISOString(), detail: 'Native activity.' }));
    await route.fulfill({ json: data });
  });
  await openGroup(page, group); await chooseLayout(page, 'Parallel');
  await selectAgent(page, 'Claude'); await openCard(page, 'Claude'); await expect(page.getByRole('region', { name: 'Actions for Claude' })).toBeVisible();
  working = true; await recheckConsole(page);
  await expect(pane(page, 'Codex').locator('.activity-word')).toHaveText('working');
  // Neither the terminal selection nor the first agent follows new activity.
  await expect(activeControl(page).getByLabel('First agent')).toHaveValue('claude');
  await expect(page.getByRole('region', { name: 'Actions for Claude' })).toBeVisible();
  await showSurface(page, 'Terminal');
  await expect(pane(page, 'Claude')).toHaveClass(/\bactive\b/); await expect(pane(page, 'Codex')).not.toHaveClass(/\bactive\b/);
  await expect(page.getByRole('button', { name: 'Claude', exact: true })).toHaveAttribute('aria-pressed', 'true');
});
test('an accepted command from Control shows the recipient terminal again; a refused one stays on Control', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Back to terminal', members: ['codex','claude'] });
  let status = 'rejected';
  await page.route('**/api/v1/instructions', async (route) => { await route.fulfill({ json: { status, error: status === 'rejected' ? 'Refused for this test.' : null } }); });
  await taskBranch(page); await openGroup(page, group); await chooseLayout(page, 'Focus');
  const surface = activeControl(page);
  const codex = await openCard(page, 'Codex'); await chooseAfter(codex, 'nothing'); await codex.getByLabel('Instruction for Codex').fill('Show me the terminal');
  await codex.getByRole('button', { name: 'Send Codex', exact: true }).click();
  await expect(codex.getByRole('alert')).toContainText('REJECTED: Refused for this test.');
  await expect(surface.getByLabel('Instruction for Codex')).toHaveValue('Show me the terminal');
  status = 'delivered'; await codex.getByRole('button', { name: 'Send Codex', exact: true }).click();
  await expect(surface.getByLabel('Instruction for Codex')).toHaveValue('');
  await expect(page.getByLabel('Codex native output')).toBeVisible(); await expect(pane(page, 'Codex').locator('.control-agent')).toBeHidden();
});
test('Status and Run settings open under their own headers and preserve checkout paths and Stage relay settings', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Agents tab', members: ['codex','claude'] });
  // Only the home directory is simulated, so the mock checkout /demo/project lies under it.
  await page.route('**/api/v1/config', async (route) => { const response = await route.fetch(); await route.fulfill({ json: { ...(await response.json()), homeDir: '/demo' } }); });
  await openGroup(page, group);
  const sections = page.getByRole('navigation', { name: 'Sections' });
  await expect(sections.getByRole('button')).toHaveText(['Console', 'Projects', 'Agents', 'Settings']);
  const path = (await worktreeDetails(page)).locator('.path');
  await expect(path).toHaveText('~/project'); await expect(path).toHaveAttribute('title', '/demo/project');
  const sent = mutations(page), stage = page.locator('.terminal-stage'), control = activeControl(page);
  const toggle = stage.getByRole('button', { name: 'Status (2)', exact: true });
  const settings = control.locator('.control-heading').getByRole('button', { name: 'Run settings', exact: true });
  await expect(page.locator('.context-bar').getByRole('button', { name: /^(Status \(|Run settings)/ })).toHaveCount(0);
  // On main the settings are Stage relay's: the summary names it and the editor offers its continuation and turn limit only.
  await expect(control.locator('.settings-facts')).toBeHidden(); await settings.click();
  await expect(control.locator('.settings-facts:visible')).toContainText('Stage relay on main');
  await expect(page.getByLabel('Collaboration', { exact: true })).toHaveValue('peer'); await expect(page.getByLabel('Implementation branch')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Collaboration settings', exact: true })).toBeVisible();
  await settings.click();
  await expect(page.getByRole('heading', { name: 'Agents in this checkout' })).toHaveCount(0);
  await toggle.click();
  const agents = stage.getByRole('region', { name: 'Agents in this checkout' });
  await expect(agents).toContainText('~/project');
  for (const name of [/^Codex\b/, /^Claude\b/]) await expect(agents.getByRole('cell', { name })).toBeVisible();
  await agents.getByRole('button', { name: 'Close' }).click();
  await expect(toggle).toBeFocused(); await toggle.click();
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  const plan = page.getByRole('region', { name: 'Plan settings', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await plan.getByRole('button', { name: 'Run settings', exact: true }).click();
  await expect(page.getByLabel('After planning: collaboration')).toBeVisible();
  await expect(agents).toBeHidden();
  expect(sent).toEqual([]);
  await page.screenshot({ path: info.outputPath('local-agents-settings.png'), fullPage: true });
});
test('the console has no horizontal overflow at phone widths', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'iphone', 'Phone widths only.');
  const group = await post(request, 'groups', { name: 'Narrow', members: ['codex','claude'] });
  await taskBranch(page, 1);
  await openGroup(page, group); await editSettings(page);
  const codex = await openCard(page, 'Codex'); await chooseAfter(codex, 'commit_relay');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  }
  // The single visible capture is taller than the former fixed 320 px phone height.
  await showSurface(page, 'Terminal');
  expect(await page.getByLabel('Codex native output').evaluate((el) => el.clientHeight)).toBeGreaterThan(320);
  await page.screenshot({ path: info.outputPath('console-320.png'), fullPage: true });
});

test('in Parallel, clicking a card heading selects that agent for the terminal only and sends nothing', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop', 'Parallel cards sit side by side in a desktop window.');
  await unlock(page);
  const commands = async () => ((await (await request.get('/api/v1/state', { headers })).json()) as WorkflowState).commands.length;
  const before = await commands();
  await chooseLayout(page, 'Parallel');
  await selectAgent(page, 'Codex');
  await pane(page, 'Claude').getByRole('button', { name: 'Claude', exact: true }).click();
  await expect(pane(page, 'Claude')).toHaveClass(/\bactive\b/); await expect(pane(page, 'Codex')).not.toHaveClass(/\bactive\b/);
  await expect(page.getByRole('button', { name: 'Claude', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await showSurface(page, 'Control');
  await expect(activeControl(page).getByLabel('First agent')).toHaveValue('codex');
  await expect(pane(page, 'Codex').getByLabel('Codex native output')).toBeVisible();
  await expect(activeControl(page)).toHaveCount(1);
  expect(await commands()).toBe(before);
  await unlock(page);
  await expect(page.getByRole('button', { name: 'Side by side' })).toHaveAttribute('aria-pressed', 'true');
});
test('Activity and Control move one row at a time without losing history or the request', async ({ page }) => {
  await unlock(page);
  const activity = page.getByRole('region', { name: 'Activity', exact: true });
  const down = activity.getByRole('button', { name: 'Move Activity down' });
  const up = activity.getByRole('button', { name: 'Move Activity up' });
  const controlUp = activeControl(page).getByRole('button', { name: 'Move Control up' });
  const controlDown = activeControl(page).getByRole('button', { name: 'Move Control down' });
  const order = page.locator('.workbench > * > .control-heading > h2');
  const terminal = page.getByLabel('Codex native output');
  const draft = (await openCard(page, 'Codex')).getByLabel('Instruction for Codex');
  await draft.fill('Keep this draft.');
  const original = await terminal.elementHandle(), writes = mutations(page);
  await expect(order).toHaveText([/^Activity/, /^Agents/, /^Control/]);
  await expect(up).toBeVisible(); await expect(up).toBeDisabled();
  await expect(controlDown).toBeVisible(); await expect(controlDown).toBeDisabled();
  await expect(down).toHaveAccessibleDescription('Move Activity below Agents.');
  await activity.getByRole('button', { name: 'Expand Activity' }).click();
  await activity.locator('details.history > summary').click();
  await down.press('Enter');
  await expect(order).toHaveText([/^Agents/, /^Activity/, /^Control/]);
  await expect(up).toBeEnabled(); await expect(down).toBeFocused();
  await expect(down).toHaveAccessibleDescription('Move Activity below Control.');
  await down.press('Enter');
  await expect(order).toHaveText([/^Agents/, /^Control/, /^Activity/]);
  await expect(down).toBeDisabled();
  await expect(up).toBeFocused();
  await expect(up).toBeInViewport();
  await expect(activity.getByRole('region', { name: 'Command history entries' })).toBeVisible();
  await expect(draft).toHaveValue('Keep this draft.');
  expect(await terminal.evaluate((element, saved) => element === saved, original)).toBe(true);
  await controlDown.click();
  await expect(order).toHaveText([/^Agents/, /^Activity/, /^Control/]);
  await expect(controlDown).toBeDisabled();
  await expect(controlUp).toBeFocused();
  expect(writes).toEqual([]);
  await unlock(page);
  await expect(order).toHaveText([/^Agents/, /^Activity/, /^Control/]);
  await expect(up).toHaveAccessibleDescription('Move Activity above Agents.');
  await up.click();
  await expect(order).toHaveText([/^Activity/, /^Agents/, /^Control/]);
  await expect(down).toBeFocused();
  await expect(activity.getByRole('button', { name: 'Expand Activity' })).toHaveAttribute('aria-expanded', 'false');
  await controlUp.click();
  await expect(order).toHaveText([/^Activity/, /^Control/, /^Agents/]);
  await controlUp.click();
  await expect(order).toHaveText([/^Control/, /^Activity/, /^Agents/]);
  await expect(controlUp).toBeDisabled();
  await expect(controlDown).toBeFocused();
  await down.click();
  await expect(order).toHaveText([/^Control/, /^Agents/, /^Activity/]);
  await expect(down).toBeDisabled();
});
test('Agents collapses independently of Control and keeps the same terminals and request', async ({ page }) => {
  await unlock(page);
  const stage = page.locator('.terminal-stage'), control = activeControl(page);
  const terminal = page.getByLabel('Codex native output');
  await expect(terminal).toBeVisible();
  const original = await terminal.elementHandle(), writes = mutations(page);
  const draft = (await openCard(page, 'Codex')).getByLabel('Instruction for Codex');
  await draft.fill('Keep this request.');
  const ready = await readiness(page);
  const collapse = stage.getByRole('button', { name: 'Collapse Agents' });
  await expect(collapse).toHaveText('Agents ▾'); await collapse.press('Enter');
  await expect(terminal).toBeHidden(); await expect(draft).toBeVisible(); await expect(ready).toHaveCount(0);
  const expandAgents = stage.getByRole('button', { name: 'Expand Agents' });
  await expect(expandAgents).toHaveAttribute('aria-expanded', 'false');
  await expect(expandAgents).toHaveText('Agents ▸'); await expandAgents.click();
  await expect(terminal).toBeVisible();
  await control.getByRole('button', { name: 'Collapse Control' }).click();
  await collapse.click();
  await stage.getByRole('button', { name: 'Stacked' }).click();
  await expect(draft).toBeHidden();
  const first = (await pane(page, 'Codex').boundingBox())!, second = (await pane(page, 'Claude').boundingBox())!;
  expect(second.x).toBe(first.x); expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
  await expect(stage.getByRole('button', { name: 'Stacked' })).toHaveAttribute('aria-pressed', 'true');
  await control.getByRole('button', { name: 'Expand Control' }).click();
  await expect(draft).toHaveValue('Keep this request.');
  expect(await terminal.evaluate((element, saved) => element === saved, original)).toBe(true);
  expect(writes).toEqual([]);
  await unlock(page);
  await expect(stage.getByRole('button', { name: 'Stacked' })).toHaveAttribute('aria-pressed', 'true');
});
test('Control moves above the terminals and toggles without losing the draft or sending anything', async ({ page }, info) => {
  await unlock(page);
  const control = activeControl(page), stage = page.locator('.terminal-stage');
  const up = control.getByRole('button', { name: 'Move Control up', exact: true });
  const down = control.getByRole('button', { name: 'Move Control down', exact: true });
  const placement = control.getByRole('group', { name: 'Control pane placement' });
  const terminal = page.getByLabel('Codex native output');
  await expect(terminal).toBeVisible();
  await expect(placement.getByRole('button')).toHaveCount(4);
  for (const [index, direction] of ['left', 'right', 'up', 'down'].entries()) {
    await expect(placement.getByRole('button').nth(index).locator('svg.' + direction + '[aria-hidden=true]')).toBeVisible();
  }
  for (const [direction, arrow] of [['up', up], ['down', down]] as const) {
    const move = (await page.getByRole('button', { name: `Move Activity ${direction}` }).boundingBox())!;
    const target = (await arrow.boundingBox())!;
    expect(Math.abs(move.x + move.width / 2 - target.x - target.width / 2)).toBeLessThan(2);
  }
  // Once the terminals have taken their space, put the arrows at the bottom edge.
  if (info.project.name === 'desktop') await placement.evaluate(el => el.scrollIntoView({ block: 'end' }));
  for (const [name, help] of [['Move Control up', 'Move Control above Agents.'], ['Move Control down', 'Already at the bottom.'],
    ['Control left', 'Place Control to the left of the Agents panel.'], ['Control right', 'Place Control to the right of the Agents panel.']] as const) {
    const button = placement.getByRole('button', { name, exact: true });
    await expect(button).toHaveAccessibleDescription(new RegExp(help));
    if (info.project.name === 'desktop') {
      await button.hover();
      await expect(placement.getByRole('tooltip').filter({ hasText: help })).toBeInViewport({ ratio: 1 });
    }
  }
  const draft = (await openCard(page, 'Codex')).getByLabel('Instruction for Codex');
  const originalTerminal = await terminal.elementHandle(), originalDraft = await draft.elementHandle();
  const writes = mutations(page);
  await draft.fill('Keep this request.');
  await expect(down).toBeDisabled();
  await up.click();
  await expect(up).toBeFocused();
  const isAbove = async () => { const c = (await control.boundingBox())!; return c.y + c.height <= (await stage.boundingBox())!.y; };
  await expect.poll(isAbove).toBe(true);
  await expect(down).toHaveAccessibleDescription('Move Control below Agents.');
  await page.screenshot({ path: info.outputPath('control-above.png'), scale: 'css', fullPage: true });
  const ready = control.getByLabel('Ready to send', { exact: true });
  const collapse = control.getByRole('button', { name: 'Collapse Control' });
  await expect(collapse).toHaveText('Control ▾'); await collapse.click();
  await expect(down).toHaveAccessibleDescription('Move Control below Agents.');
  await expect(page.locator('#altcli-control')).toBeHidden();
  await expect(terminal).toBeVisible();
  const expandControl = control.getByRole('button', { name: 'Expand Control' });
  await expect(expandControl).toHaveText('Control ▸');
  await expect(expandControl).toHaveAttribute('aria-expanded', 'false');
  await expandControl.click();
  await expect(down).toHaveAccessibleDescription('Move Control below Agents.');
  await expect.poll(isAbove).toBe(true);
  await expect(draft).toHaveValue('Keep this request.');
  await expect(ready).toHaveCount(0);
  await down.click();
  const isBelow = async () => { const s = (await stage.boundingBox())!; return s.y + s.height <= (await control.boundingBox())!.y; };
  await expect.poll(isBelow).toBe(true);
  await collapse.press('Enter');
  await expect(draft).toBeHidden();
  await expect.poll(isBelow).toBe(true);
  await expect(down).toBeDisabled();
  await expandControl.press('Enter');
  await expect(draft).toBeVisible();
  await expect.poll(isBelow).toBe(true);
  await collapse.click();
  await (await openAccess(page)).getByRole('button', { name: 'Back to action' }).click();
  await expect(control).toBeFocused();
  await expect(draft).toHaveValue('Keep this request.');
  await expect(down).toBeDisabled();
  expect(await draft.evaluate((element, original) => element === original, originalDraft)).toBe(true);
  expect(await terminal.evaluate((element, original) => element === original, originalTerminal)).toBe(true);
  expect(writes).toEqual([]);
  await collapse.click();
  await unlock(page);
  await expect(down).toBeDisabled();
  await expect(expandControl).toBeVisible();
  await up.click();
  await expect(expandControl).toBeVisible();
  await expandControl.click();
  await unlock(page);
  await expect(down).toHaveAccessibleDescription('Move Control below Agents.');
  await expect(collapse).toBeVisible();
  await expect.poll(isAbove).toBe(true);
});
test('in Plan the one control pane fits on the left or right and returns to the chosen side after resizing', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'The side placement applies from 1280 CSS pixels.');
  await page.setViewportSize({ width: 1440, height: 900 }); await unlock(page);
  const stage = page.locator('.terminal-stage'), control = page.getByRole('region', { name: 'Control', exact: true });
  const placement = page.getByRole('group', { name: 'Control pane placement' });
  const plan = () => page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await expect(placement).toBeVisible(); await plan();
  const left = placement.getByRole('button', { name: 'Control left', exact: true });
  const right = placement.getByRole('button', { name: 'Control right', exact: true });
  const up = placement.getByRole('button', { name: 'Move Control up' });
  const down = placement.getByRole('button', { name: 'Move Control down' });
  const activityUp = page.getByRole('button', { name: 'Move Activity up' });
  const activityDown = page.getByRole('button', { name: 'Move Activity down' });
  const heading = control.getByRole('heading', { name: 'Control', exact: true });
  const side = async () => {
    const s = (await stage.boundingBox())!, c = (await control.boundingBox())!;
    if (c.y >= s.y + s.height || s.y >= c.y + c.height) return 'stacked';
    return c.x >= s.x + s.width ? 'right' : s.x >= c.x + c.width ? 'left' : 'overlap';
  };
  const draft = control.getByLabel('Task brief');
  await draft.fill('Keep this draft.');
  for (const [button, position] of [[right, 'right'], [left, 'left']] as const) {
    await button.click(); await expect.poll(side).toBe(position);
    await expect(button).toBeDisabled();
    await expect(button).toHaveAccessibleDescription(`Control is already to the ${position} of Agents.`);
    await expect(position === 'right' ? left : right).toBeFocused();
    await expect(heading).toHaveText('Control'); await expect(heading.getByRole('button')).toHaveCount(0);
    await expect(activityUp).toBeDisabled();
    await expect(up).toBeEnabled(); await expect(down).toBeEnabled();
    await expect(down).toHaveAccessibleDescription('Move Control below Agents.');
    await down.click();
    await expect.poll(side).toBe('stacked');
    await expect(page.locator('.activity-panel + .terminal-stage + .control-pane')).toBeVisible();
    await expect(down).toBeDisabled();

    await button.click();
    await activityDown.click();
    await expect.poll(side).toBe(position);
    await expect(activityDown).toBeDisabled();
    await expect(up).toBeEnabled(); await expect(down).toBeEnabled();
    await expect(up).toHaveAccessibleDescription('Move Control above Agents.');
    await up.click();
    await expect.poll(side).toBe('stacked');
    await expect(page.locator('.control-pane + .terminal-stage + .activity-panel')).toBeVisible();
    await expect(up).toBeDisabled();

    await button.click();
    await activityUp.click();
    await expect(page.locator('.workbench > .activity-panel:first-child')).toBeVisible();
    await expect.poll(side).toBe(position);
    await expect(draft).toHaveValue('Keep this draft.');
  }
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await expect(control).toHaveCount(1);
  await unlock(page); await plan();
  await expect(left).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(side).toBe('left');
  const width = (await stage.boundingBox())!.width;
  await expect(left).toBeDisabled();
  await up.click();
  await expect.poll(side).toBe('stacked');
  await control.getByRole('button', { name: 'Collapse Control' }).click();
  await expect.poll(async () => (await stage.boundingBox())!.width).toBeGreaterThan(width);
  await expect(control.getByRole('button', { name: 'Expand Control' })).toBeVisible();
  await expect.poll(async () => (await control.boundingBox())!.y < (await stage.boundingBox())!.y).toBe(true);
  await expect(down).toHaveAccessibleDescription('Move Control below Agents.');
  await right.click(); await expect.poll(side).toBe('right');
  await expect(draft).toBeVisible(); await expect(heading.getByRole('button')).toHaveCount(0);
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(left).toBeDisabled(); await expect(right).toBeDisabled();
  await expect(left).toHaveAccessibleDescription(/left of the Agents panel.*1280 pixels/);
  await expect(right).toHaveAccessibleDescription(/right of the Agents panel.*1280 pixels/);
  await expect(down).toBeDisabled();
  await expect.poll(async () => (await control.boundingBox())!.y >= (await stage.boundingBox())!.y + (await stage.boundingBox())!.height).toBe(true);
  await control.getByRole('button', { name: 'Collapse Control' }).click();
  await expect(draft).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(side).toBe('right');
  await expect(right).toBeDisabled(); await expect(left).toBeEnabled();
  await expect(draft).toBeVisible(); await expect(heading.getByRole('button')).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('altcli.controlPlacement', 'side'));
  await unlock(page);
  await expect(right).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(side).toBe('right');
});
test('in Plan on phones the one control pane opens as a bottom drawer and returns focus to its toggle', async ({ page }, info) => {
  test.skip(info.project.name !== 'iphone', 'The drawer placement applies at phone widths.');
  await unlock(page);
  await expect(page.getByRole('button', { name: 'Open control drawer', exact: true })).toBeVisible();
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  const control = page.getByRole('region', { name: 'Control', exact: true });
  await page.getByRole('button', { name: 'Open control drawer', exact: true }).click();
  await expect(control).toBeFocused();
  expect(await control.evaluate((el) => getComputedStyle(el).position)).toBe('fixed');
  await expect(control.getByRole('heading', { name: 'Control', exact: true })).toBeInViewport();
  await expect(control.getByRole('button', { name: 'Collapse Control' })).toHaveCount(0);
  for (const direction of ['up', 'down']) {
    const button = control.getByRole('button', { name: `Move Control ${direction}` });
    await expect(button).toBeVisible(); await expect(button).toBeDisabled();
  }
  await expect(control).toHaveCount(1); await expect(page.getByRole('textbox', { name: 'Task brief' })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Open control drawer', exact: true })).toBeFocused();
  expect(await control.evaluate((el) => getComputedStyle(el).position)).not.toBe('fixed');
  await control.getByRole('button', { name: 'Collapse Control' }).click();
  await expect(control.getByLabel('Task brief')).toBeHidden();
  await page.getByRole('button', { name: 'Open control drawer', exact: true }).click();
  await expect(control).toBeFocused();
  await expect(control.getByLabel('Task brief')).toBeVisible();
  await control.getByRole('button', { name: 'Close drawer', exact: true }).click();
  await expect(control).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open control drawer', exact: true })).toBeFocused();
});
test('Plan drawer can open Control access without covering Start Plan', async ({ page }, info) => {
  test.skip(info.project.name !== 'iphone', 'The drawer applies at phone widths.');
  await unlock(page);
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await page.getByRole('button', { name: 'Open control drawer', exact: true }).click();
  const control = page.getByRole('region', { name: 'Control', exact: true });
  await control.getByLabel('Task brief').fill('Plan the drawer flow.');
  await control.getByRole('button', { name: /^Access · / }).click();
  expect(await control.evaluate((el) => getComputedStyle(el).position)).not.toBe('fixed');
  const access = page.getByRole('region', { name: 'Control access', exact: true });
  await expect(access.getByRole('checkbox')).toHaveCount(0);
  await expect(control.getByLabel('Ready for planning', { exact: true })).toHaveCount(0);
  await access.getByRole('button', { name: 'Back to action', exact: true }).click();
  await expect(control).toBeFocused();await expect(control.getByRole('button', { name: 'Start Plan', exact: true })).toBeEnabled();
});

test('console layers keep space for output and navigation preserves server state', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Fixture group', members: ['codex', 'claude'] });
  const detail = 'The matching CLI turn finished. Background work and handoff readiness are checked separately.';
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), state: WorkflowState = await response.json();
    state.activities = ['codex', 'claude'].map(agentId => ({ agentId, state: 'idle', updatedAt: '2026-01-01T00:00:00Z', detail }));
    await route.fulfill({ response, json: state });
  });
  await openGroup(page, group);
  const state = async () => (await (await request.get('/api/v1/state', { headers })).json()) as WorkflowState;
  const before = await state(), writes = mutations(page);
  const terminal = pane(page, 'Codex').locator('.xterm-mount');
  await expect(terminal).toBeVisible(); await page.evaluate(() => document.fonts.ready);
  const phase = page.getByRole('group', { name: 'Phase' });
  await expect(page.getByRole('button', { name: 'Expand Activity' })).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: 'Collapse Agents' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: 'Collapse Control' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: 'Stacked' })).toHaveAttribute('aria-pressed', 'true');
  const top = (await pane(page, 'Codex').boundingBox())!, bottom = (await pane(page, 'Claude').boundingBox())!;
  expect(bottom.x).toBe(top.x); expect(bottom.y).toBeGreaterThanOrEqual(top.y + top.height);
  await chooseLayout(page, 'Parallel');
  for (const width of info.project.name === 'desktop' ? [1440, 900] : [390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const shot = async (name: string) => {
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`${width}-${name}.png`) });
    };
    const stage = page.locator('.terminal-stage');
    const layout = stage.getByRole('group', { name: 'Pane layout' });
    const focus = layout.getByRole('button', { name: 'Focus mode', exact: true });
    const side = layout.getByRole('button', { name: 'Side by side', exact: true });
    const stacked = layout.getByRole('button', { name: 'Stacked', exact: true });
    const swap = layout.getByRole('button', { name: 'Swap agents', exact: true });
    await expect(page.locator('.context-bar .pane-layout')).toHaveCount(0);
    await expect(focus.locator('rect')).toHaveCount(1);
    await expect(side.locator('rect')).toHaveCount(2); await expect(stacked.locator('rect')).toHaveCount(2);
    await expect(focus).toHaveAccessibleDescription(/Show one agent/);
    await expect(width < 761 ? stacked : side).toHaveAttribute('aria-pressed', 'true');
    if (width < 761) await expect(side).toBeDisabled();
    for (const bar of [stage, activeControl(page)]) {
      const header = bar.locator('.control-heading'), frame = (await header.boundingBox())!;
      const heading = (await header.locator('h2').boundingBox())!;
      const toggle = (await header.locator('.settings-toggle').boundingBox())!;
      const icons = (await header.getByRole('group').boundingBox())!;
      expect(toggle.x).toBeGreaterThan(heading.x + heading.width);
      expect(Math.abs(heading.y + heading.height / 2 - toggle.y - toggle.height / 2)).toBeLessThan(4);
      if (width >= 761) {
        expect(Math.abs(heading.y - icons.y)).toBeLessThan(4);
        expect(icons.x - toggle.x - toggle.width).toBeGreaterThan(16);
      } else if (icons.y > toggle.y + toggle.height / 2) {
        expect(icons.y).toBeGreaterThanOrEqual(toggle.y + toggle.height);
      }
      expect(Math.abs(frame.x + frame.width - icons.x - icons.width)).toBeLessThan(2);
    }
    await expect(page.locator('.stage-target')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Agent', exact: true })).toHaveCount(0);
    await expect(page.locator('.settings-facts:visible')).toHaveCount(0);
    await expect(pane(page, 'Codex')).not.toContainText(detail);
    const activity = pane(page, 'Codex').getByRole('button', { name: 'idle', exact: true });
    await expect(activity).toBeVisible();
    const clear = pane(page, 'Codex').getByRole('button', { name: 'Clear context…' });
    if (width === 1440) {
      // Same two-agent mock fixture, fonts and viewport; baseline output y=305.33, heading height=44.05.
      expect((await terminal.boundingBox())!.y).toBeLessThanOrEqual(305.33 - 44.05);
      const entry = (await activeControl(page).getByRole('button', { name: /^Access · / }).boundingBox())!;
      const settings = (await activeControl(page).getByRole('button', { name: 'Run settings' }).boundingBox())!;
      expect(Math.abs(settings.y - entry.y)).toBeLessThan(4);
      expect(entry.x + entry.width).toBeLessThanOrEqual(settings.x);
      const first = (await pane(page, 'Codex').boundingBox())!, second = (await pane(page, 'Claude').boundingBox())!;
      expect(second.y).toBe(first.y); expect(second.x).toBeGreaterThanOrEqual(first.x + first.width);
    }
    // Layout controls stay with the terminal toolbar. The phase belongs to the worktree request.
    const phaseBox = (await phase.boundingBox())!, controlBox = (await activeControl(page).boundingBox())!;
    expect(phaseBox.x).toBeGreaterThanOrEqual(controlBox.x);
    expect(phaseBox.x + phaseBox.width).toBeLessThanOrEqual(controlBox.x + controlBox.width);
    expect(phaseBox.y).toBeGreaterThan((await terminal.boundingBox())!.y);
    if (width < 761) {
      const box = (await clear.boundingBox())!; expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
      for (const button of [focus, side, stacked, swap]) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await shot('terminal');
    await activity.click();
    const agents = page.getByRole('region', { name: 'Agents in this checkout' });
    await expect(agents).toContainText('Fixture group'); await expect(agents.locator('#agent-detail-codex')).toBeFocused();
    await expect(agents.locator('#agent-detail-codex')).toContainText(detail); await expect(agents).toContainText('Not driven by the controller');
    await agents.getByRole('button', { name: 'Close' }).click(); await expect(activity).toBeFocused();
    await editSettings(page);
    const help = (await (await worktreeDetails(page)).boundingBox())!;
    expect(help.x + help.width).toBeLessThanOrEqual(width);
    await page.getByRole('status', { name: 'Worktree details' }).click();
    await expect(page.getByRole('region', { name: 'Worktree details' })).toHaveCount(0);
    await expect(page.locator('.settings-facts:visible')).toBeVisible();
    const editor = page.getByRole('region', { name: 'Run settings', exact: true });
    await editor.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(editor).toBeHidden();
    const entry = page.locator('#run-settings-entry');
    await expect(entry).toBeFocused(); await expect(entry).toHaveAttribute('aria-expanded', 'false');
    await layout.scrollIntoViewIfNeeded();
    for (const option of [focus, side, stacked, swap]) {
      await expect(option).toBeInViewport({ ratio: 1 });
      expect(await option.evaluate(el => {
        const { left, right, top, height } = el.getBoundingClientRect();
        return [left + 2, right - 2].every(x => el.contains(document.elementFromPoint(x, top + height / 2)));
      })).toBe(true);
    }
    await focus.press('Enter');
    await expect(focus).toHaveAttribute('aria-pressed', 'true');
    await expect(stage.locator('article.pane:visible')).toHaveCount(1);
    await expect(layout.getByRole('tooltip').filter({ hasText: 'Show one agent' })).toBeInViewport({ ratio: 1 });
    await chooseLayout(page, 'Parallel');
    await openCard(page, 'Claude'); const card = await openCard(page, 'Codex');
    await expect(layout).toBeVisible(); await expect(page.getByRole('button', { name: 'Show Codex terminal' })).toHaveCount(0);
    await shot('control'); await card.getByLabel('Instruction for Codex').fill('Review the current changes');
    await shot('blocked'); await card.getByLabel('Instruction for Codex').fill('');
    await showSurface(page, 'Terminal'); await phase.getByRole('button', { name: 'Plan & Implement', exact: true }).click();
    const drawer = page.getByRole('button', { name: 'Open control drawer' });
    if (width < 761) await drawer.click();
    await expect(page.getByRole('button', { name: 'Start Plan', exact: true })).toBeVisible(); await shot('plan');
    if (width < 761) { await page.getByRole('button', { name: 'Close drawer' }).click(); await expect(drawer).toBeFocused(); }
    await phase.getByRole('button', { name: 'Implement', exact: true }).click();
  }
  expect(writes).toEqual([]);
  const after = await state(); expect(after.runs).toEqual(before.runs); expect(after.commands).toEqual(before.commands);
  expect(after.manualSessions).toEqual(before.manualSessions);
});

test('snapshot-only workspace pane keeps its reset and capture time', async ({ page }) => {
  await page.route('**/api/v1/config', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), terminalEnabled: false } });
  });
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), state: WorkflowState = await response.json();
    state.sessions.find(agent => agent.id === 'claude')!.agentType = 'other';
    await route.fulfill({ response, json: state });
  });
  await unlock(page);
  const card = pane(page, 'Codex');
  await expect(card.locator('.pane-header')).toContainText('Captured');
  await expect(pane(page, 'Claude').locator('.clear-context')).toHaveCount(0);
  await expect(card.locator('.xterm-mount')).toHaveCount(0);
  await expect(card.getByRole('button', { name: /Display mode|Terminal mode/ })).toHaveCount(0);
  await expect(card.getByRole('tablist')).toHaveCount(0);
  await showSurface(page, 'Control'); await expect(activeControl(page)).toBeVisible();
  await expect(card.getByLabel('Codex output')).toBeVisible();
  const clear = card.getByRole('button', { name: 'Clear context…' }); await expect(clear).toHaveCount(1);
  await clear.click(); const confirm = card.getByRole('region', { name: 'Clear context for Codex' });
  await expect(confirm).toContainText('/clear'); await confirm.getByRole('button', { name: 'Cancel' }).click(); await expect(clear).toBeFocused();
});

test('a checkout keeps its run and recovery when its live agents disappear', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Owned checkout', members: ['codex', 'claude'] });
  const command = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'instruction', text: 'Preserve this run.',
    confirmReady: true, pairId: group.id, stage: { branch: 'main', head: 'a'.repeat(40) } });
  await unlock(page);
  const run = page.getByRole('group', { name: 'Controller run' }); await expect(run).toBeVisible();
  const writes = mutations(page);
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), state: WorkflowState = await response.json();
    state.sessions = state.sessions.filter(agent => agent.repository !== '/demo/project');
    await route.fulfill({ response, json: state });
  });
  await expect(page.getByRole('heading', { name: 'No eligible agents here yet' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Move Activity up' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Move Activity down' })).toBeDisabled();
  await expect(page.locator('.context-bar').getByRole('button', { name: /^Control access · system/ })).toBeVisible();
  await page.getByRole('button', { name: 'Expand Activity' }).click();
  const details = page.getByRole('region', { name: 'Who controls the agents' });
  await expect(details).toBeVisible(); await expect(details).toContainText('Preserve this run.');
  const access = await openAccess(page);
  await expect(details).toBeVisible();
  await expect(access.getByRole('button', { name: 'Take control…' })).toBeEnabled();
  const state: WorkflowState = await (await request.get('/api/v1/state', { headers })).json();
  expect(state.runs.find(run => run.currentCommandId === command.id)?.status).toBe('running');
  expect(writes).toEqual([]);
});

test('long agent and branch names stay within the phone viewport and the full branch warning wraps', async ({ page }, info) => {
  test.skip(info.project.name !== 'iphone', 'Coarse-pointer phone layout');
  const name = 'Codex-' + 'LongName'.repeat(12), branch = 'task/' + 'long-branch-'.repeat(10) + 'tip';
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), state: WorkflowState = await response.json();
    const codex = state.sessions.find(agent => agent.id === 'codex')!; codex.label = name;
    await route.fulfill({ response, json: state });
  });
  await page.route('**/api/v1/workspaces', async route => {
    const response = await route.fetch(), discovery: WorkspaceDiscovery = await response.json();
    const git = discovery.workspaces.find(workspace => workspace.worktree.root === '/demo/project')!.git!;
    git.branch = branch;
    await route.fulfill({ response, json: discovery });
  });
  await unlock(page);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    const warning = page.locator('.checkout-alerts .notice').filter({ hasText: branch });
    await expect(warning).toContainText(branch); await expect(page.locator('.context-bar').getByRole('button', { name: 'Recheck', exact: true })).toBeVisible();
    await expect(pane(page, name).getByRole('button', { name, exact: true })).toBeVisible();
    for (const surface of ['Terminal', 'Control'] as const) {
      await showSurface(page, surface);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      expect(await warning.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  }
});

test('a failed discovery offers a direct recheck with no selected checkout', async ({ page }) => {
  let reads = 0;
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), state: WorkflowState = await response.json();
    await route.fulfill({ response, json: { ...state, sessions: [], runs: [], manualSessions: [] } });
  });
  await page.route('**/api/v1/workspaces', async route => {
    reads++;
    await route.fulfill({ status: 503, json: { error: { message: 'Discovery unavailable' } } });
  });
  await unlock(page);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'Discovery unavailable' });
  await expect(alert).toBeVisible();
  const previous = reads, writes = mutations(page);
  const recheck = page.getByRole('button', { name: 'Recheck', exact: true });
  await expect(recheck).toHaveAccessibleDescription(/Discovery unavailable/);
  await recheck.click();
  await expect.poll(() => reads).toBeGreaterThan(previous); expect(writes).toEqual([]);
});

test('color theme options preview and apply every palette, including keyboard selection', async ({ page }) => {
  await unlock(page);
  const group = await openThemePicker(page);
  const root = page.locator('html');
  await expect(root).not.toHaveAttribute('data-theme', /.+/);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(16, 23, 25)');
  await expect(group.getByRole('radio')).toHaveCount(12);
  const light = group.getByRole('group', { name: 'Light themes', exact: true });
  const dark = group.getByRole('group', { name: 'Dark themes', exact: true });
  await expect(light.getByRole('radio')).toHaveCount(4);
  await expect(dark.getByRole('radio')).toHaveCount(8);
  const classic = group.getByRole('radio', { name: 'AltCLI Classic', exact: true });
  await expect(classic).toBeChecked();
  await classic.focus();
  await classic.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(classic).toBeFocused();
  await expect(classic).toHaveCSS('outline-style', 'solid');
  await classic.press('ArrowLeft');
  await expect(light.getByRole('radio', { name: 'Solarized Light', exact: true })).toBeChecked();
  await expect(group.getByRole('radio', { checked: true })).toHaveCount(1);
  const rgb = (hex: string) => 'rgb(' + hex.slice(1).match(/../g)!.map(part => parseInt(part, 16)).join(', ') + ')';
  for (const theme of THEMES) {
    const schemeGroup = theme.scheme === 'light' ? light : dark;
    const radio = schemeGroup.getByRole('radio', { name: theme.label, exact: true });
    const swatches = schemeGroup.locator('label').filter({ hasText: theme.label }).locator('.theme-swatches i');
    await expect(swatches.first()).toHaveCSS('background-color', rgb(theme.colors.bg));
    await radio.check();
    await expect(radio).toBeChecked();
    if (theme.id === 'altcli-classic') await expect(root).not.toHaveAttribute('data-theme', /.+/);
    else await expect(root).toHaveAttribute('data-theme', theme.id);
    await expect(root).toHaveCSS('color-scheme', theme.scheme);
    await expect(page.locator('body')).toHaveCSS('background-color', rgb(theme.colors.bg));
    await expect(page.locator('.wordmark .brand-mark')).toHaveCSS('background-color', rgb(theme.colors.accent));
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', theme.colors.bg);
    // One single-choice group: every radio follows the page theme, so unchecked ones look alike.
    expect(await group.getByRole('radio').evaluateAll(radios => radios.map(r => [getComputedStyle(r).colorScheme, getComputedStyle(r).accentColor])))
      .toEqual(THEMES.map(() => [theme.scheme, rgb(theme.colors.accent)]));
  }
  await classic.check();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('color theme persists through reload, Lock and the Helper route and syncs a locked tab', async ({ page, context, browser, baseURL }) => {
  const other = await context.newPage();
  await other.goto('/global-ai');
  await expect(other.getByLabel('Host access token')).toBeVisible();
  await unlock(page);
  const group = await openThemePicker(page);
  const light = group.getByRole('radio', { name: 'AltCLI Light', exact: true });
  await light.check();
  await expect(other.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(other.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#ffffff');
  expect(await page.evaluate(() => localStorage.getItem('altcli.theme'))).toBe('altcli-light');
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await expect(page.locator('.unlock-card')).toHaveCSS('background-color', 'rgb(246, 248, 250)');
  await page.reload();
  await expect(page.locator('.unlock-card')).toHaveCSS('background-color', 'rgb(246, 248, 250)');
  await page.getByLabel('Host access token').fill('a'.repeat(64));
  await page.getByRole('button', { name: 'Open console' }).click();
  await openThemePicker(page);
  await expect(light).toBeChecked();
  await other.evaluate(() => localStorage.setItem('altcli.paneLayout', 'focus'));
  await expect(light).toBeChecked();
  const fresh = await browser.newContext({ baseURL });
  try {
    const separate = await fresh.newPage(); await separate.goto('/');
    await expect(separate.locator('body')).toHaveCSS('background-color', 'rgb(16, 23, 25)');
  } finally { await fresh.close(); }
  await other.evaluate(() => localStorage.removeItem('altcli.theme'));
  await expect(group.getByRole('radio', { name: 'AltCLI Classic' })).toBeChecked();
});

test('saved theme colors are available before hydration on the unlock screen', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('altcli.theme', 'altcli-light'));
  await page.route('**/_next/static/**/*.js', route => route.abort());
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'altcli-light');
  expect(await page.locator('html').evaluate(el => getComputedStyle(el).getPropertyValue('--bg').trim())).toBe('#ffffff');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.unroute('**/_next/static/**/*.js');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && /hydrat|didn.t match/i.test(message.text())) errors.push(message.text()); });
  await page.reload();
  await expect(page.locator('.unlock-card')).toHaveCSS('background-color', 'rgb(246, 248, 250)');
  await page.getByLabel('Host access token').fill('a'.repeat(64));
  await page.getByRole('button', { name: 'Open console' }).click();
  await expect((await openThemePicker(page)).getByRole('radio', { name: 'AltCLI Light' })).toBeChecked();
  expect(errors).toEqual([]);
});

for (const blocked of [false, true]) test(`color theme handles ${blocked ? 'unavailable' : 'unknown'} stored preferences`, async ({ page }) => {
  await page.addInitScript(deny => {
    if (deny) Object.defineProperty(window, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
    else localStorage.setItem('altcli.theme', 'bogus');
  }, blocked);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await unlock(page);
  const group = await openThemePicker(page);
  await expect(group.getByRole('radio', { name: 'AltCLI Classic' })).toBeChecked();
  if (!blocked) expect(await page.evaluate(() => localStorage.getItem('altcli.theme'))).toBe('bogus');
  await group.getByRole('radio', { name: 'Nord', exact: true }).check();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(46, 52, 64)');
  expect(errors).toEqual([]);
});

test('one recipient editor precedes the input and consent at every Control breakpoint', async ({ page, request }, info) => {
  const group = await post(request, 'groups', { name: 'Control order', members: ['codex', 'claude'] });
  await openGroup(page, group);
  const writes = mutations(page);
  const control = activeControl(page);
  for (const width of info.project.name === 'desktop' ? [1440, 1280, 1279, 900, 761] : [760, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await showSurface(page, 'Control');
    for (const name of ['Discuss', 'Plan & Implement', 'Implement']) {
      const phase = control.getByRole('group', { name: 'Phase' });
      await phase.getByRole('button', { name, exact: true }).click();
      const members = control.locator('.ask-agents');
      await expect(members).toHaveCount(1);
      await expect(members.getByRole('checkbox')).toHaveCount(2);
      await expect(control.locator('textarea').first()).toBeVisible();
      const layout = await control.evaluate(panel => {
        const boxes = ['[aria-label="Phase"]', '.ask-agents', 'textarea', '[aria-label^="Readiness for"]', 'button.primary']
          .map(selector => panel.querySelector(selector)!.getBoundingClientRect());
        return {
          ordered: boxes.every((box, i) => i === 0 || boxes[i - 1]!.bottom <= box.top + 1 ||
            (i === 1 && boxes[0]!.right <= box.left && box.top < boxes[0]!.bottom)),
          overflow: document.documentElement.scrollWidth - innerWidth,
          small: Array.from(panel.querySelectorAll('button, label, small, .badge, .fine, .run-facts')).filter(el =>
            el.getClientRects().length && parseFloat(getComputedStyle(el).fontSize) < 12).map(el => el.textContent?.slice(0, 30)),
          short: matchMedia('(pointer:coarse)').matches ? Array.from(panel.querySelectorAll('.ask-agents label, .follow-up label, [aria-label="Phase"] button, button.primary'))
            .filter(el => el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44).map(el => el.textContent) : [],
        };
      });
      expect(layout, name + ' at ' + width).toEqual({ ordered: true, overflow: 0, small: [], short: [] });
    }
    if (width === 390) {
      const header = page.locator('.topbar');
      expect((await header.boundingBox())!.height).toBeLessThan(65);
    }
  }
  expect(writes).toEqual([]);
});

test('a routine host observation does not move the primary action', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Stable controls', members: ['codex', 'claude'] });
  await openGroup(page, group);
  const start = activeControl(page).locator('button.primary');
  await start.scrollIntoViewIfNeeded();
  const location = await start.boundingBox();
  let active = true;
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch();
    const state = await response.json();
    if (active) state.backgroundActivity = { diagnosis: 'active', executing: false };
    await route.fulfill({ json: state });
  });
  const activity = page.getByRole('status', { name: 'Command activity' });
  await expect(activity).toContainText('Background diagnosis in progress');
  expect(await start.boundingBox()).toEqual(location);
  active = false;
  await expect(activity).not.toContainText('Background diagnosis in progress');
  expect(await start.boundingBox()).toEqual(location);
});

test('worktree tour preserves one console and keeps navigation read-only', async ({ page, request }) => {
  const group = await post(request, 'groups', { name: 'Tour', members: ['codex','claude'] });
  await openGroup(page, group);
  const writes = mutations(page);
  const tabs = page.getByRole('navigation', { name: 'Sections', exact: true });
  const control = activeControl(page);
  await expect(control).toBeVisible();
  await captureViews(page, 'idle');
  await control.getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await captureViews(page, 'plan');
  await tabs.getByRole('button', { name: 'Projects' }).click();
  await captureViews(page, 'projects');
  await page.getByRole('button', { name: /^Attention ·/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Attention', exact: true })).toBeVisible();
  await captureViews(page, 'attention');
  await page.getByRole('navigation', { name: 'Agent kinds' }).getByRole('button', { name: 'Helper' }).click();
  await captureViews(page, 'helper');
  await tabs.getByRole('button', { name: 'Settings' }).click();
  await captureViews(page, 'settings');
  await tabs.getByRole('button', { name: 'Console', exact: true }).click();
  await control.getByRole('button', { name: 'Edit saved group' }).click();
  await expect(page.getByRole('tab', { name: 'Agents', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: 'Workspace project', exact: true }).getByLabel('Workspace group members')).toContainText('Codex');
  expect(writes).toEqual([]);
});
