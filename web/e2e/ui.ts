import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { WorkspaceDiscovery } from '../src/contracts/workflow';
/** Opens a disclosure by its summary text unless it is already open; a remembered open state must not be toggled closed. */
export async function expand(scope: Page | Locator, summary: string | RegExp) {
  const toggle = scope.locator('summary').filter({ hasText: summary }).first();
  if (!await toggle.evaluate((element) => (element.parentElement as HTMLDetailsElement).open)) await toggle.click();
}
/** Chooses a worktree in the Console's one worktree selector by its directory (each option's title). Navigation only. */
export async function chooseWorktree(page: Page, path: string) {
  const select = page.getByRole('combobox', { name: 'Switch worktree' });
  const value = await select.locator(`option[title="${path}"]`).first().getAttribute('value');
  await select.selectOption(value!);
}
/** Opens a worktree's controls while preserving an already expanded card and its form state. */
export async function expandWorktree(page: Page, name: string) {
  const toggle = page.getByLabel(`Worktree ${name}`, { exact: true });
  if (!await toggle.evaluate(element => (element.parentElement as HTMLDetailsElement).open)) await toggle.locator('.workspace-title').click();
}
/** Opens a worktree card and selects its Agents tab. */
export async function expandAgents(page: Page, name: string) {
  await expandWorktree(page, name);
  const card = page.getByRole('list', { name: 'Available worktrees' }).getByRole('listitem').filter({ has: page.getByLabel(`Worktree ${name}`, { exact: true }) });
  await card.getByRole('tab', { name: 'Agents', exact: true }).click();
}
/** Opens the next run's settings editor for the phase on screen unless it is already open. */
export async function editSettings(page: Page) {
  const toggle = page.getByRole('region', { name: /^(Implementation|Plan) settings$/ }).getByRole('button', { name: 'Run settings', exact: true });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}
export async function worktreeDetails(page: Page) {
  const toggle = page.getByRole('button', { name: 'Worktree details', exact: true });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  return page.getByRole('region', { name: 'Worktree details', exact: true });
}

export async function recheckConsole(page: Page) {
  const direct = page.getByRole('button', { name: 'Recheck', exact: true }).first();
  if (await direct.count()) { await direct.click(); return; }
  const previous = await page.locator('.context-bar button[aria-controls][aria-expanded="true"]').evaluateAll(buttons => buttons[0]?.getAttribute('aria-controls') ?? null);
  const panel = await worktreeDetails(page);
  await panel.getByRole('button', { name: 'Recheck', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Recheck', exact: true })).toBeEnabled();
  const restore = previous && page.locator(`.context-bar button[aria-controls="${previous}"]`);
  if (restore && await restore.count()) await restore.click();
}

export async function chooseLayout(page: Page, layout: 'Focus' | 'Parallel') {
  await page.getByRole('group', { name: 'Pane layout' }).getByRole('button', { name: layout, exact: true }).click();
}

export async function revealTerminalTools(card: Locator) {
  const more = card.getByRole('button', { name: 'More terminal tools', exact: true });
  if (await more.isVisible() && await more.getAttribute('aria-expanded') !== 'true') await more.click();
}

export async function checkoutAgents(page: Page) {
  const toggle = page.getByRole('button', { name: /^Agents \(\d+\)$/ });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  return page.getByRole('region', { name: 'Agents in this checkout' });
}
export async function selectAgent(page: Page, name: string) {
  const picker = page.getByRole('combobox', { name: 'Focused agent' });
  if (await picker.count()) await picker.selectOption({ label: name });
  else await pane(page, name).getByRole('button', { name, exact: true }).click();
}
export const activeControl = (page: Page) => page.locator('.control-pane, article.pane.active .control-agent').filter({ visible: true });
export const paneTabs = (page: Page) => page.locator('article.pane.active').getByRole('tablist', { name: /^View for / });
/** Selects an agent and opens that agent's controls outside Plan. This revokes readiness. */
export async function openCard(page: Page, name: string) {
  await selectAgent(page, name);
  await showSurface(page, 'Control');
  return page.getByRole('region', { name: `Actions for ${name}`, exact: true });
}
/** Outside Plan, switches only the selected agent’s pane. */
export async function showSurface(page: Page, surface: 'Terminal' | 'Control') {
  const button = paneTabs(page).getByRole('tab', { name: surface, exact: true });
  if (await button.evaluateAll(buttons => buttons.some(button => button.getAttribute('aria-selected') === 'false'))) await button.click();
}
/** Opens Agents on one kind and, optionally, one of that kind's sections. Navigation only: it starts, sends and approves nothing. */
export async function openAgents(page: Page, kind: 'Workspace agents' | 'Helper' | 'Background assistant' | 'CLI installations', section?: string) {
  await page.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Agents', exact: true }).click();
  // The Background kind's name also carries its count of items not yet seen.
  await page.getByRole('navigation', { name: 'Agent kinds' }).getByRole('button', { name: kind }).click();
  if (section) await page.getByRole('navigation', { name: kind === 'Workspace agents' ? 'Workspace agent sections' : kind === 'Helper' ? 'Helper sections' : 'Background assistant sections' })
    .getByRole('button', { name: section, exact: true }).click();
}
/** An accepted command returns the recipient to Terminal. Waits for that switch, then shows Control to inspect what the command left
 * there. The switch is view state only and revokes readiness. */
export async function backToControl(page: Page) {
  await expect(paneTabs(page).getByRole('tab', { name: 'Terminal', exact: true })).toHaveAttribute('aria-selected', 'true');
  await showSurface(page, 'Control');
}
/** Opens the selected worktree's Control access, navigating to Console if needed. Opening the panel itself changes no run or confirmation. */
export async function openAccess(page: Page) {
  const consoleTab = page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true });
  if (await consoleTab.getAttribute('aria-pressed') !== 'true') await consoleTab.click();
  const entry = page.getByRole('button', { name: /^Control access · / });
  if (await entry.getAttribute('aria-expanded') !== 'true') await entry.click();
  return page.getByRole('region', { name: 'Control access', exact: true });
}
/** The readiness check for the action on screen: beside the selected card's actions in Control, which this shows. The same check
 * acknowledges every hold the action overrides. By default the agent card's check: Ready to send on main or the default branch, where no
 * committed implementation is offered, and Ready for implementation elsewhere. */
export async function readiness(page: Page, label?: string) {
  await showSurface(page, 'Control');
  const control = activeControl(page);
  return label ? control.getByRole('checkbox', { name: label, exact: true }) : control.getByRole('checkbox', { name: /^Ready (for implementation|to send)$/ });
}
/** Takes control in Control access: one confirmation that lists its steps, then those steps in order. */
export async function takeControl(page: Page) {
  const access = await openAccess(page);
  await access.getByRole('group', { name: 'Take control' }).getByRole('button', { name: 'Take control…', exact: true }).click();
  await access.getByRole('region', { name: 'Confirm take control' }).getByRole('button', { name: 'Take control now', exact: true }).click();
}
/** An agent's pane by attribute, so a pane hidden by Focus or the phone layout can still be asserted on. */
export const pane = (page: Page, name: string) => page.locator(`article[aria-label="${name} pane"]`);
/** Opens Control access (takeover, recovery, the last run) and, while a run owns the checkout, the Run panel with its details and
 * decisions; the run's status and next step stay in the toolbar. A run that just started appears with the next state poll. */
export async function openController(page: Page) {
  const access = await openAccess(page);
  const details = page.getByRole('button', { name: 'Run details', exact: true });
  await details.waitFor({ timeout: 3000 }).catch(() => {});
  if (await details.count() && await details.getAttribute('aria-expanded') !== 'true') await details.click();
  return access;
}
/** Saved Collaboration settings persist on the host across tests; each test starts from the defaults. */
export const DEFAULT_PREFERENCES = { automatic: true, turnLimit: 20, pauseOnObjection: false, trackLog: false, logPath: 'RELAY-LOG.jsonl' };
export async function resetPreferences(request: APIRequestContext) {
  const headers = { Authorization: `Bearer ${'a'.repeat(64)}` };
  const discovery = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  for (const project of discovery.projects ?? []) if (project.preferences) {
    const response = await request.post('/api/v1/projects/preferences', { headers, data: { projectId: project.id, expectedRevision: project.preferences.revision, plan: DEFAULT_PREFERENCES, implementation: DEFAULT_PREFERENCES } });
    expect(response.ok()).toBe(true);
  }
}
/** Chooses the After-send follow-up in a card with the instruction left empty, so the primary button becomes the hand-off of the
 * current changes as they stand (Commit current changes …). */
export async function handOff(card: Locator, mode: 'commit' | 'commit_relay') {
  await card.getByLabel(/^Instruction for /).fill(''); await card.getByLabel('After send').selectOption(mode);
}

/** Viewing may open/resize/close observation transports. Grants, byte input, stop,
 * reconciliation and every workflow mutation remain visible to navigation tests. */
export function observationTransport(url: string) {
  return /^\/api\/v1\/terminals(?:\/[a-f0-9-]+\/(?:resize|close))?$/.test(new URL(url).pathname);
}

export async function openThemePicker(page: Page) {
  await page.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Console preferences' }).click();
  return page.getByRole('group', { name: 'Color theme', exact: true });
}
