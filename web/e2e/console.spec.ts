import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { THEMES } from '../src/client/themes';
import type { WorkflowState, HookEvent, WorkspaceDiscovery } from '../src/contracts/workflow';
import { captureViews, chooseAfter, openThemePicker, selectAgent, checkoutAgents, worktreeDetails, recheckConsole, observationTransport, chooseWorktree, chooseLayout, expandAgents, expandWorktree, editSettings, expand, expandActivity, openCard, pane, readiness, openAccess, takeControl, showSurface, backToControl, resetPreferences, whilePending } from './ui';
const TOKEN = 'a'.repeat(64);
const headers = { Authorization: `Bearer ${TOKEN}` };
test.describe.configure({ mode: 'serial' });
async function state(request: APIRequestContext): Promise<WorkflowState> {
  const response = await request.get('/api/v1/state', { headers }); expect(response.ok()).toBe(true); return response.json();
}
/** The simulated main checkout's branch and commit, which every Stage relay start confirms. */
const MAIN = { branch: 'main', head: 'a'.repeat(40) };
async function post(request: APIRequestContext, path: string, data: object) {
  // Stage relay runs as the main checkout's two-member group unless a test names another pair.
  const body = path === 'commands' ? { stage: MAIN, ...data, pairId: (data as { pairId?: string }).pairId ?? (await state(request)).groups.find((g) => g.cwd === '/demo/project')!.id } : data;
  const response = await request.post(`/api/v1/${path}`, { headers, data: body }); expect(response.ok()).toBe(true); return response.json();
}
/** Plain Send on an agent's current group: the only way to start work on a task branch such as /demo/other without branch setup. */
async function instruct(request: APIRequestContext, agentId: string, text: string, requestId: string = crypto.randomUUID()) {
  const current = await state(request); const group = current.groups.find((g) => g.members.includes(agentId))!;
  return post(request, 'instructions', { requestId, groupId: group.id, groupRevision: group.revision, agentId, policy: group.members.length === 1 ? 'solo' : 'peer', text, confirmReady: true,
    registrations: Object.fromEntries(group.members.map((id) => [id, current.sessions.find((s) => s.id === id)!.registrationId])) });
}
async function unlock(page: Page, token = TOKEN, useFallback = true) {
  await page.goto('/'); await page.getByLabel('Host access token').fill(token); await page.getByRole('button', { name: 'Open console' }).click();
  // This suite preserves the frozen staging behavior, now offered as Stage relay on the simulated main checkout.
  if (token === TOKEN) {
    await expect(page.getByRole('heading', { name: /Agent console|Projects and agents/, exact: true })).toBeVisible();
    // The heading renders before the first state response selects a view.
    await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { pressed: true })).toHaveCount(1);
    if (useFallback && await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true }).getAttribute('aria-pressed') === 'true') {
      // On main the shared Control pane offers Stage relay. Discovery can arrive after the first state.
      await showSurface(page, 'Control'); await expect(page.getByRole('button', { name: /^Stage-relay review by / }).first()).toBeVisible();
    }
  }
}
async function openTab(page: Page, name: 'Console' | 'Projects' | 'Agents' | 'Settings') { await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name, exact: true }).click(); }
async function openHistory(page: Page) {
  await expandActivity(page);
  await expand(page, 'Command history');
}
async function editWorkspace(page: Page, name: string) {
  await page.getByRole('button', { name: `Project ${name}`, exact: true }).click();
  await expandWorktree(page, name); await page.getByRole('button', { name: `Open ${name}`, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent console', exact: true })).toBeVisible();
  await openTab(page, 'Projects'); await expandAgents(page, name);
}
const workspace = (page: Page, name: string) => page.getByRole('region', { name: `Workspace ${name}`, exact: true });
async function complete(request: APIRequestContext, commandId: string, outcome = 'accept_and_improve', reason?: string) {
  const current = await state(request); const execution = current.executions.find((e) => e.commandId === commandId)!;
  const session = current.sessions.find((s) => s.id === execution.agentId)!;
  const event = { source: session.agentType, paneId: session.identity.paneId, socketPath: session.identity.socketPath, identity: session.identity,
    prompt: execution.wireText, sessionId: `test-${session.id}`, sourceTurnId: `turn-${commandId}`, commandId, settled: true, backgroundState: 'clear', outcome, ...(reason ? { reason } : {}) };
  if (session.agentType === 'claude') await post(request, 'events', { ...event, event: 'turn_started' });
  return post(request, 'events', { ...event, event: 'turn_complete' });
}
test.beforeEach(async ({ request }) => {
  await resetPreferences(request);
  // Reset through supported API operations only. These are normalized evidence fixtures, not real CLI payloads.
  const current = await state(request);
  for (const run of current.runs.filter((r) => ['running', 'waiting', 'paused'].includes(r.status))) await post(request, 'runs', { runId: run.id, action: 'takeover', confirmReady: true });
  for (const repository of [...new Set(current.sessions.map((session) => session.repository))]) await post(request, 'workspaces/reset', { repository, confirmReady: true });
  await post(request, 'sessions', { paneId: '%0', label: 'Codex' });
  const { session } = await post(request, 'sessions', { paneId: '%1', label: 'Claude' });
  expect((await request.patch('/api/v1/sessions/claude', { headers, data: { label: 'Claude Code', expectedLabel: 'Claude', expectedRegistrationId: session.registrationId } })).ok()).toBe(true);
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });
test('command activity follows a Stage relay from click through delivery to completion across tabs', async ({ page, request }) => {
  await unlock(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/commands', async route => { await gate; await route.continue(); });
  const activity = page.getByRole('status', { name: 'Command activity', exact: true });
  const start = page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true });
  try {
    await start.click();
    await expect(start).toHaveAttribute('aria-busy', 'true');
    await expect(activity).toContainText('Stage-relay review by Codex');
    await openTab(page, 'Settings');
    await expect(activity).toBeInViewport();
  } finally { release(); }
  await expect(activity).toContainText('Stage relay in progress');
  await expect(activity).not.toContainText('Stage-relay review by Codex');
  const run = (await state(request)).runs.find(r => r.status === 'running' && r.repository === '/demo/project')!;
  await complete(request, run.currentCommandId, 'accept_without_improvement');
  await expect(activity).not.toContainText('Stage relay');
});

test('agent shortcuts reveal the matching Projects row and open the matching Console pane across checkouts', async ({ page }, info) => {
  await unlock(page, TOKEN, false);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(r.url()); });
  await openTab(page, 'Projects');
  await expandAgents(page, 'project');
  await page.getByRole('tab', { name: 'Branch', exact: true }).click();
  await page.getByRole('button', { name: 'Project other', exact: true }).click();
  await openTab(page, 'Console');
  await chooseLayout(page, 'Focus');
  await selectAgent(page, 'Claude Code');
  await showSurface(page, 'Control');
  const claude = pane(page, 'Claude Code');
  const toolbar = claude.locator('.terminal-tool-buttons');
  const settings = toolbar.getByRole('button', { name: 'Agent settings for Claude Code' });
  await expect(settings.locator('svg.settings[aria-hidden=true]')).toBeVisible();
  const clear = toolbar.getByRole('button', { name: 'Clear context…', exact: true });
  await expect.poll(async () => (await settings.boundingBox())!.y - (await clear.boundingBox())!.y).toBe(0);
  await expect(settings).toHaveAccessibleDescription(/Projects → Worktree → Agents/);
  if (info.project.name === 'desktop') {
    await settings.hover(); await expect(claude.getByRole('tooltip').filter({ hasText: /settings in Projects/ })).toBeInViewport({ ratio: 1 });
  }
  await settings.click();
  const row = workspace(page, 'project').getByRole('row').filter({ has: page.getByLabel('Include Claude Code') });
  await expect(row).toBeFocused();
  await expect(page.getByRole('tab', { name: 'Agents', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Project other', exact: true }).click();
  await expandAgents(page, 'other');
  await workspace(page, 'other').getByRole('button', { name: 'Show demo in Console' }).click();
  await expect(pane(page, 'demo')).toBeFocused();
  await openTab(page, 'Projects'); await page.getByRole('button', { name: 'Project project', exact: true }).click();
  const terminal = row.getByRole('button', { name: 'Show Claude Code in Console' });
  await expect(terminal.locator('svg.screen[aria-hidden=true]')).toBeVisible();
  await expect(terminal).toHaveAccessibleDescription(/terminal in Console/);
  if (info.project.name === 'desktop') {
    await terminal.hover(); await expect(row.getByRole('tooltip')).toBeInViewport({ ratio: 1 });
  }
  await terminal.click();
  await expect(claude).toBeFocused();
  await expect(claude.getByLabel('Claude Code native output')).toBeVisible();
  expect(writes).toEqual([]);
});
test('an excluded agent links to its Console status and back without joining the group', async ({ page, request }) => {
  const current = await state(request);
  current.groups.find(g => g.cwd === '/demo/project')!.members = ['codex'];
  await page.route('**/api/v1/state', route => route.fulfill({ json: current }));
  await unlock(page, TOKEN, false);
  const status = (await checkoutAgents(page)).getByRole('row').filter({ hasText: 'Claude Code' });
  await status.getByRole('button', { name: 'Agent settings for Claude Code' }).click();
  const row = workspace(page, 'project').getByRole('row').filter({ has: page.getByLabel('Include Claude Code') });
  await expect(row).toBeFocused(); await expect(row.getByRole('checkbox')).not.toBeChecked();
  const shortcut = row.getByRole('button', { name: 'Show Claude Code in Console' });
  await expect(shortcut).toHaveAccessibleDescription(/status in Console/);
  await shortcut.click();
  await expect(status).toBeFocused(); await expect(pane(page, 'Claude Code')).toHaveCount(0);
});
test('Clear context confirms the exact agent, sends a bare native command, and creates no run', async ({ page, request }, info) => {
  await unlock(page, TOKEN, false); await showSurface(page, 'Terminal');
  const card = pane(page, 'Codex'), clear = card.getByRole('button', { name: 'Clear context…', exact: true });
  const before = await state(request), commands = before.commands.length;
  await expect(clear).toHaveCount(1); await clear.click();
  const confirmation = card.getByRole('region', { name: 'Clear context for Codex', exact: true });
  await expect(confirmation).toContainText('/clear'); await expect(confirmation).toContainText('/demo/project');
  await page.screenshot({ path: info.outputPath('clear-context.png'), fullPage: true });
  expect((await state(request)).commands.length).toBe(commands);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click(); await expect(confirmation).toHaveCount(0); await expect(clear).toBeFocused();
  await clear.click(); await selectAgent(page, 'Codex'); await selectAgent(page, 'Claude Code'); await expect(confirmation).toHaveCount(0);
  await clear.click(); await confirmation.getByRole('button', { name: 'Clear Codex context', exact: true }).click();
  await expect(card.getByRole('status').filter({ hasText: '/clear sent to Codex' })).toBeVisible();
  const after = await state(request), fresh = after.commands.filter(c => !before.commands.some(old => old.id === c.id));
  expect(fresh).toHaveLength(1); expect(fresh[0]).toMatchObject({ agentId: 'codex', text: '/clear', status: 'delivered', handoff: false });
  expect(after.runs).toEqual(before.runs); expect(after.reservations).toEqual([]);
  await selectAgent(page, 'Claude Code');
  const claude = pane(page, 'Claude Code'); await claude.getByRole('button', { name: 'Clear context…', exact: true }).click();
  await expect(claude.getByRole('region', { name: 'Clear context for Claude Code', exact: true })).toContainText('/clear');
  await claude.getByRole('button', { name: 'Clear Claude Code context', exact: true }).click();
  await expect.poll(async () => (await state(request)).commands[0]?.text).toBe('/clear');
});
test('Clear context is blocked by ownership and working activity; an uncertain response is never resent', async ({ page, request }) => {
  await unlock(page, TOKEN, false); await showSurface(page, 'Terminal');
  const card = pane(page, 'Codex'), clear = card.getByRole('button', { name: 'Clear context…', exact: true });
  const record = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'relay', confirmReady: true });
  await expect(clear).toBeDisabled(); await expect(clear).toHaveAccessibleDescription(/take control/);
  const commandsBefore = (await state(request)).commands.length;
  await clear.click({ force: true }); await clear.press('Enter'); await clear.press('Space');
  await expect(card.getByRole('region', { name: 'Clear context for Codex' })).toHaveCount(0);
  const held = await state(request); expect(held.commands).toHaveLength(commandsBefore);
  expect(held.runs.find(run => run.id === record.id)?.status).toBe('running');
  await post(request, 'runs', { runId: record.id, action: 'takeover', confirmReady: true }); await expect(clear).toBeEnabled();
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), body = await response.json();
    body.activities = body.activities.map((a: { agentId: string }) => a.agentId === 'codex' ? { ...a, state: 'working' } : a);
    await route.fulfill({ response, json: body });
  });
  await expect(clear).toBeDisabled(); await expect(clear).toHaveAccessibleDescription(/Wait for this agent/);
  await page.unroute('**/api/v1/state'); await expect(clear).toBeEnabled();
  const sends: string[] = [];
  await page.route('**/api/v1/sessions/clear-context', async route => { sends.push(route.request().postDataJSON().requestId); await route.abort('failed'); });
  await clear.click(); await card.getByRole('button', { name: 'Clear Codex context', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Request delivery uncertain' })).toBeVisible(); await expect(clear).toBeDisabled();
  await page.getByRole('button', { name: 'Details: Request delivery uncertain' }).click();
  const issue = page.locator('#access-item-request');
  await expect(issue).toBeFocused(); await expect(issue.locator('code')).toBeHidden();
  await issue.getByText('Request details', { exact: true }).click();
  expect(sends).toEqual([await issue.locator('code').innerText()]); await expect(issue.locator('details p')).toHaveText(/.+/);
  await expect(card.getByRole('status').filter({ hasText: /response is unknown|failed to fetch/i })).toHaveCount(0);
  await showSurface(page, 'Control'); await showSurface(page, 'Terminal'); expect(sends).toHaveLength(1);
});
test('the context line identifies the inspected commit when the worktree inventory reports a different branch', async ({ page, request }) => {
  const inventory = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const workspace = inventory.workspaces.find(w => w.worktree.root === '/demo/project')!;
  const git = workspace.git!;
  const tree = inventory.projects!.flatMap(p => p.worktrees).find(w => w.path === workspace.worktree.root)!;
  // The checkout switched after Git status was inspected and before the project worktrees were listed.
  tree.branch = 'task/next'; tree.head = 'b'.repeat(40);
  await page.route('**/api/v1/workspaces', route => route.fulfill({ json: inventory }));
  await unlock(page, TOKEN, false);
  await expect(page.getByRole('combobox', { name: 'Switch worktree' }).locator('option:checked')).toContainText('task/next');
  await expect(page.locator('.checkout-alerts')).toContainText(`Inspected branch ${git.branch} @ ${git.head.slice(0, 7)}`);
});
test('one worktree selector lists each project with its worktrees, switches without writes and keeps the draft ready to send', async ({ page, request }, info) => {
  const inventory = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const project = inventory.projects!.find(p => p.name === 'project')!, other = inventory.projects!.find(p => p.name === 'other')!;
  const main = project.worktrees[0]!;
  const linked = { ...main, id: 'empty-linked', path: '/demo/tasks/a-long-feature-branch-name', branch: 'feature/a-long-feature-branch-name', main: false, identity: null };
  project.worktrees = [linked, main];
  const otherAgentTree = { ...other.worktrees[0]!, main: false };
  other.worktrees = [{ ...otherAgentTree, id: 'empty-main', path: '/demo/other-main', main: true, identity: null }, otherAgentTree];
  inventory.projects!.push({ ...project, id: 'empty-project', name: 'empty', worktrees: [{ ...linked, id: 'empty-tree', path: '/demo/empty' }] });
  const shell = inventory.workspaces.find(w => w.worktree.root === '/demo/other')!;
  inventory.workspaces.push({ ...shell, cwd: '/demo/empty', worktree: { ...shell.worktree, root: '/demo/empty' }, agents: shell.agents.filter(a => a.kind === 'shell') });
  await page.route('**/api/v1/workspaces', route => route.fulfill({ json: inventory }));
  await unlock(page, TOKEN, false);
  const context = page.locator('.context-bar'), trees = context.getByRole('combobox', { name: 'Switch worktree' }), parent = context.locator('.tree-project');
  await expect(context.getByRole('combobox')).toHaveCount(1); await expect(trees).toHaveValue(main.id); await expect(parent).toHaveText('project');
  // Projects are the parents and their worktrees the children, main checkout first, labelled by branch. A worktree without agents
  // stays selectable. The commit tooltip shows the directory beside the selector.
  await expect(trees.locator('optgroup')).toHaveCount(3);
  await expect(trees.locator('optgroup[label="project"] option')).toHaveText([`${main.branch} · main checkout`, `${linked.branch} — no agents`]);
  await expect(trees.locator('optgroup[label="other"] option')).toHaveCount(2);
  await expect(trees.locator('optgroup[label="other"] option').first()).toContainText('main checkout — no agents');
  await expect(trees.locator('optgroup[label="empty"] option')).toHaveText([`${linked.branch} — no agents`]);
  await expect(trees.locator('optgroup[label="empty"] option')).not.toHaveAttribute('disabled');
  const status = context.getByRole('status', { name: 'Worktree details' });
  await expect(status).toHaveText(`${main.head!.slice(0, 7)} · clean`);
  const help = await worktreeDetails(page);
  await expect(help).toContainText(main.path); await expect(help).toContainText(main.branch!);
  await expect(help).toContainText(main.head!);
  await expect(trees.locator('option:checked')).toHaveText(`${main.branch} · main checkout`);
  const card = await openCard(page, 'Codex'); await card.getByLabel('Instruction for Codex').fill('Keep this project draft');
  const send = card.getByRole('button', { name: /^Send .*Codex/ });
  await expect(send).toBeEnabled();
  const writes: string[] = []; page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(r.url()); });
  await trees.selectOption(linked.id);
  await expect(await worktreeDetails(page)).toContainText(linked.path); await expect(page.getByRole('heading', { name: 'No eligible agents here yet' })).toBeVisible();
  await expect(page.getByLabel('Instruction for Codex')).toHaveCount(0);
  expect(await context.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await context.screenshot({ path: info.outputPath('console-worktree-switches.png') });
  await trees.selectOption(otherAgentTree.id); await expect(parent).toHaveText('other'); await expect(await worktreeDetails(page)).toContainText('/demo/other');
  await trees.selectOption(main.id); await expect(parent).toHaveText('project'); await expect(trees).toHaveValue(main.id);
  await expect(card.getByLabel('Instruction for Codex')).toHaveValue('Keep this project draft');
  await expect(await readiness(page)).toHaveCount(0); await expect(send).toBeEnabled(); expect(writes).toEqual([]);
  expect((await state(request)).manualSessions??[]).toEqual([]);
  await page.reload(); await page.getByLabel('Host access token').fill(TOKEN); await page.getByRole('button', { name: 'Open console' }).click();
  await expect(trees).toHaveValue(main.id);
});
test('Stage relay starts with a discovered peer without requiring registration first', async ({ page, request }) => {
  await post(request, 'workspaces/reset', { repository: '/demo/project', confirmReady: true });
  await post(request, 'sessions', { paneId: '%1', label: 'Claude Code' });
  const before = await state(request), peer = before.sessions.find(s => s.identity.paneId === '%0')!;
  await unlock(page);
  await openCard(page, 'Claude Code');
  const response = page.waitForResponse(r => r.url().endsWith('/api/v1/commands') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Stage-relay review by Claude Code ↗', exact: true }).click();
  const delivered = await response; expect(delivered.ok()).toBe(true);
  const receipt = await delivered.json(); expect(receipt.status).toBe('delivered');
  const run = (await state(request)).runs.find(r => r.id === receipt.id)!;
  expect(run.participants.find(s => s.id === peer.id)?.registrationId).toBe(peer.registrationId);
});
test('takeover belongs to the selected worktree and switching revokes its confirmation', async ({ page, request }, info) => {
  const { session: otherAgent } = await post(request, 'sessions', { paneId: '%3', label: 'Other Codex' });
  const mainRun = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'instruction', text: 'Main task', confirmReady: true });
  const otherId = crypto.randomUUID(); await instruct(request, otherAgent.id, 'Other task', otherId);
  const inventory = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const project = inventory.projects!.find(p => p.name === 'project')!, other = inventory.projects!.find(p => p.name === 'other')!;
  // The browser shows both checkout roots as worktrees of one project; execution uses the real store boundaries.
  project.worktrees.push({ ...other.worktrees[0]!, main: false });
  inventory.projects = inventory.projects!.filter(p => p.id !== other.id);
  await page.route('**/api/v1/workspaces', route => route.fulfill({ json: inventory }));
  await unlock(page, TOKEN, false);
  const writes: string[] = []; page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(r.url()); });
  const access = await openAccess(page), confirm = access.getByRole('region', { name: 'Confirm take control' });
  await access.getByRole('button', { name: 'Take control…', exact: true }).click();
  await captureViews(page, 'access');
  await expect(confirm).toContainText('Take control of /demo/project?');
  await worktreeDetails(page); await expect(confirm).toBeVisible();
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await openAccess(page); await expect(confirm).toHaveCount(0);
  await access.getByRole('button', { name: 'Take control…', exact: true }).click();
  const trees = page.getByRole('combobox', { name: 'Switch worktree' });
  await trees.selectOption(other.worktrees[0]!.id);
  await expect(access).toBeHidden(); await openAccess(page);
  await expect(confirm).toHaveCount(0); await expect(access.locator('.access-scope')).toContainText('/demo/other');
  await trees.selectOption(project.worktrees[0]!.id);
  await expect(access).toBeVisible(); await expect(confirm).toHaveCount(0);
  for (const tab of ['Projects', 'Settings', 'Agents'] as const) {
    await openTab(page, tab); await expect(access).toBeHidden();
    await expect(page.getByRole('button', { name: 'Take control…', exact: true })).toHaveCount(0);
  }
  await openTab(page, 'Console'); await expect(access).toBeVisible(); expect(writes).toEqual([]);
  await access.getByRole('button', { name: 'Take control…', exact: true }).click();
  await page.screenshot({ path: info.outputPath('worktree-takeover.png'), fullPage: true });
  await confirm.getByRole('button', { name: 'Take control now', exact: true }).click();
  await expect.poll(async () => (await state(request)).runs.find(r => r.id === mainRun.id)?.status).toBe('stopped');
  expect((await state(request)).runs.find(r => r.id === otherId)?.status).toBe('running');
});
test('Console keeps the project when the selected worktree disappears, including after reload', async ({ page, request }) => {
  const inventory = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const project = inventory.projects!.find(p => p.name === 'project')!, main = project.worktrees[0]!;
  const linked = { ...main, id: 'layout-tree', path: '/demo/tasks/layout', branch: 'feature/layout', main: false, identity: null };
  project.worktrees.push(linked);
  await page.route('**/api/v1/workspaces', route => route.fulfill({ json: inventory }));
  await unlock(page, TOKEN, false);
  const parent = page.locator('.context-bar .tree-project'), trees = page.getByRole('combobox', { name: 'Switch worktree' });
  await trees.selectOption(linked.id);
  const writes: string[] = []; page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(r.url()); });
  // No retained operation record: the browser must remember the canonical project independently of the worktree path.
  project.worktrees = [main];
  await recheckConsole(page);
  await expect(parent).toHaveText('project'); await expect(trees).toHaveValue('');
  await expect(page.locator('.empty-console')).toContainText('This worktree is no longer available. Choose another worktree in project.');
  await expect(page.locator('.empty-console')).not.toContainText('Start coding CLIs in');
  await page.reload(); await page.getByLabel('Host access token').fill(TOKEN); await page.getByRole('button', { name: 'Open console' }).click();
  await expect(parent).toHaveText('project'); await expect(trees).toHaveValue('');
  await trees.selectOption(main.id); await expect(await worktreeDetails(page)).toContainText(main.path);
  expect(writes).toEqual([]);
});
for (const operation of ['discard', 'removal'] as const) test(`Console recovers an older saved selection from its retained ${operation} record`, async ({ page, request }) => {
  const inventory = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const project = inventory.projects!.find(p => p.name === 'project')!, main = project.worktrees[0]!;
  const root = '/demo/tasks/layout';
  const input = { projectId: project.id, worktreeId: 'layout-tree', requestId: crypto.randomUUID(),
    worktree: { ...main.identity!, root }, branch: 'feature/layout', head: main.head!, targetRef: 'refs/heads/main', targetHead: main.head!, confirm: true as const };
  const record = { message: 'The worktree was deleted.', updatedAt: new Date().toISOString() };
  if (operation === 'discard') project.discards = [{ ...record, status: 'discarded', input: { ...input, dirty: false, changeCount: 0, fingerprint: 'e'.repeat(64), unmergedCommits: 0, confirmBranch: input.branch } }];
  else project.removals = [{ ...record, status: 'removed', input: { ...input, integratedBy: 'ancestry', integratedCommit: main.head! } }];
  await page.route('**/api/v1/workspaces', route => route.fulfill({ json: inventory }));
  await page.addInitScript(saved => localStorage.setItem('altcli.workspace', JSON.stringify(saved)), { key: 'worktree:layout-tree', root });
  await unlock(page, TOKEN, false);
  const parent = page.locator('.context-bar .tree-project'), trees = page.getByRole('combobox', { name: 'Switch worktree' });
  await expect(parent).toHaveText('project'); await expect(trees).toHaveValue('');
  await expect(trees.locator('option[title="/demo/tasks/layout"]')).toHaveCount(0);
  await expect(page.locator('.empty-console')).toContainText('This worktree is no longer available. Choose another worktree in project.');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('altcli.workspace')!).projectId)).toBe(project.id);
  await trees.selectOption(main.id); await expect(await worktreeDetails(page)).toContainText(main.path);
});
test('Console project switching leaves an active run intact', async ({ page, request }) => {
  const command = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'instruction', text: 'Keep running while browsing', confirmReady: true });
  await unlock(page, TOKEN, false);
  const before = await state(request), trees = page.getByRole('combobox', { name: 'Switch worktree' });
  await expect(trees).not.toHaveValue('');
  const original = await trees.inputValue();
  const writes: string[] = []; page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(r.url()); });
  await chooseWorktree(page, '/demo/other'); await expect(await worktreeDetails(page)).toContainText('/demo/other');
  await trees.selectOption(original); await expect(await worktreeDetails(page)).toContainText('/demo/project');
  const after = await state(request); expect(after.commands).toEqual(before.commands);
  expect(after.runs.find(r => r.currentCommandId === command.id)).toEqual(before.runs.find(r => r.currentCommandId === command.id));
  expect(writes).toEqual([]);
});
test('an interrupted worker displays Interrupted, with themed history and durable execution evidence after backend restart', async ({ page, request }, info) => {
  // State presentation fixture; exact native correlation and ownership are exercised in server/hook tests.
  const pair = await post(request, 'pairs', { name: 'Interrupt fixture', sessions: ['codex', 'claude'] });
  const command = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'instruction', text: 'Review current changes', handoff: true, pairId: pair.id, autoContinue: true, confirmReady: true });
  let native: 'working' | 'interrupted' | 'unknown' = 'working'; let interrupted = false;
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const body = await response.json() as WorkflowState;
    body.activities = [{ agentId: 'codex', state: native, updatedAt: '2026-09-20T20:00:00.000Z', detail: native === 'working' ? 'Native turn started.' : 'The CLI reported this turn was interrupted.' }];
    if (interrupted) {
      body.instances = body.instances.map(instance => instance.agentId === 'claude' ? { ...instance, status: 'replaced' } : instance);
      body.runs = body.runs.map((run) => run.currentCommandId === command.id ? { ...run, status: 'paused', reason: 'The assigned CLI turn was interrupted. No handoff was accepted.' } : run);
      body.executions = body.executions.map((turn) => turn.commandId === command.id ? { ...turn, status: 'interrupted' } : turn);
    }
    await route.fulfill({ response, json: body });
  });
  await unlock(page, TOKEN, false);
  await checkoutAgents(page);
  const row = page.locator('#agent-detail-codex');
  await expect(row.locator('.state')).toHaveText('working');
  const panel = page.getByRole('region', { name: 'Activity', exact: true });
  const toolbar = page.locator('.context-bar');
  const run = panel.getByRole('group', { name: 'Controller run' });
  await expect(toolbar.getByRole('group', { name: 'Controller run' })).toHaveCount(0);
  const runPanel = panel.locator('#run-panel');
  const expandButton = panel.getByRole('button', { name: 'Expand Activity' });
  const collapse = panel.getByRole('button', { name: 'Collapse Activity' });
  const evidence = panel.getByRole('group', { name: 'Activity details for Codex' });
  const history = panel.locator('details.history');
  await expect(expandButton).toHaveText('Activity ▸');
  await expect(panel.locator('.panel-alert')).toHaveCount(0);
  await expect(run).toBeVisible(); await expect(history).toBeHidden();
  await expect(runPanel).toBeHidden();
  await expect(panel.locator('.context-bar, #control-access, .checkout-alerts')).toHaveCount(0);
  const activityBox = (await panel.boundingBox())!, toolbarBox = (await toolbar.boundingBox())!;
  expect(toolbarBox.y + toolbarBox.height).toBeLessThanOrEqual(activityBox.y);
  await expect(evidence).toBeHidden();
  await expandButton.press('Enter');
  await expect(runPanel).toBeVisible();
  await expect(evidence).toContainText('Native turn started.');
  await expect(panel.getByRole('group', { name: 'Activity details for Claude Code' })).toBeVisible();
  await expect(panel.locator('#activity-details > details > summary')).toHaveText(['Command history Details']);
  native = 'interrupted'; interrupted = true;
  await expect(row.locator('.state')).toHaveText('interrupted');
  const recovery = page.getByRole('button', { name: /^Details: CLI identity changed/ });
  await expect(row).toBeVisible();
  await expect(evidence).toContainText('The CLI reported this turn was interrupted.');
  await expect(evidence).toBeVisible();
  const historyBody = history.getByRole('region', { name: 'Command history entries' });
  await expect(historyBody).toBeHidden();
  await history.locator('> summary').press('Enter');
  await expect(historyBody).toContainText('Review current changes');
  await expect(evidence).toBeVisible();
  const historyBox = (await history.boundingBox())!, recoveryBox = (await recovery.boundingBox())!;
  expect(recoveryBox.y + recoveryBox.height).toBeLessThanOrEqual(historyBox.y);
  const activityRow = panel.locator('#activity-details > .notice').filter({ hasText: 'Codex · interrupted' });
  for (const label of ['AltCLI Light', 'Nord', 'AltCLI Classic']) {
    const picker = await openThemePicker(page);
    await picker.getByRole('radio', { name: label, exact: true }).check();
    await page.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Console', exact: true }).click();
    const colors = THEMES.find(theme => theme.label === label)!.colors;
    const rgb = (hex: string) => 'rgb(' + hex.match(/[a-f0-9]{2}/gi)!.map(pair => parseInt(pair, 16)).join(', ') + ')';
    await expect(activityRow).toHaveCSS('background-color', rgb(colors.warnBg));
    await expect(history).toHaveCSS('background-color', rgb(colors.card));
    await expect(history).toHaveCSS('color', rgb(colors.text));
  }
  await expect(history).toBeVisible();
  await expect(page.locator('.workbench > .activity-panel + .terminal-stage')).toBeVisible();
  await expect(run).toBeVisible(); await expect(collapse).toHaveText('Activity ! ▾');
  await expect(collapse).toHaveAccessibleDescription('One or more agents need attention.');
  await collapse.press('Enter');
  await expect(expandButton).toHaveAttribute('aria-expanded', 'false');
  await expect(expandButton).toHaveText('Activity ! ▸');
  await expect(runPanel).toBeHidden();
  await expect(run).toBeVisible(); await expect(history).toBeHidden();
  await expect(toolbar.getByRole('combobox', { name: 'Switch worktree' })).toBeVisible();
  await expect(toolbar.getByRole('status', { name: 'Worktree details' })).toContainText('aaaaaaa');
  await expect(toolbar.locator('[aria-controls="control-access"]')).toHaveCount(0);
  await expect(page.locator('.control-heading').getByRole('button', { name: /^Access · system · paused/ })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
  await expect(evidence).toBeHidden(); await expect(recovery).toBeVisible();
  await expect(page.locator('.checkout-alerts')).not.toContainText('Codex · interrupted');
  await expect(row).toBeVisible();
  await expandButton.click();
  await expect(run).toBeVisible(); await expect(historyBody).toBeVisible();
  const historyLabel = history.locator('> summary .details-label');
  const arrow = () => historyLabel.evaluate(label => getComputedStyle(label, '::before').content);
  expect(await arrow()).toContain('▾');
  await history.locator('> summary').press('Enter');
  await expect(historyBody).toBeHidden(); await expect(evidence).toBeVisible();
  expect(await arrow()).toContain('▸');
  const warning = (await recovery.boundingBox())!, content = (await evidence.boundingBox())!;
  expect(warning.y + warning.height).toBeLessThanOrEqual(content.y);
  await panel.screenshot({ path: info.outputPath('activity-details.png') });
  await collapse.click();
  await recovery.click(); await expect(page.locator('#access-item-identity')).toBeFocused();
  await expect(expandButton).toHaveAttribute('aria-expanded', 'false');
  await expandButton.click();
  await expect(evidence).toBeVisible();
  await expect(page.getByRole('region', { name: 'Control access', exact: true })).toBeVisible();
  await expect(runPanel).toBeVisible();
  await recovery.click(); await expect(evidence).toBeVisible();
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath('history-above-agents.png') });
  await expect(page.getByRole('button', { name: /^Access · system · paused/ })).toBeVisible(); // the entry carries the state while the panel is closed
  await expect(page.getByRole('heading', { name: /^Controller paused/ })).toBeVisible();
  await checkoutAgents(page); native = 'unknown'; // The persisted interrupted execution remains visible if native observations were lost.
  await expect(row).toContainText('No handoff was accepted');
  await expect(row.locator('.state')).toHaveText('interrupted');
  const current = await state(request);
  expect(current.executions.filter((turn) => turn.runId === command.id)).toHaveLength(1);
});
test('quiet agents show process or report history and opening their badges never confirms readiness', async ({ page }) => {
  const at = '2026-12-11T14:30:00.000Z';
  let resets = 0;
  await page.route('**/api/v1/activities/reset', route => { resets++; return route.abort(); });
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), body = await response.json() as WorkflowState;
    body.sessions = body.sessions.map(s => ({ ...s, cliPid: s.id === 'claude' ? '101' : '102' }));
    body.instances = body.instances.map(i => ({ ...i, status: 'current' }));
    body.activities = body.sessions.map(s => ({ agentId: s.id, state: 'unknown', detail: 'Inspect the terminal.',
      lastReported: s.id === 'claude' ? 'idle' : null, updatedAt: s.id === 'claude' ? at : null }));
    await route.fulfill({ response, json: body });
  });
  await unlock(page, TOKEN, false);
  await selectAgent(page, 'Codex');
  await expect(pane(page, 'Codex').locator('.activity-word')).toHaveText('connected');
  await selectAgent(page, 'Claude Code');
  const badge = pane(page, 'Claude Code').locator('.activity-word');
  await expect(badge).toHaveText('last seen idle');
  await badge.click();
  const row = page.locator('#agent-detail-claude');
  await expect(row).toBeFocused();
  await expect(row.locator('time')).toHaveAttribute('datetime', at);
  await expect(row.getByRole('button', { name: 'Mark Claude Code ready' })).toBeVisible();
  expect(resets).toBe(0);
});
for (const entry of ['pane', 'agent row', 'Control access'] as const)
test(`unknown activity can be marked ready in one click from the ${entry}`, async ({ page, request }) => {
  // Browser interaction uses a current-CLI fixture; real identity/ownership rejection is covered by server tests.
  let held = entry === 'pane', recovered = false; let resets = 0; let displayed: WorkflowState;
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const body = await response.json() as WorkflowState;
    if (held) body.reservations = [{ repository: '/demo/project', activeCommandId: 'held-delivery' }];
    body.sessions = body.sessions.map((s) => s.id === 'claude' ? { ...s, cliPid: '101' } : s);
    body.instances = body.instances.map((i) => i.agentId === 'claude' ? { ...i, status: 'current' } : i);
    body.activities = body.sessions.map((s) => ({ agentId: s.id, state: s.id === 'claude' && recovered ? 'ready' : 'unknown', updatedAt: recovered ? '2026-09-20T12:00:00.000Z' : null,
      detail: recovered ? 'Ready confirmed by you after inspecting the terminal.' : 'No current lifecycle evidence.' }));
    displayed = body; await route.fulfill({ response, json: body });
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/activities/reset', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ agentId: 'claude', registrationId: displayed.sessions.find((s) => s.id === 'claude')!.registrationId, expectedUpdatedAt: null, confirmReady: true });
    resets++; await gate; recovered = true;
    await route.fulfill({ json: { agentId: 'claude', state: 'ready', updatedAt: '2026-09-20T12:00:00.000Z', detail: 'Ready confirmed by you.' } });
  });
  const before = await state(request);
  await unlock(page, TOKEN, false);
  // Select the pane so it is visible on narrow screens too.
  await selectAgent(page, 'Claude Code');
  const word = pane(page, 'Claude Code').locator('.activity-word');
  const row = page.locator('#agent-detail-claude');
  if (held) {
    await expect(word).toHaveText('activity unknown'); await word.click();
    await expect(row).toBeFocused(); await expect(row.getByRole('button', { name: /mark .* ready/i })).toHaveCount(0);
    await page.getByRole('region', { name: 'Agents in this checkout' }).getByRole('button', { name: 'Close' }).click();
    expect(resets).toBe(0); held = false;
  }
  await expect(word).toHaveText('activity unknown · Mark ready');
  let reset = word;
  if (entry === 'agent row') {
    await checkoutAgents(page); await expect(row).toContainText('No current lifecycle evidence.');
    reset = row.getByRole('button', { name: 'Mark Claude Code ready', exact: true });
  } else if (entry === 'Control access') {
    const access = await openAccess(page);
    await expect(access.getByRole('heading', { name: 'Other notes', exact: true })).toBeVisible();
    await expect(access.getByRole('list', { name: 'Other notes' }).getByText(/may still be working/)).toBeVisible();
    reset = access.getByRole('group', { name: 'Status of Claude Code' }).getByRole('button', { name: 'Mark Claude Code ready', exact: true });
  } else {
    await expect(row).toBeHidden(); await reset.focus();
    await expect(reset).toHaveAccessibleName('Mark Claude Code ready');
  }
  await expect(reset).toBeEnabled(); await expect(reset).toHaveAttribute('title', /empty prompt with no background writers/); expect(resets).toBe(0);
  try {
    await reset.click();
    await expect(reset).toHaveAttribute('aria-busy', 'true');
    await expect(page.getByRole('status', { name: 'Command activity' })).toContainText('Mark Claude Code ready');
  } finally { release(); }
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Status reset to Ready');
  await expect(word).toHaveText('ready');
  if (entry === 'pane') await expect(row).toBeHidden();
  else await expect(reset).toHaveCount(0);
  await word.click(); await expect(row).toBeFocused(); await expect(row).toContainText('confirmed by you');
  expect(resets).toBe(1);
  const after = await state(request);
  expect(after.sessions).toEqual(before.sessions); expect(after.groups).toEqual(before.groups); expect(after.commands).toEqual(before.commands);
});
test('the labeled review button confirms a start and a delivered command retains execution ownership', async ({ page, request }) => {
  await unlock(page); await expect(page.getByText('MOCK MODE', { exact: true })).toBeVisible();
  const ready = (await readiness(page, 'Ready to send')); await expect(ready).toHaveCount(0);
  const relay = page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true }); await expect(relay).toBeEnabled();
  await relay.click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('DELIVERED'); await expandActivity(page);
  await expect(page.getByRole('region', { name: 'Who controls the agents' })).toBeVisible();
  await captureViews(page, 'running');
  await backToControl(page); await expect(relay).toBeDisabled(); // Control keeps the action, now disabled
  const run = (await state(request)).runs.find((r) => r.status === 'running')!;
  await complete(request, run.currentCommandId, 'accept_without_improvement');
  await expect(page.getByRole('region', { name: 'Who controls the agents' })).toHaveCount(0);
  await expect(ready).toHaveCount(0);
});
test('checkout issues share one warning and let you open the blocked terminal or recheck the agents directly', async ({ page }) => {
  let replaced = true;
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch(), body = await response.json() as WorkflowState;
    if (replaced) body.instances = body.instances.map(i => i.agentId === 'codex' ? { ...i, status: 'replaced' } : i);
    body.panes = body.panes.map(p => p.identity.paneId === '%1' ? { ...p, inMode: true } : p);
    await route.fulfill({ response, json: body });
  });
  await unlock(page, TOKEN, false);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(r.url()); });
  const warnings = page.locator('.checkout-alerts');
  await expect(warnings.getByRole('status')).toHaveCount(1);
  const review = warnings.getByRole('button', { name: 'Review 2 issues' });
  await review.click();
  const access = page.getByRole('region', { name: 'Control access', exact: true });
  await expect(access.locator('#access-item-identity')).toBeFocused();
  const items = access.getByRole('list', { name: 'What to notice' });
  await expect(items.getByRole('listitem')).toHaveCount(2);
  await items.getByRole('button', { name: 'Show terminal' }).click();
  await expect(pane(page, 'Claude Code')).toBeFocused();
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(review).toBeFocused();
  await Promise.all([page.waitForResponse('**/api/v1/workspaces'), warnings.getByRole('button', { name: 'Recheck agents' }).click()]);
  replaced = false;
  await expect(review).toHaveCount(0);
  await warnings.getByRole('button', { name: 'Show terminal' }).click();
  await expect(pane(page, 'Claude Code')).toBeFocused();
  expect(writes).toEqual([]);
});
test('an unresolved squash into this checkout disables Stage relay and says where to inspect it', async ({ page }) => {
  const requestId = crypto.randomUUID();
  // The server refuses work on both checkouts of an applying or uncertain squash; Console must not offer a start it will refuse.
  await page.route('**/api/v1/workspaces', async (route) => {
    const data = await (await route.fetch()).json() as WorkspaceDiscovery;
    const project = data.projects!.find((p) => p.worktrees.some((tree) => tree.path === '/demo/project'))!;
    const identity = (root: string) => ({ root, gitDir: `${root}/.git`, indexPath: `${root}/.git/index` });
    project.integrations = [{ status: 'uncertain', message: 'The squash commit step failed.', updatedAt: new Date().toISOString(), commit: null, input: {
      projectId: project.id, worktreeId: 'tree-ui', requestId, worktree: identity('/demo/ui'), branch: 'feature/ui', head: 'b'.repeat(40), through: 'b'.repeat(40),
      previousCommit: null, dirty: false, targetRef: 'refs/heads/main', targetHead: MAIN.head, target: identity('/demo/project'), mergeBase: MAIN.head, commitCount: 1, commits: [],
      tree: 'c'.repeat(40), message: 'feat: ui', commands: [], consent: 'd'.repeat(64), confirm: true } }];
    await route.fulfill({ json: data });
  });
  const writes: string[] = []; page.on('request', (sent) => { if (sent.method() !== 'GET' && !observationTransport(sent.url())) writes.push(sent.url()); });
  await unlock(page);
  const reason = 'Squash of feature/ui into main is uncertain. Inspect it in Projects before starting work.';
  const inspect = page.locator('.checkout-alerts').getByRole('button', { name: 'Inspect in Projects' });
  await expect(inspect).toBeVisible();
  await expect((await openAccess(page)).locator('#access-item-setup')).toContainText(reason);
  await expect(page.getByRole('region', { name: 'Actions for Codex', exact: true })).toContainText(reason);
  await expect(await readiness(page, 'Ready to send')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true })).toBeDisabled();
  await openTab(page, 'Projects');
  await page.getByRole('button', { name: 'Project other', exact: true }).click();
  await openTab(page, 'Console');
  await page.getByRole('region', { name: 'Control access', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
  await inspect.click();
  const operation = page.locator(`#operation-${requestId}`);
  await expect(operation).toBeFocused();
  await expect(operation.getByRole('button', { name: 'Inspect squash result' })).toBeVisible();
  expect(writes).toEqual([]);
});
test('a pause without a checkpoint flags Control and offers recovery when Access is offscreen', async ({ page, request }) => {
  await unlock(page);
  const record = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'relay', confirmReady: true, autoContinue: false });
  const status = page.getByRole('group', { name: 'Controller run' });
  await expect(status).toContainText('STAGE RELAY'); await expect(status.getByRole('heading', { level: 2 })).toHaveText('Controller is driving the agents');
  // The owned run sets the phase: its status replaces the next-run phase switch.
  await expect(page.getByRole('group', { name: 'Phase' })).toHaveCount(0);
  const writes: string[] = []; page.on('request', (r) => { if (r.method() !== 'GET' && !observationTransport(r.url())) writes.push(new URL(r.url()).pathname); });
  const card = page.getByRole('region', { name: 'Who controls the agents' });
  await expect(card).toBeHidden(); await expandActivity(page);
  await expect(card).toBeVisible();
  const access = await openAccess(page);
  await expect(page.getByRole('button', { name: /Run details/i })).toHaveCount(0);
  await expect(card).toBeVisible();
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(card).toBeVisible(); expect(writes).toEqual([]);
  await status.getByRole('button', { name: 'Pause controller', exact: true }).click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Controller paused. The worktree stays reserved. Pause leaves any active worker uninterrupted.');
  await expect.poll(async () => (await state(request)).runs.find((r) => r.id === record.id)?.status).toBe('paused');
  expect(writes).toEqual(['/api/v1/runs']);
  await expect(status.getByRole('heading', { level: 2 })).toHaveText('Controller paused');
  await expect(card).toBeVisible();
  await expect(status.getByRole('button', { name: /^(Inspect checkpoint|Inspect in Control access)$/ })).toHaveCount(0);
  const bar = page.locator('.control-pane > .control-heading');
  const entry = bar.getByRole('button', { name: /^Access · system · paused/ });
  const shortcut = page.locator('.context-bar').getByRole('button', { name: 'Review access' });
  await expect(bar.locator('.panel-alert')).toHaveText('!');
  await bar.getByRole('button', { name: 'Collapse Control' }).click();
  await expect(bar.locator('.panel-alert')).toBeVisible();
  await expect(entry).toBeInViewport();
  await expect(shortcut).toHaveCount(0);
  await page.evaluate(() => scrollTo(0, 0));
  await expect(entry).not.toBeInViewport();
  await expect(shortcut).toBeInViewport();
  await shortcut.click();
  await expect(access).toBeFocused();
  await expect(access).toBeInViewport();
  await expect(page.locator('#altcli-control')).toBeHidden();
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(entry).toBeFocused();
  await expect(shortcut).toHaveCount(0);
  expect(writes).toEqual(['/api/v1/runs']);
  await expect(status.getByRole('button', { name: 'Pause controller', exact: true })).toHaveCount(0);
});
test('history export downloads this worktree\'s runs and journal as JSON through the authorized API', async ({ page, request }) => {
  await unlock(page);
  await page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true }).click();
  await expandActivity(page);
  await expect(page.getByRole('region', { name: 'Who controls the agents' })).toBeVisible();
  const run = (await state(request)).runs.find((r) => r.status === 'running')!;
  await complete(request, run.currentCommandId, 'accept_without_improvement');
  await expect(page.getByRole('region', { name: 'Who controls the agents' })).toHaveCount(0);
  const requests: string[] = [];
  page.on('request', (sent) => { if (sent.url().includes('/api/v1/history/export')) requests.push(sent.url()); });
  const download = page.waitForEvent('download');
  await openHistory(page); await page.getByRole('button', { name: 'Export history', exact: true }).click();
  const file = await download; expect(file.suggestedFilename()).toMatch(/^altcli-history-.*\.json$/);
  const exported = JSON.parse(await (await import('node:fs/promises')).readFile(await file.path(), 'utf8'));
  expect(exported).toMatchObject({ schema: 1, repository: run.repository });
  expect(exported.runs.map((r: { id: string }) => r.id)).toContain(run.id);
  expect(exported.turns.map((t: { commandId: string }) => t.commandId)).toContain(run.currentCommandId);
  expect(Array.isArray(exported.journal)).toBe(true);
  expect(requests).toHaveLength(1); expect(decodeURIComponent(requests[0]!)).toContain(`repository=${run.repository}`);
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText(/Exported \d+ runs? and \d+ journal entr(y|ies)/);
  // The endpoint is bearer-gated like every other route.
  expect((await request.get('/api/v1/history/export')).status()).toBe(401);
  expect((await request.get('/api/v1/history/export?repository=relative', { headers })).status()).toBe(400);
});
test('workspace cards automatically group two eligible agents; selection is read-only and needs no group form', async ({ page, request }) => {
  await unlock(page); await openTab(page, 'Projects');
  await expect(page.getByRole('list', { name: 'Available projects' }).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Project project', exact: true }).click();
  const cards = page.getByRole('list', { name: 'Available worktrees' }).getByRole('listitem');
  await expect(cards).toHaveCount(1);
  const other = cards.filter({ hasText: '/demo/other' }); const project = cards.filter({ hasText: '/demo/project' });
  await expect(project).toContainText('2 AGENTS'); await expect(project).toContainText('Main checkout · main');
  await expect(project.locator(':scope > details > summary .muted')).toHaveCount(0);
  await page.getByRole('button', { name: 'Project other', exact: true }).click();
  await expect(other).toContainText('1 AGENTS'); await expect(other.locator(':scope > details > summary .muted')).toHaveCount(0);
  await editWorkspace(page, 'other');
  await expect(workspace(page, 'other').getByRole('row').filter({ hasText: 'zsh' })).toHaveCount(0);
  await expect(workspace(page, 'other')).toContainText('Solo · 1 agent');
  await editWorkspace(page, 'project');
  await expect(workspace(page, 'other')).toHaveCount(0);
  await expect(workspace(page, 'project').getByLabel('Name for Codex %0')).toHaveValue('Codex'); await expect(project.getByRole('region', { name: 'Workspace project', exact: true })).toBeVisible();
  await expect(page.getByLabel('Workspace group members')).toHaveText('Codex ⇄ Claude Code');
  await expect(page.getByLabel('Group name')).toHaveCount(0);
  await expect(workspace(page, 'project').getByRole('checkbox')).toHaveCount(2);
  await expect(project.getByText('Selected', { exact: true })).toHaveCount(0);
  await expect(project).toHaveClass('selected');
  await expect(page.getByRole('button', { name: 'Create group', exact: true })).toHaveCount(0);
  await recheckConsole(page); await expect(workspace(page, 'project')).toBeVisible();
  // Discovery and selection are read-only: no run, no reservation, no new registration, no group.
  const after = await state(request);
  expect(after.runs.filter((r) => r.status === 'running' || r.status === 'paused')).toEqual([]); expect(after.reservations).toEqual([]); expect(after.sessions).toHaveLength(3); expect(after.panes.filter((pane) => pane.registeredAs)).toHaveLength(2); expect(after.pairs).toEqual([]);
  await openTab(page, 'Console');
  const context = page.locator('.context-bar');
  await expect(await worktreeDetails(page)).toContainText('/demo/project'); await expect(page.getByRole('combobox', { name: 'Switch worktree' }).locator('option:checked')).toContainText('main'); await expect(await checkoutAgents(page)).toContainText('Codex ⇄ Claude Code');
  await showSurface(page, 'Terminal');
  await expect(page.getByLabel('Codex native output', { exact: true })).toBeVisible(); await expect(page.getByLabel('Claude Code native output')).toHaveCount(1);
});
test('unregistered agents are immediately usable; inline name saves on Enter and blur, Escape cancels', async ({ page, request }, info) => {
  await unlock(page); await openTab(page, 'Projects');
  await editWorkspace(page, 'other');
  const detail = workspace(page, 'other');
  await expect(detail.getByRole('button', { name: /Register|Rename|Remove/ })).toHaveCount(0);
  // The managed agent table omits the shell in %2 entirely.
  await expect(detail.getByRole('row').filter({ hasText: 'zsh' })).toHaveCount(0);
  await expect(detail.getByRole('checkbox', { name: /^Include / })).toHaveCount(1);
  await expect(detail.getByLabel('Include demo')).toBeChecked();
  const original = (await state(request)).sessions.find((session) => session.identity.paneId === '%3')!;
  const name = detail.getByLabel('Name for Codex %3'); await expect(name).toHaveValue('demo');
  await name.fill('Other Codex');
  await whilePending(page, '**/api/v1/sessions/*', async () => {
    await name.press('Enter');
    await expect(name).toHaveAttribute('aria-busy', 'true');
    await expect(detail.locator('small .command-spinner')).toBeVisible();
  });
  await expect(name).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Renamed "demo" to "Other Codex"');
  await name.fill('Cancelled'); await name.press('Escape'); await expect(name).toHaveValue('Other Codex');
  expect((await state(request)).sessions.find((session) => session.id === original.id)!.label).toBe('Other Codex');
  await name.fill('Renamed Codex'); await name.blur();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Renamed "Other Codex" to "Renamed Codex"');
  expect((await state(request)).sessions.find((session) => session.id === original.id)).toEqual({ ...original, label: 'Renamed Codex' });
  await page.screenshot({ path: info.outputPath('workspace-inline-name.png'), fullPage: true });
  await page.getByRole('button', { name: 'Project project', exact: true }).click();
  await expect(page.locator('.feedback:visible')).toHaveCount(0);
  await openTab(page, 'Console');
  await expect(page.locator('.feedback:visible')).toHaveCount(0);
  await expect(page.getByLabel('Renamed Codex native output')).toBeVisible(); await expect(page.getByLabel('Codex native output', { exact: true })).toHaveCount(0);
});
test('the group in use narrows the console to its members', async ({ page, request }) => {
  await post(request, 'pairs', { name: 'Main review', sessions: ['codex', 'claude'] });
  await post(request, 'sessions', { paneId: '%3', label: 'Other Codex' });
  await unlock(page); await openTab(page, 'Projects');
  await editWorkspace(page, 'project');
  await expect(page.getByLabel('Workspace group members')).toHaveText('Codex ⇄ Claude Code');
  await openTab(page, 'Console');
  // The group names the agent tabs it narrows the console to.
  await expect(await checkoutAgents(page)).toContainText('Group Main review'); await expect(await checkoutAgents(page)).toContainText('Codex ⇄ Claude Code');
  await expect(page.locator('article.pane .pane-name')).toHaveText(['Codex', 'Claude Code']);
  await expect(page.getByLabel('Codex native output', { exact: true })).toHaveCount(1); await expect(page.getByLabel('Claude Code native output')).toHaveCount(1);
  await expect(page.getByLabel('Other Codex native output')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true })).toBeVisible();
  const ready = (await readiness(page, 'Ready to send'));
  const codex = (await state(request)).sessions.find((session) => session.id === 'codex')!;
  expect((await request.patch('/api/v1/sessions/codex', { headers, data: { label: 'Primary Codex', expectedLabel: codex.label, expectedRegistrationId: codex.registrationId } })).ok()).toBe(true);
  await expect(page.getByRole('button', { name: 'Stage-relay review by Primary Codex ↗', exact: true })).toBeVisible({ timeout: 10000 });
  await expect(ready).toHaveCount(0);
  expect((await request.patch('/api/v1/sessions/codex', { headers, data: { label: codex.label, expectedLabel: 'Primary Codex', expectedRegistrationId: codex.registrationId } })).ok()).toBe(true);
});
test('a workspace with one registered eligible agent automatically forms a solo group', async ({ page, request }) => {
  await post(request, 'pairs', { name: 'Main review', sessions: ['codex', 'claude'] });
  await post(request, 'sessions', { paneId: '%3', label: 'Other Codex' });
  await unlock(page); await openTab(page, 'Projects');
  await editWorkspace(page, 'other');
  await expect(page.getByLabel('Workspace group members')).toHaveText('Other Codex');
  const members = workspace(page, 'other').getByRole('checkbox');
  await expect(members).toHaveCount(1);
  await expect(members).toHaveAccessibleName('Include Other Codex');
  await expect(members).toBeChecked();
  await openTab(page, 'Console');
  await expect(page.locator('article.pane .pane-name')).toHaveText(['Other Codex']);
  await expect(page.getByLabel('Other Codex native output')).toHaveCount(1); await expect(page.getByLabel('Codex native output', { exact: true })).toHaveCount(0);
  await editSettings(page); await expect(page.getByLabel('Collaboration', { exact: true })).toHaveValue('solo');
  await expect(page.getByRole('button', { name: 'Relay Claude', exact: true })).toHaveCount(0);
});
test('command history shows only this checkout\'s commands and orders by time', async ({ page, request }) => {
  const main = await post(request, 'pairs', { name: 'All', sessions: ['codex', 'claude'] });
  await post(request, 'commands', { requestId: '11111111-1111-4111-8111-111111111111', agentId: 'codex', kind: 'instruction', text: 'solo first', confirmReady: true });
  await complete(request, '11111111-1111-4111-8111-111111111111'); // a finished instruction releases the worktree for the next start
  await post(request, 'commands', { requestId: '22222222-2222-4222-8222-222222222222', agentId: 'claude', kind: 'instruction', text: 'paired second', confirmReady: true, pairId: main.id });
  // A command on another checkout never appears in this one's history.
  await post(request, 'sessions', { paneId: '%3', label: 'Other Codex' });
  await instruct(request, 'other-codex', 'elsewhere', '66666666-6666-4666-8666-666666666666');
  await unlock(page); await openHistory(page);
  await expect(page.getByLabel('History pair filter')).toHaveCount(0);
  // History persists across tests, so assert relative order of these two rows rather than absolute counts.
  const rows = page.locator('details.history tbody tr');
  const position = async (text: string) => (await rows.allTextContents()).findIndex((row) => row.includes(text));
  await expect(rows.filter({ hasText: 'paired second' })).toContainText('All');
  await expect(rows.filter({ hasText: 'solo first' })).toHaveCount(1); await expect(rows.filter({ hasText: 'elsewhere' })).toHaveCount(0);
  await expect.poll(async () => (await position('paired second')) < (await position('solo first'))).toBe(true);
  await page.getByRole('button', { name: 'Toggle history order' }).click();
  await expect.poll(async () => (await position('solo first')) < (await position('paired second'))).toBe(true);
  await complete(request, '22222222-2222-4222-8222-222222222222', 'accept_without_improvement');
  expect((await request.delete(`/api/v1/groups/${main.id}`, { headers })).ok()).toBe(true);
  await expect(rows.filter({ hasText: 'paired second' })).toHaveCount(1); // removing the group does not hide the checkout's history
});
test('command history follows the selected checkout', async ({ page, request }) => {
  const loop = await post(request, 'pairs', { name: 'Loop', sessions: ['codex', 'claude'] });
  await post(request, 'commands', { requestId: '33333333-3333-4333-8333-333333333333', agentId: 'codex', kind: 'instruction', text: 'loop command', confirmReady: true, pairId: loop.id });
  await complete(request, '33333333-3333-4333-8333-333333333333');
  await unlock(page); await openTab(page, 'Projects'); await editWorkspace(page, 'project');
  await openTab(page, 'Console'); await openHistory(page);
  const rows = page.locator('details.history tbody tr'); await expect(rows.filter({ hasText: 'loop command' })).toHaveCount(1);
  await expect(page.locator('.history-tools')).toContainText('Commands on project');
  await openTab(page, 'Projects');
  const { session } = await post(request, 'sessions', { paneId: '%3', label: 'Replacement' });
  try {
    await editWorkspace(page, 'other');
    await recheckConsole(page);
    await expect(page.getByLabel('Workspace group members')).toHaveText('Replacement');
    await openTab(page, 'Console'); await openHistory(page);
    await expect(page.locator('.history-tools')).toContainText('Commands on other');
    await expect(rows.filter({ hasText: 'loop command' })).toHaveCount(0);
    await openTab(page, 'Projects'); await editWorkspace(page, 'project');
    await openTab(page, 'Console'); await expect(rows.filter({ hasText: 'loop command' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'loop command' })).toBeVisible();
  } finally {
    expect((await request.delete(`/api/v1/sessions/${session.id}`, { headers })).ok()).toBe(true);
  }
});
test('a plain Send leaves partner activity untracked; only a handoff makes it wait', async ({ page, request }) => {
  const main = await post(request, 'pairs', { name: 'Main', sessions: ['codex', 'claude'] });
  await unlock(page);
  const row = (label: string) => page.locator(label === 'Codex' ? '#agent-detail-codex' : '#agent-detail-claude');
  await post(request, 'commands', { requestId: '44444444-4444-4444-8444-444444444444', agentId: 'codex', kind: 'instruction', text: 'plain work', confirmReady: true, pairId: main.id });
  await checkoutAgents(page); await expect(row('Codex').locator('.state')).toHaveText('waiting'); await expect(row('Codex')).toContainText('Delivered "plain work"');
  await expect(row('Claude Code')).toContainText('unknown'); await expect(row('Claude Code')).toContainText('Not part of this turn');
  await complete(request, '44444444-4444-4444-8444-444444444444', 'accept_without_improvement');
  await post(request, 'commands', { requestId: '55555555-5555-4555-8555-555555555555', agentId: 'codex', kind: 'instruction', text: 'reviewed work', handoff: true, confirmReady: true, pairId: main.id });
  await expect(row('Claude Code').locator('.state')).toHaveText('pending'); await expect(row('Claude Code')).toContainText('Waiting for Codex to finish');
});
test('native inactive agents wait for their relay turn and return to idle after the chain', async ({ page, request }) => {
  const pair = await post(request, 'pairs', { name: 'Relay activity', sessions: ['codex', 'claude'] });
  const activities: Record<string, 'working' | 'idle' | 'ready'> = { codex: 'working', claude: 'idle' };
  // Simulate native activity while the real mock controller owns and advances the relay.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.activities = Object.entries(activities).map(([agentId, activity]) => ({ agentId, state: activity, updatedAt: new Date().toISOString(), detail: `Native activity: ${activity}.` }));
    await route.fulfill({ json: data });
  });
  const row = (label: string) => page.locator(label === 'Codex' ? '#agent-detail-codex' : '#agent-detail-claude');
  const badge = (label: string) => row(label).locator('.state');
  const plain = crypto.randomUUID();
  await post(request, 'commands', { requestId: plain, agentId: 'codex', kind: 'instruction', text: 'plain work', confirmReady: true, pairId: pair.id });
  await unlock(page, TOKEN, false);
  await checkoutAgents(page); await expect(badge('Codex')).toHaveText('working'); await expect(badge('Claude Code')).toHaveText('idle');
  // Native completion may be visible before the controller accepts its correlated completion.
  activities.codex = 'idle'; await recheckConsole(page);
  await expect(badge('Codex')).toHaveText('idle');
  expect((await state(request)).executions.find((execution) => execution.commandId === plain)!.status).toBe('delivered');
  await complete(request, plain, 'accept_without_improvement');
  activities.codex = 'working';
  const relay = crypto.randomUUID();
  await post(request, 'commands', { requestId: relay, agentId: 'codex', kind: 'relay', confirmReady: true, pairId: pair.id, autoContinue: true });
  await expect(badge('Claude Code')).toHaveText('pending'); await expect(row('Claude Code')).toContainText('Waiting for Codex to finish');
  activities.claude = 'ready'; await recheckConsole(page);
  await expect(badge('Claude Code')).toHaveText('pending');
  activities.claude = 'working'; await recheckConsole(page);
  await expect(badge('Claude Code')).toHaveText('working'); // Real activity must not be hidden by its relay role.
  activities.codex = 'idle';
  await complete(request, relay, 'accept_and_improve');
  await expect(badge('Codex')).toHaveText('pending'); await expect(row('Codex')).toContainText('Waiting for Claude Code to finish');
  await expect(badge('Claude Code')).toHaveText('working');
  const run = (await state(request)).runs.find((candidate) => candidate.id === relay)!;
  activities.claude = 'idle'; await recheckConsole(page);
  await expect(badge('Claude Code')).toHaveText('idle'); // A delivered relay command is not evidence of unfinished native work.
  expect((await state(request)).executions.find((execution) => execution.commandId === run.currentCommandId)!.status).toBe('delivered');
  await complete(request, run.currentCommandId, 'accept_without_improvement');
  await recheckConsole(page);
  await expect(badge('Codex')).toHaveText('idle'); await expect(badge('Claude Code')).toHaveText('idle');
});
test('a finished response under a controller paused for background-work safety shows the pause with its idle activity', async ({ page, request }) => {
  const pair = await post(request, 'pairs', { name: 'Background safety', sessions: ['codex', 'claude'] });
  let activity: 'working' | 'idle' = 'working';
  // Native CLI evidence is simulated here; server integration tests exercise the lifecycle tracker and process gates.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    // The quiet peer has no evidence at all, as after a host restart.
    data.activities = [{ agentId: 'codex', state: activity, updatedAt: new Date().toISOString(), detail: `Native turn is ${activity}.` },
      { agentId: 'claude', state: 'unknown', updatedAt: null, detail: 'No current lifecycle evidence.' }];
    data.sessions = data.sessions.map((s) => s.id === 'claude' ? { ...s, cliPid: '101' } : s);
    await route.fulfill({ json: data });
  });
  const id = crypto.randomUUID();
  await post(request, 'commands', { requestId: id, agentId: 'codex', kind: 'instruction', text: 'Start the development server', handoff: true, confirmReady: true, pairId: pair.id });
  await unlock(page, TOKEN, false);
  await checkoutAgents(page);
  const row = page.locator('#agent-detail-codex');
  await expect(row.locator('.state')).toHaveText('working');
  const snapshot = await state(request); const execution = snapshot.executions.find((e) => e.commandId === id)!;
  const session = snapshot.sessions.find((s) => s.id === 'codex')!;
  await post(request, 'events', { event: 'turn_complete', source: 'codex', commandId: id, prompt: execution.wireText,
    paneId: session.identity.paneId, socketPath: session.identity.socketPath, identity: session.identity,
    sessionId: 'background-service-session', sourceTurnId: `turn-${id}`, settled: true, backgroundState: 'active' });
  activity = 'idle'; await recheckConsole(page);
  await expect(row.locator('.state')).toHaveText('attention'); await expect(row).toContainText('Controller paused'); await expect(row).toContainText('Native turn is idle.');
  await expandActivity(page); await expect(page.getByRole('region', { name: 'Who controls the agents' })).toContainText(/background work/i);
  const run = (await state(request)).runs.find((r) => r.id === id)!;
  expect(run.status).toBe('paused'); expect(run.currentCommandId).toBe(id);
  // While the paused controller still holds the command, no status reset is offered; the notes say the agents may still be working
  // and Take control comes first.
  const access = await openAccess(page);
  await expect(access.getByRole('button', { name: 'Mark Claude Code ready', exact: true })).toHaveCount(0);
  await expect(access.getByRole('list', { name: 'What to notice' })).toContainText('may still be working');
  await expect(access.getByRole('button', { name: 'Take control…', exact: true })).toBeEnabled();
  // A working peer keeps its native status while the quiet agent links to this run's Attention item.
  activity = 'working'; await recheckConsole(page);
  const peer = pane(page, 'Claude Code'), warning = peer.getByRole('button', { name: 'Attention for Claude Code' });
  await expect(pane(page, 'Codex').locator('.activity-word')).toHaveText('working');
  await expect(pane(page, 'Codex').getByRole('button', { name: 'Attention for Codex' })).toHaveCount(0);
  await expect(warning.locator('svg.alert[aria-hidden=true]')).toBeVisible();
  await expect(page.locator('.checkout-alerts')).not.toContainText('Claude Code · attention');
  const activityPanel = page.getByRole('region', { name: 'Activity', exact: true });
  await expect(activityPanel.locator('.panel-alert')).toHaveText('!');
  await expect(activityPanel.getByText('Claude Code · attention', { exact: true })).toBeVisible();
  const item = (await state(request)).attention!.items.find(i => i.subject.type === 'run' && i.subject.runId === id)!;
  await warning.press('Enter');
  const list = page.getByRole('region', { name: 'Attention', exact: true });
  const selectedItem = list.locator(`[id="attention-item-${item.id}"]`);
  await expect(selectedItem).toBeFocused(); await expect(selectedItem.getByText(item.title, { exact: true })).toBeVisible();
  const unchanged = await state(request);
  expect(unchanged.attention!.items.find(i => i.id === item.id)?.seenRevision).toBe(item.seenRevision);
  expect(unchanged.runs.find(r => r.id === id)?.status).toBe('paused');
});
test('every member of a keyboard-held relay shows the pause, and a missing checkpoint points to takeover', async ({ page, request }) => {
  const pair = await post(request, 'pairs', { name: 'Held relay', sessions: ['codex', 'claude'] });
  const id = crypto.randomUUID();
  await post(request, 'commands', { requestId: id, agentId: 'codex', kind: 'instruction', text: 'Held work', handoff: true, confirmReady: true, pairId: pair.id });
  // The keyboard hold and native activity are simulated; server tests exercise the hold, the Stop-hook wait and checkpoint capture.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.runs = data.runs.map((r) => r.id === id ? { ...r, status: 'paused', reason: 'Original turn validated. Review the terminal input before continuing.',
      interaction: { revision: 1, active: true, fault: false, origin: 'keyboard', disposition: 'automatic' } } : r);
    data.executions = data.executions.map((e) => e.commandId === id ? { ...e, status: 'finished' } : e);
    data.activities = [{ agentId: 'codex', state: 'idle', updatedAt: new Date().toISOString(), detail: 'Native turn is idle.' },
      { agentId: 'claude', state: 'unknown', updatedAt: null, detail: 'No current lifecycle evidence.' }];
    data.checkpoints = [];
    await route.fulfill({ json: data });
  });
  await unlock(page, TOKEN, false);
  await checkoutAgents(page);
  const codex = page.locator('#agent-detail-codex'), claude = page.locator('#agent-detail-claude');
  await expect(codex.locator('.state')).toHaveText('attention'); await expect(codex).toContainText('Controller paused'); await expect(codex).toContainText('Native turn is idle.');
  await expect(claude.locator('.state')).toHaveText('attention'); await expect(claude).toContainText('nothing is being sent to this agent');
  await expect(claude).not.toContainText('Waiting for Codex to finish');
  await expect(claude.getByRole('button', { name: 'Mark Claude Code ready', exact: true })).toHaveCount(0);
  const card = page.getByRole('region', { name: 'Who controls the agents' });
  await expandActivity(page); await expect(card).toContainText('No input checkpoint to review yet'); await expect(card).toContainText('(not yet: Claude Code)'); await openAccess(page);
  await expect(page.getByRole('button', { name: 'Take control…', exact: true })).toBeEnabled();
});
test('takeover does not claim a still-running worker is idle and late completion cannot revive ownership', async ({ page, request }) => {
  let activity: 'ready' | 'working' | 'idle' | 'unknown' = 'unknown';
  // Native activity is simulated; server integration tests exercise real lifecycle correlation separately from ownership.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data: WorkflowState = await response.json();
    data.activities = [{ agentId: 'codex', state: activity, updatedAt: new Date().toISOString(), detail: `Native activity: ${activity}.` }];
    await route.fulfill({ json: data });
  });
  await unlock(page, TOKEN, false);
  await checkoutAgents(page);
  const row = page.locator('#agent-detail-codex');
  await expect(row).toContainText('unknown'); await expect(row).not.toContainText('Idle');
  activity = 'ready'; await recheckConsole(page);
  await expect(row).toContainText('ready'); await expect(row).toContainText('Not driven by the controller');
  const id = crypto.randomUUID();
  await post(request, 'commands', { requestId: id, agentId: 'codex', kind: 'instruction', text: 'Still working after takeover', confirmReady: true });
  activity = 'working';
  await expect(row).toContainText('working');
  const before = await state(request); const execution = before.executions.find((e) => e.commandId === id)!;
  const session = before.sessions.find((s) => s.id === 'codex')!;
  await openAccess(page); await expect(page.getByRole('button', { name: 'Access · system', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Pause the controller', exact: true }).click();
  await checkoutAgents(page); await expect(row).toContainText('working'); await expect(row).toContainText('Controller paused'); await openAccess(page);
  // A paused run offers only the takeover: one confirmation that lists what it does, with no checkboxes.
  await expect(page.getByRole('button', { name: 'Pause the controller', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Take control…', exact: true })).toBeEnabled();
  await expect(page.getByRole('region', { name: 'Control access', exact: true }).getByRole('checkbox')).toHaveCount(0);
  await takeControl(page); await checkoutAgents(page);
  await expect(row).toContainText('working'); await expect(row).toContainText('Not driven by the controller');
  await expect(row).toContainText('Taking control stops automation. The CLI can still be working.');
  await expect(row).not.toContainText('Idle');
  await expect(page.getByRole('button', { name: /^(Pause the controller|Take control…)$/ })).toHaveCount(0);
  await post(request, 'events', { commandId: id, source: session.agentType, event: 'turn_complete', sessionId: 'late-session', sourceTurnId: 'late-turn',
    identity: session.identity, paneId: session.identity.paneId, socketPath: session.identity.socketPath, prompt: execution.wireText,
    settled: true, backgroundState: 'clear', outcome: 'accept_without_improvement' });
  await recheckConsole(page);
  await expect(row).toContainText('working'); await expect(row).toContainText('Not driven by the controller');
  expect((await state(request)).runs.find((run) => run.id === id)?.status).toBe('stopped');
  activity = 'idle'; await recheckConsole(page);
  await expect(row).toContainText('idle'); await expect(row).toContainText('Not driven by the controller');
  await expect(page.getByRole('button', { name: /^(Pause the controller|Take control…)$/ })).toHaveCount(0);
});
test('an automatic workspace group creates a persistent run without browser scheduling', async ({ page, request }) => {
  await unlock(page); await openTab(page, 'Projects'); await editWorkspace(page, 'project');
  const group = (await state(request)).groups.find((candidate) => candidate.cwd === '/demo/project')!;
  await expect(page.getByLabel('Workspace group members')).toHaveText('Codex ⇄ Claude Code');
  await openTab(page, 'Console');
  // Automatic continuation is the saved default for the project's Implementation runs, Stage relay included.
  await editSettings(page); await expect(page.getByLabel('Automatic collaboration after the initial review')).toBeChecked();
  await page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true }).click(); await expect(page.locator('.feedback[role="status"]:visible')).toContainText('DELIVERED');
  const run = (await state(request)).runs.find((r) => r.status === 'running')!;
  expect(run.pairId).toBe(group.id);
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await complete(request, run.currentCommandId);
  const after = (await state(request)).runs.find((r) => r.id === run.id)!;
  expect(after.automaticTurns).toBe(1); expect(after.currentCommandId).not.toBe(run.currentCommandId);
  await unlock(page); await expandActivity(page); await expect(page.getByText('1/20 automatic turns', { exact: true })).toBeVisible();
  await complete(request, after.currentCommandId, 'strong_objection', 'The delete path can remove records outside the selected project.');
  await expect(page.getByRole('heading', { name: 'Controller is driving the agents', exact: true })).toBeVisible();
  await expect(page.getByText('Reviewer objected; correction scheduled for Codex.', { exact: true })).toBeVisible();
  const correction = (await state(request)).executions.find((e) => e.runId === run.id)!;
  expect(correction.agentId).toBe('codex'); expect(correction.input.kind).toBe('instruction'); expect(correction.input.handoff).toBe(true);
  expect(correction.input.text).toContain('Address objection: The delete path can remove records outside the selected project.');
  // The reviewer's turn is over: its objection stays labeled on its pane while the author's correction is in flight.
  await selectAgent(page, 'Claude Code'); await showSurface(page, 'Terminal');
  await expect(page.getByText('strong_objection: The delete path can remove records outside the selected project.', { exact: true })).toBeVisible();
});
test('two browser pages cannot create two continuations from the same event', async ({ page, context, request }) => {
  const pair = await post(request, 'pairs', { name: 'Two clients', sessions: ['codex', 'claude'] });
  const record = await post(request, 'commands', { requestId: crypto.randomUUID(), agentId: 'codex', kind: 'relay', confirmReady: true, pairId: pair.id, autoContinue: true });
  await unlock(page); const second = await context.newPage(); await unlock(second);
  try {
    const current = await state(request); const session = current.sessions.find((s) => s.id === 'codex')!;
    const event: HookEvent = { source: 'codex', event: 'turn_complete', commandId: record.id, paneId: session.identity.paneId,
      socketPath: session.identity.socketPath, identity: session.identity, sessionId: 'test-codex', sourceTurnId: `turn-${record.id}`,
      prompt: current.executions.find((e) => e.commandId === record.id)!.wireText, settled: true, backgroundState: 'clear', outcome: 'accept_and_improve' };
    await Promise.all([post(request, 'events', event), post(request, 'events', event)]);
    await expandActivity(page); await expandActivity(second);
    await expect(page.getByText('1/20 automatic turns', { exact: true })).toBeVisible(); await expect(second.getByText('1/20 automatic turns', { exact: true })).toBeVisible();
    const run = (await state(request)).runs.find((r) => r.id === record.id)!;
    expect(run.automaticTurns).toBe(1); expect((await state(request)).executions.filter((e) => e.runId === run.id)).toHaveLength(1);
  } finally { await second.close(); }
});
test('plain Send on main starts a standalone instruction even with automatic continuation selected', async ({ page, request }) => {
  await unlock(page); await editSettings(page); await expect(page.getByLabel('Automatic collaboration after the initial review')).toBeChecked();
  await chooseAfter(page, 'nothing');
  await page.getByLabel('Instruction for Codex', { exact: true }).fill('Commit the staged fix');
  await page.getByRole('button', { name: 'Send Codex', exact: true }).click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('DELIVERED');
  const current = await state(request); const run = current.runs.find((r) => r.status === 'running')!;
  expect(run.standalone).toMatchObject({ agentId: 'codex', text: 'Commit the staged fix', policy: 'peer' });
  expect(run.stage).toBeUndefined(); expect(run.autoContinue).toBe(false);
  await complete(request, run.currentCommandId);
  const finished = await state(request);
  expect(finished.runs.find((r) => r.id === run.id)!.status).toBe('completed');
  expect(finished.commands.filter((command) => command.runId === run.id)).toHaveLength(1);
});
test('pause and takeover are distinct and uncertain transport is not retried', async ({ page }, info) => {
  await unlock(page); await chooseAfter(page, 'nothing'); await page.getByLabel('Instruction for Codex', { exact: true }).fill('mock:uncertain');
  await page.getByRole('button', { name: 'Send Codex', exact: true }).click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('UNCERTAIN');
  const activity = page.getByRole('region', { name: 'Activity', exact: true });
  const toggle = activity.getByRole('button', { name: 'Expand Activity' });
  const summary = activity.getByRole('group', { name: 'Controller run' });
  await expect(toggle).toBeVisible();
  await expect(summary.getByRole('heading', { name: 'Controller paused' })).toBeVisible();
  await expect(summary.locator('.badge')).toHaveText(['STANDALONE', '0/20 automatic turns']);
  expect(await activity.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (info.project.name === 'desktop') {
    const button = (await toggle.boundingBox())!, run = (await summary.boundingBox())!;
    expect(run.x).toBeGreaterThanOrEqual(button.x + button.width);
    expect(run.height).toBeLessThanOrEqual(button.height);
  }
  // The card says which command it owns, so a paused run is recognisable without guessing.
  await expandActivity(page);
  await expect(page.getByRole('region', { name: 'Who controls the agents' })).toContainText('Codex: “mock:uncertain”');
  await expect(page.locator('#run-panel')).toContainText('Codex'); await expect(page.locator('#run-panel')).toContainText('The controller is paused, not the agents'); await openAccess(page);
  await expect(page.getByRole('button', { name: 'Pause the controller', exact: true })).toHaveCount(0); // already paused: nothing to pause again
  // The notes say what taking control cannot undo; its one confirmation lists the steps.
  await expect(page.getByRole('list', { name: 'What to notice' })).toContainText('may still be working');
  await takeControl(page);
  await expect(page.getByRole('region', { name: 'Who controls the agents' })).toHaveCount(0); await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Nothing was replayed');
});
test('a rejected completion does not label the active pane with an older accepted outcome', async ({ page, request }) => {
  const previous = crypto.randomUUID();
  await post(request, 'commands', { requestId: previous, agentId: 'codex', kind: 'relay', confirmReady: true });
  await complete(request, previous, 'accept_without_improvement', 'Previous accepted review.');
  await unlock(page); await showSurface(page, 'Terminal');
  await expect(page.getByText('accept_without_improvement: Previous accepted review.', { exact: true })).toBeVisible();

  const currentId = crypto.randomUUID();
  await post(request, 'commands', { requestId: currentId, agentId: 'codex', kind: 'relay', confirmReady: true });
  const current = await state(request); const execution = current.executions.find((e) => e.commandId === currentId)!;
  const session = current.sessions.find((s) => s.id === 'codex')!;
  // A replaced pane process is a different physical worker; its completion is rejected. (A new chat in the same CLI is not.)
  await post(request, 'events', { source: 'codex', event: 'turn_complete', commandId: currentId,
    paneId: session.identity.paneId, socketPath: session.identity.socketPath, identity: { ...session.identity, panePid: '999999' },
    sessionId: 'test-codex', sourceTurnId: `turn-${currentId}`, prompt: execution.wireText,
    settled: true, backgroundState: 'clear', outcome: 'accept_without_improvement', reason: 'Current rejected review.' });

  await expandActivity(page); const active = page.getByRole('region', { name: 'Who controls the agents' });
  await expect(active.getByText('Worker instance changed. Reconcile and re-register before continuing.', { exact: true })).toBeVisible();
  await expect(page.getByText('accept_without_improvement: Previous accepted review.', { exact: true })).toHaveCount(0);
  await expect(page.getByText('accept_without_improvement: Current rejected review.', { exact: true })).toHaveCount(0);
});
test('unknown Claude background status pauses instead of treating a response as idle', async ({ page, request }) => {
  await unlock(page); await openCard(page, 'Claude Code');
  await page.getByRole('button', { name: 'Stage-relay review by Claude Code ↗', exact: true }).click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('DELIVERED');
  const current = await state(request); const run = current.runs.find((r) => r.status === 'running')!;
  const session = current.sessions.find((s) => s.id === 'claude')!;
  const lifecycle = { source: 'claude', commandId: run.currentCommandId, paneId: session.identity.paneId,
    socketPath: session.identity.socketPath, identity: session.identity, sessionId: 'test-claude', sourceTurnId: `turn-${run.currentCommandId}`,
    prompt: current.executions.find((e) => e.commandId === run.currentCommandId)!.wireText, settled: true, backgroundState: 'unknown' };
  await post(request, 'events', { ...lifecycle, event: 'turn_started' });
  await post(request, 'events', { ...lifecycle, event: 'turn_complete', outcome: 'accept_and_improve' });
  await expect(page.getByRole('heading', { name: /^Controller paused/ })).toBeVisible();
  await expandActivity(page);
  await expect(page.getByText('Completion or background-work state is unknown; inspect the workers.', { exact: true })).toBeVisible();
});
test('a finished run of forgotten agents leaves the Status headline but stays in Command history', async ({ page, request }) => {
  // Pin the project checkout first so the console does not silently follow the first discovered session after the reset.
  await unlock(page); await openTab(page, 'Projects'); await editWorkspace(page, 'project'); await openTab(page, 'Console');
  await page.getByRole('button', { name: 'Stage-relay review by Codex ↗', exact: true }).click();
  const run = (await state(request)).runs.find((r) => r.status === 'running')!;
  await complete(request, run.currentCommandId, 'accept_without_improvement');
  // A finished command is not the console's centre: it sits inside Control access, collapsed until opened.
  await expect(page.getByRole('button', { name: 'Access · you', exact: true })).toBeVisible(); await openAccess(page);
  const status = page.getByRole('region', { name: 'Control access', exact: true }).locator('details.latest-run');
  await expect(status).toContainText('COMPLETED · 0/20 automatic turns'); await expect(status).toContainText('Codex ⇄ Claude Code');
  await expect(status).not.toHaveAttribute('open', /.*/);
  // Forgetting the agents does not delete the run; the same live panes come back as new discovered identities.
  await post(request, 'workspaces/reset', { repository: '/demo/project', confirmReady: true }); await showSurface(page, 'Terminal');
  await expect(page.getByLabel('demo native output').first()).toBeVisible(); await expect(await worktreeDetails(page)).toContainText('/demo/project');
  await expect(status).toHaveCount(0); await expect(page.locator('details.latest-run')).toHaveCount(0);
  await openHistory(page);
  await expect(page.locator('details.history')).toContainText('relay');
});
test('reset clears saved names and selection without hiding live agents or touching other workspaces', async ({ page, request }) => {
  await post(request, 'pairs', { name: 'Main review', sessions: ['codex', 'claude'] });
  await post(request, 'sessions', { paneId: '%3', label: 'Other Codex' });
  await unlock(page); await openTab(page, 'Projects'); await editWorkspace(page, 'other');
  const detail = workspace(page, 'other');
  await detail.getByRole('button', { name: 'Reset other', exact: true }).click();
  await expect(detail).toContainText('Reset saved names and group selection on this checkout?');
  await detail.getByRole('button', { name: 'Keep', exact: true }).click();
  await expect(detail.getByRole('button', { name: 'Confirm reset other', exact: true })).toHaveCount(0);
  await expect(detail.getByLabel('Name for Codex %3')).toHaveValue('Other Codex');
  await detail.getByRole('button', { name: 'Reset other', exact: true }).click();
  await detail.getByRole('button', { name: 'Confirm reset other', exact: true }).click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Reset other: cleared 1 saved name(s) and 0 group setting(s)');
  await expect(detail.getByLabel('Name for Codex %3')).toHaveValue('demo');
  await expect(detail.getByLabel('Include demo')).toBeChecked();
  // Only that checkout was forgotten: the project workspace keeps its agents and group, and history is untouched.
  const after = await state(request);
  expect(after.sessions.filter((session) => session.repository === '/demo/project').map((s) => s.id)).toEqual(['codex', 'claude']); expect(after.pairs.map((p) => p.id)).toEqual(['main-review']);
  expect(after.panes.find((pane) => pane.identity.paneId === '%3')!.registeredAs).toBeNull();
  await detail.getByLabel('Name for Codex %3').fill('Fresh Codex'); await detail.getByLabel('Name for Codex %3').press('Enter');
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('Renamed "demo" to "Fresh Codex"');
  await openTab(page, 'Console'); await expect(page.getByLabel('Fresh Codex native output')).toBeVisible();
});
test('checkboxes save solo, pair and larger groups without silently truncating selection', async ({ page, request }, info) => {
  await post(request, 'sessions', { paneId: '%3', label: 'Third' });
  const before = await state(request); const group = before.groups.find((candidate) => candidate.cwd === '/demo/project')!;
  const saved: { members: string[]; expectedRevision: number }[] = [];
  // This exercises browser selection only; the workflow suite validates real server-side updates.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    data.groups = data.groups.map((candidate: { id: string }) => candidate.id === group.id ? group : candidate);
    const third = data.sessions.find((session: { id: string }) => session.id === 'third');
    Object.assign(third, { repository: '/demo/project', cwd: '/demo/project' });
    await route.fulfill({ json: data });
  });
  await page.route('**/api/v1/workspaces', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    const other = data.workspaces.find((workspace: { cwd: string }) => workspace.cwd === '/demo/other');
    const third = other.agents.find((agent: { registeredAs: string }) => agent.registeredAs === 'third');
    other.agents = other.agents.filter((agent: { registeredAs: string }) => agent.registeredAs !== 'third');
    data.workspaces.find((workspace: { cwd: string }) => workspace.cwd === '/demo/project').agents.push(third);
    await route.fulfill({ json: data });
  });
  await page.route(`**/api/v1/groups/${group.id}`, async (route) => {
    const input = route.request().postDataJSON(); saved.push(input); group.members = input.members; group.revision++;
    await route.fulfill({ json: group });
  });
  await unlock(page); await openTab(page, 'Projects'); await editWorkspace(page, 'project');
  const detail = workspace(page, 'project');
  await expect(detail.getByRole('checkbox')).toHaveCount(3);
  await expect(detail.getByLabel('Include Codex', { exact: true })).toBeChecked();
  await expect(detail.getByLabel('Include Claude Code', { exact: true })).toBeChecked();
  const third = detail.getByLabel('Include Third', { exact: true });
  await whilePending(page, '**/api/v1/groups/*', async () => {
    await third.check();
    await expect(third).toHaveAttribute('aria-busy', 'true');
    await expect(detail.getByLabel('Include Codex', { exact: true })).not.toHaveAttribute('aria-busy', 'true');
  });
  await expect(third).not.toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => saved.length).toBe(1); expect(saved[0]!.members).toEqual(['codex', 'claude', 'third']);
  await expect(detail).toContainText('Group · 3 agents');
  await openTab(page, 'Console');
  await expect(page.getByText('Select one or two agents for this request.', { exact: false })).toBeVisible();
  const control = page.getByRole('region', { name: 'Control', exact: true });
  await expect(control.getByRole('button', { name: /^Send / })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Send Ctrl\+C to / })).toHaveCount(3);
  await page.getByRole('group', { name: 'Phase' }).getByRole('button', { name: 'Plan & Implement', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Plan setup' })).toContainText('currently requires exactly two agents');
  const planners = control.getByRole('group', { name: 'Planners' });
  await planners.getByLabel('Third').uncheck();
  await control.getByLabel('Task brief').fill('Plan with the first two agents.');
  await expect(control.getByRole('button', { name: 'Start Plan', exact: true })).toBeEnabled();
  expect(saved).toHaveLength(1);
  await openTab(page, 'Projects');
  await detail.getByLabel('Include Claude Code', { exact: true }).uncheck();
  await expect.poll(() => saved.length).toBe(2); expect(saved[1]!.members).toEqual(['codex', 'third']);
  await expect(page.getByLabel('Workspace group members')).toHaveText('Codex ⇄ Third');
  await detail.getByLabel('Include Third', { exact: true }).uncheck();
  await expect.poll(() => saved.length).toBe(3); await expect(detail).toContainText('Solo · 1 agent');
  await detail.getByLabel('Include Third', { exact: true }).check();
  await expect(detail).toContainText('Pair · 2 agents');
  await expect(detail.getByRole('button', { name: 'Create group', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Save selection', exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('workspace-selection.png'), fullPage: true });
});
test('two live agents can be changed to solo or an empty selection through real checkbox saves', async ({ page, request }) => {
  await unlock(page); await openTab(page, 'Projects'); await editWorkspace(page, 'project');
  const detail = workspace(page, 'project');
  await detail.getByLabel('Include Claude Code', { exact: true }).uncheck();
  await expect(detail).toContainText('Solo · 1 agent');
  // The summary is optimistic; wait for the save/refresh and the console's membership before using its controls.
  await expect(detail.getByLabel('Include Claude Code', { exact: true })).toBeEnabled();
  await openTab(page, 'Console');
  await expect(page.getByLabel('Claude Code native output')).toHaveCount(0);
  await editSettings(page); await expect(page.getByLabel('Collaboration', { exact: true })).toHaveValue('solo');
  await openTab(page, 'Projects'); await detail.getByLabel('Include Codex', { exact: true }).uncheck();
  await expect(detail).toContainText('Select at least one agent before starting.');
  await expect(detail.getByLabel('Include Codex', { exact: true })).toBeEnabled();
  await openTab(page, 'Console');
  await expect(page.getByRole('region', { name: 'Implementation settings' })).toContainText('Select at least one agent');
  // Empty membership still offers a way to choose agents, with no target, composer or readiness.
  const control = page.getByRole('region', { name: 'Control', exact: true });
  await expect(control.getByRole('button', { name: /^Send / })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Send Ctrl\+C to / })).toHaveCount(2);
  await expect(control.getByRole('button', { name: 'Choose agents' })).toBeVisible();
  await expect(control.getByLabel('First agent')).toHaveCount(0);
  await expect(control.locator('.pane-actions, textarea, input[type="checkbox"]')).toHaveCount(0);
  const current = await state(request); expect(current.groups.find((group) => group.cwd === '/demo/project')!.members).toEqual([]);
  expect(current.executions).toEqual([]);
  await page.reload(); await page.getByLabel('Host access token').fill(TOKEN); await page.getByRole('button', { name: 'Open console' }).click();
  await openTab(page, 'Projects'); await expandAgents(page, 'project');
  await expect(detail.getByLabel('Include Codex', { exact: true })).not.toBeChecked();
  await expect(detail.getByLabel('Include Claude Code', { exact: true })).not.toBeChecked();
});
test('with no saved registrations a workspace opens directly into a usable read-only console', async ({ page, request }) => {
  for (const id of ['codex', 'claude']) expect((await request.delete(`/api/v1/sessions/${id}`, { headers })).ok()).toBe(true);
  await unlock(page, TOKEN, false);
  await openTab(page, 'Projects');
  await expect(page.getByRole('list', { name: 'Available projects' }).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Project project', exact: true }).click();
  await expect(page.locator('summary').filter({ hasText: '/demo/project' })).toContainText('Main checkout · main');
  await expandWorktree(page, 'project'); await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent console', exact: true })).toBeVisible();
  await expect(page.getByLabel('demo native output').first()).toBeVisible();
  await page.getByRole('button', { name: 'demo', exact: true }).nth(1).click();
  await expect(page.getByLabel('demo native output').last()).toBeVisible();
  const after = await state(request); expect(after.panes.every((pane) => !pane.registeredAs)).toBe(true);
  expect(after.executions).toEqual([]);
});
test('wrong token cannot read agent output', async ({ page }) => {
  await unlock(page, 'b'.repeat(64)); await expect(page.getByRole('alert').filter({ hasText: /access token/ })).toBeVisible();
  await expect(page.getByLabel('Codex native output')).toHaveCount(0);
});

test('the stale-agent warning offers a confirmed workspace reset when no run owns the checkout', async ({ page, request }, info) => {
  await post(request, 'sessions', { paneId: '%3', label: 'Other Codex' });
  const before = await state(request); const resets: unknown[] = [];
  // Only process-identity evidence is mocked; reset uses the real API and store.
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    data.instances = data.instances.map((instance: { agentId: string }) => ['codex', 'claude'].includes(instance.agentId) ? { ...instance, status: 'replaced' } : instance);
    await route.fulfill({ json: data });
  });
  page.on('request', (outgoing) => { if (outgoing.method() === 'POST' && outgoing.url().endsWith('/api/v1/workspaces/reset')) resets.push(outgoing.postDataJSON()); });
  await unlock(page);
  const warning = page.getByRole('button', { name: /^Details: CLI identity changed/ });
  const access = page.getByRole('region', { name: 'Control access', exact: true });
  await expect(warning).toHaveAttribute('aria-expanded', 'false');
  await expect(warning).toHaveAttribute('aria-controls', 'control-access');
  const arrow = () => warning.evaluate(button => getComputedStyle(button, '::before').content);
  expect(await arrow()).toContain('▸');
  await warning.click(); await expect(page.locator('#access-item-identity')).toBeFocused();
  await expect(warning).toHaveAttribute('aria-expanded', 'true');
  expect(await arrow()).toContain('▾');
  await warning.press('Enter'); await expect(access).toBeHidden(); await expect(warning).toBeFocused();
  await warning.press('Space'); await expect(access).toBeVisible();
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(warning).toBeFocused(); await expect(warning).toHaveAttribute('aria-expanded', 'false');
  await warning.click(); await expect(page.locator('.access-scope')).toContainText('workflow held by you');
  await expect(page.getByRole('button', { name: /^(Pause the controller|Take control…)$/ })).toHaveCount(0);
  // The warning explains; the reset itself is confirmed once, in Control access.
  await expect(page.locator('.checkout-alerts').getByRole('button', { name: 'Reset workspace…', exact: true })).toHaveCount(0);
  await expect(page.locator('#access-item-identity')).toContainText('resetting the workspace');
  const reset = (await openAccess(page)).getByRole('group', { name: 'Workspace reset' });
  await reset.getByRole('button', { name: 'Reset workspace…', exact: true }).click();
  await expect(reset).toContainText('Files, commits, running CLIs and command history are kept');
  await access.getByRole('button', { name: 'Close', exact: true }).click(); await openAccess(page);
  await expect(reset.getByRole('button', { name: 'Confirm workspace reset' })).toHaveCount(0);
  await reset.getByRole('button', { name: 'Reset workspace…', exact: true }).click();
  await reset.getByRole('button', { name: 'Keep configuration', exact: true }).click(); expect(resets).toHaveLength(0);
  await reset.getByRole('button', { name: 'Reset workspace…', exact: true }).click();
  await selectAgent(page, 'Claude Code');
  await expect(reset.getByRole('button', { name: 'Confirm workspace reset', exact: true })).toHaveCount(0);
  await reset.getByRole('button', { name: 'Reset workspace…', exact: true }).click();
  await page.screenshot({ path: info.outputPath('inline-workspace-reset.png'), fullPage: true });
  await reset.getByRole('button', { name: 'Confirm workspace reset', exact: true }).click();
  await expect(page.locator('.feedback[role="status"]:visible')).toContainText('cleared 2 saved name(s)'); await expect(warning).toHaveCount(0);
  expect(resets).toEqual([{ repository: '/demo/project', confirmReady: true }]);
  const after = await state(request);
  expect(after.panes.filter((pane) => ['%0','%1'].includes(pane.identity.paneId)).every((pane) => !pane.registeredAs)).toBe(true);
  expect(after.sessions.find((session) => session.id === 'other-codex')!.label).toBe('Other Codex');
  expect(after.commands.map((command) => command.id)).toEqual(before.commands.map((command) => command.id));
});
test('the inline reset stays blocked while a run owns the checkout and points to takeover', async ({ page, request }) => {
  const id = crypto.randomUUID();
  await post(request, 'commands', { requestId: id, agentId: 'codex', kind: 'instruction', text: 'Fixture work', confirmReady: true });
  await page.route('**/api/v1/state', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    data.instances = data.instances.map((instance: { agentId: string }) => instance.agentId === 'codex' ? { ...instance, status: 'replaced' } : instance);
    await route.fulfill({ json: data });
  });
  await unlock(page);
  const warning = page.getByRole('button', { name: /^Details: CLI identity changed/ });
  await warning.click(); await expect(page.locator('.access-scope')).toContainText('workflow held by system');
  const reset = (await openAccess(page)).getByRole('group', { name: 'Workspace reset' });
  await expect(reset.getByRole('button', { name: 'Reset workspace…', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Take control…', exact: true })).toBeVisible();
  await complete(request, id, 'accept_without_improvement');
  await expect(reset.getByRole('button', { name: 'Reset workspace…', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: /^(Pause the controller|Take control…)$/ })).toHaveCount(0);
});
