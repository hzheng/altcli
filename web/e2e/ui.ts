import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { WorkspaceDiscovery } from '../src/contracts/workflow';
/** Keep the next response pending while checking feedback, then resume the usual fixture or server. */
export async function whilePending(page: Page, url: string, check: () => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url, async route => { await gate; await route.fallback(); }, { times: 1 });
  try { await check(); } finally { release(); }
}

/** Opens a disclosure by its summary text unless it is already open; a remembered open state must not be toggled closed. */
export async function expand(scope: Page | Locator, summary: string | RegExp) {
  const toggle = scope.locator('summary').filter({ hasText: summary }).first();
  if (!await toggle.evaluate((element) => (element.parentElement as HTMLDetailsElement).open)) await toggle.click();
}
export async function expandActivity(page: Page) {
  const activity = page.getByRole('button', { name: /^(Expand|Collapse) Activity$/ });
  if (await activity.getAttribute('aria-expanded') === 'false') await activity.click();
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
  const status = page.getByRole('status', { name: 'Worktree details', exact: true });
  if (await page.evaluate(() => matchMedia('(hover: none)').matches)) await status.tap();
  else await status.hover();
  const help = page.locator('.worktree-facts').getByRole('tooltip');
  await expect(help).toBeVisible();
  return help;
}

export async function recheckConsole(page: Page) {
  const button = page.getByRole('button', { name: 'Recheck', exact: true }).first();
  await button.click();
  await expect(button).toBeEnabled();
}

export async function chooseLayout(page: Page, layout: 'Focus' | 'Parallel') {
  const controls = page.getByRole('group', { name: 'Pane layout' });
  const side = controls.getByRole('button', { name: 'Side by side' });
  const button = layout === 'Focus' ? controls.getByRole('button', { name: 'Focus mode' })
    : await side.isDisabled() ? controls.getByRole('button', { name: 'Stacked' }) : side;
  if (await button.getAttribute('aria-pressed') !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

export async function revealTerminalTools(card: Locator) {
  const more = card.getByRole('button', { name: 'More terminal tools', exact: true });
  if (await more.isVisible() && await more.getAttribute('aria-expanded') !== 'true') await more.click();
}

export async function checkoutAgents(page: Page) {
  const toggle = page.locator('.terminal-stage').getByRole('button', { name: /^Status \(\d+\)$/ });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  return page.getByRole('region', { name: 'Agents in this checkout' });
}
export async function selectAgent(page: Page, name: string) {
  const tabs = page.getByRole('tablist', { name: 'Agent terminals' });
  if (await tabs.count()) await tabs.getByRole('tab', { name, exact: true }).click();
  else await pane(page, name).getByRole('button', { name, exact: true }).click();
}
export const activeControl = (page: Page) => page.getByRole('region', { name: 'Control', exact: true });
/** Choose the action target independently of the terminal being observed. */
export async function openCard(page: Page, name: string) {
  const control = activeControl(page);
  await expect(control).toBeVisible();
  const actor = control.getByRole('combobox', { name: 'First agent' });
  if (await actor.count()) await actor.selectOption({ label: name });
  else {
    const action = control.getByRole('button', { name: `Review existing changes with ${name}`, exact: true })
      .or(control.getByRole('button', { name: `Work with ${name}`, exact: true }));
    if (await control.locator('.control-agents').count()) await selectAgent(page, name);
    else {
      const target = control.getByRole('region', { name: `Actions for ${name}`, exact: true });
      await expect(target.or(action)).toBeVisible();
      if (!await target.count()) await action.click();
    }
  }
  return control.getByRole('region', { name: `Actions for ${name}`, exact: true });
}
export async function showSurface(page: Page, surface: 'Terminal' | 'Control') {
  const panel = surface === 'Control' ? activeControl(page) : page.getByRole('region', { name: 'Agent output' });
  await panel.scrollIntoViewIfNeeded();
  await panel.focus();
}
/** Opens Agents on one kind and, optionally, one of that kind's sections. Navigation only: it starts, sends and approves nothing. */
export async function openAgents(page: Page, kind: 'Workspace agents' | 'Helper' | 'Background assistant' | 'CLI installations', section?: string) {
  await page.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Agents', exact: true }).click();
  // The Background kind's name also carries its count of items not yet seen.
  await page.getByRole('navigation', { name: 'Agent kinds' }).getByRole('button', { name: kind }).click();
  if (section) await page.getByRole('navigation', { name: kind === 'Workspace agents' ? 'Workspace agent sections' : kind === 'Helper' ? 'Helper sections' : 'Background assistant sections' })
    .getByRole('button', { name: section, exact: true }).click();
}
export async function backToControl(page: Page) {
  await expect(page.getByRole('region', { name: 'Agent output' })).toBeVisible();
  await showSurface(page, 'Control');
}
/** Opens the selected worktree's Control access, navigating to Console if needed. Opening the panel itself changes no run or confirmation. */
export async function openAccess(page: Page) {
  const consoleTab = page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true });
  if (await consoleTab.getAttribute('aria-pressed') !== 'true') await consoleTab.click();
  const entry = page.getByRole('button', { name: /^(Access|Control access) · / });
  if (await entry.getAttribute('aria-expanded') !== 'true') await entry.click();
  return page.getByRole('region', { name: 'Control access', exact: true });
}
/** Readiness belongs to the shared action in Control. */
export async function readiness(page: Page, label?: string) {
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
/** The After send radio group of an agent card, or one radio by value: by name, "Commit" also matches "Squash to last commit". */
export function afterSend(scope: Locator | Page, choice?: 'nothing' | 'squash' | 'commit') {
  const group = scope.getByRole('radiogroup', { name: 'After send' });
  return choice ? group.locator(`input[value="${choice}"]`) : group;
}
export async function chooseAfter(card: Locator | Page, mode: 'nothing' | 'stage_relay' | 'commit' | 'commit_relay') {
  await afterSend(card, mode.startsWith('commit') ? 'commit' : 'nothing').check();
  const relay = card.getByRole('checkbox', { name: 'Relay', exact: true });
  const checked = mode.endsWith('_relay');
  if (checked || await relay.count()) await relay.setChecked(checked);
}
/** Chooses the After-send follow-up in a card with the instruction left empty, so the primary button becomes the hand-off of the
 * current changes as they stand (Commit current changes …). */
export async function handOff(card: Locator, mode: 'commit' | 'commit_relay') {
  await card.getByLabel(/^Instruction for /).fill(''); await chooseAfter(card, mode);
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

/** Matched views of the mock host. Change only the CSS palette, never the saved browser preference. */
export async function captureViews(page: Page, name: string) {
  const root = page.locator('html');
  const saved = await root.getAttribute('data-theme');
  try {
    for (const scheme of ['altcli-light', 'altcli-classic']) {
      await root.evaluate((el, value) => el.dataset.theme = value, scheme);
      await page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`), fullPage: true, animations: 'disabled' });
    }
  } finally {
    await root.evaluate((el, value) => value === null ? el.removeAttribute('data-theme') : el.setAttribute('data-theme', value), saved);
  }
}
