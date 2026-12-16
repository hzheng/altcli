import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type { AttentionFeed, AttentionItem } from '../src/contracts/attention';
import { BACKGROUND_LIMITS, type BackgroundView } from '../src/contracts/background';
import type { WorkflowState, WorkspaceDiscovery } from '../src/contracts/workflow';
import type { CliInstallation, CliUpgrade } from '../src/contracts/cli-defaults';
import { worktreeDetails, openAgents, resetPreferences, whilePending } from './ui';
const TOKEN = 'a'.repeat(64);
const headers = { Authorization: `Bearer ${TOKEN}` };
const MAIN = { branch: 'main', head: 'a'.repeat(40) };
test.describe.configure({ mode: 'serial' });
async function state(request: APIRequestContext): Promise<WorkflowState> {
  const response = await request.get('/api/v1/state', { headers }); expect(response.ok()).toBe(true); return response.json();
}
async function post(request: APIRequestContext, path: string, data: object) {
  const response = await request.post(`/api/v1/${path}`, { headers, data }); expect(response.ok()).toBe(true); return response.json();
}
async function unlock(page: Page, path = '/') {
  await page.goto(path); await page.getByLabel('Host access token').fill(TOKEN); await page.getByRole('button', { name: 'Open console' }).click();
  await expect(page.getByRole('navigation', { name: 'Sections', exact:true }).getByRole('button', { pressed: true })).toHaveCount(1);
}
/** Every request the page sends except reads and the one acknowledgement under test. Navigation must add none. */
function effects(page: Page) {
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() !== 'GET' && !r.url().endsWith('/api/v1/attention') && !r.url().includes('/terminals')) sent.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  return sent;
}
test.beforeEach(async ({ request }) => {
  await resetPreferences(request);
  // Supported API operations only: end owned runs, then register the simulated main checkout's two agents.
  const current = await state(request);
  for (const run of current.runs.filter((r) => ['running', 'waiting', 'paused'].includes(r.status))) await post(request, 'runs', { runId: run.id, action: 'takeover', confirmReady: true });
  for (const repository of [...new Set(current.sessions.map((s) => s.repository))]) await post(request, 'workspaces/reset', { repository, confirmReady: true });
  await post(request, 'sessions', { paneId: '%0', label: 'Codex' }); await post(request, 'sessions', { paneId: '%1', label: 'Claude' });
});

test('edit a live default, confirm a simulated upgrade in its dialog and restore PATH', async ({page,request})=>{
  await unlock(page); await openAgents(page,'CLI installations');
  const tabs=page.getByRole('tablist',{name:'CLI tools'});
  await expect(tabs.getByRole('tab')).toHaveText([/^Codex/,/^Claude Code/,/^Antigravity CLI/]);
  await tabs.getByRole('tab',{name:'Codex'}).focus(); await page.keyboard.press('End');
  await expect(tabs.getByRole('tab',{name:'Antigravity CLI'})).toBeFocused();
  await expect(tabs.getByRole('tab',{name:'Antigravity CLI'})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('region',{name:'Codex',exact:true})).toBeHidden();
  const card=page.getByRole('region',{name:'Antigravity CLI',exact:true});
  try {
    await card.getByRole('button',{name:'Edit path'}).click();
    await card.getByLabel('Default launcher path').fill('/test tools/agy');
    const save=card.getByRole('button',{name:'Save path'});
    await whilePending(page,'**/api/v1/cli-installations/agy',async()=>{
      await save.click();
      await expect(save).toHaveAttribute('aria-busy','true');
      await expect(page.getByRole('status',{name:'Command activity'})).toContainText('Save path');
    });
    await expect(card).toContainText('Configured launcher');
    // The confirmation is a modal dialog: Escape dismisses it, and Confirm upgrade closes it.
    const dialog=page.getByRole('dialog',{name:'Upgrade Antigravity CLI'});
    await whilePending(page,'**/api/v1/cli-installations/agy/upgrades/preview',async()=>{
      await card.getByRole('button',{name:'Upgrade…'}).click();
      await expect(dialog.getByRole('status').locator('.command-spinner')).toBeVisible();
    });
    await expect(dialog).toContainText('antigravity-cli');
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden();
    await card.getByRole('button',{name:'Upgrade…'}).click();
    await dialog.getByRole('button',{name:'Confirm upgrade'}).click();
    await expect(dialog).toBeHidden();
    await expect(card).toContainText('Simulated upgrade');
    await card.getByRole('button',{name:'Use PATH'}).click();
    await expect(card).toContainText('Host PATH');
  } finally {
    const rows=await (await request.get('/api/v1/cli-installations',{headers})).json();
    const row=rows.find((item:{cli:string})=>item.cli==='agy');
    if(row.default.path)await request.patch('/api/v1/cli-installations/agy',{headers,data:{expectedRevision:row.default.revision,executable:null}});
  }
});

test('an unchanged installation shows one path under a collapsed Update status',async({page,request})=>{
  const rows:CliInstallation[]=await (await request.get('/api/v1/cli-installations',{headers})).json();
  const row=rows.find(r=>r.cli==='codex')!,version='0.177.3',target='/opt/homebrew/Caskroom/codex/0.177.3/bin/codex';
  const preview=await post(request,'cli-installations/codex/upgrades/preview',{});
  row.latest={preview:{...preview,target,version},status:'done',pid:1,processStart:null,startedAt:new Date().toISOString(),
    endedAt:new Date().toISOString(),exitCode:0,signal:null,message:'Upgrade command completed and launcher verified.',
    after:{target,version},outputTail:'The latest version is already installed.'};
  await page.route('**/api/v1/cli-installations',route=>route.fulfill({json:rows}));
  await unlock(page);await openAgents(page,'CLI installations');
  await page.getByRole('tablist',{name:'CLI tools'}).getByRole('tab',{name:/Codex/}).click();
  const feedback=page.getByRole('region',{name:'Codex',exact:true}).locator('.cli-upgrade');
  const toggle=feedback.getByText('Update status',{exact:true});
  await expect(feedback.getByRole('status')).toHaveText('No upgrade needed · 0.177.3 unchanged');
  await expect(feedback.locator('dl')).toBeHidden();
  await toggle.click();
  await expect(feedback.getByRole('term')).toHaveText(['Installed']);
  await expect(feedback.locator('code')).toHaveText([target]);
  await expect(feedback.getByText('The latest version is already installed.')).toBeVisible();
  await expect(feedback).not.toContainText('Upgrade done');
  await toggle.click();
  await expect(feedback.locator('dl')).toBeHidden();
  await expect(feedback.getByText('The latest version is already installed.')).toBeHidden();
});

test('upgrade progress and output stay by the button, with activity across sections', async ({page,request}) => {
  const rows: CliInstallation[] = await (await request.get('/api/v1/cli-installations',{headers})).json();
  const row = rows.find(r => r.cli === 'agy')!;
  row.latest = null;
  row.drift = [{id:'session',name:'Existing session',recorded:'/old/agy',next:row.resolved,busy:false}];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let result!: CliUpgrade;
  await page.route('**/api/v1/cli-installations', route => route.fulfill({json:rows}));
  await page.route('**/api/v1/cli-installations/agy/upgrades', async route => {
    await gate;
    const response = await route.fetch();
    result = {...await response.json(), after:{target:'/new/agy',version:'1.5.30'}, outputTail:'Updated Antigravity CLI'};
    // The mock updater finishes immediately. Hold its result back until the panel is closed.
    row.latest = {...result, status:'applying', endedAt:null, after:null, outputTail:'', message:'Confirmed upgrade reserved.'};
    await route.fulfill({response, json:row.latest});
  });
  await unlock(page); await openAgents(page,'CLI installations');
  await page.getByRole('tab',{name:'Antigravity CLI'}).click();
  const card = page.getByRole('region',{name:'Antigravity CLI',exact:true});
  const upgrade = card.getByRole('button',{name:'Upgrade…'});
  const feedback = card.locator('.cli-actions + .cli-upgrade');
  const activity = page.getByRole('status',{name:'Command activity'});
  await upgrade.click();
  const confirm = page.getByRole('button',{name:'Confirm upgrade'});
  try {
    await confirm.click();
    await expect(confirm).toHaveAttribute('aria-busy','true');
  } finally { release(); }
  await expect(feedback.getByRole('status')).toContainText('Upgrade in progress');
  await expect(feedback.locator('.command-spinner')).toBeVisible();
  await expect(upgrade).toBeDisabled();
  await expect(upgrade).toHaveAttribute('aria-busy','true');
  await expect(card.getByText('Existing session')).toBeVisible();
  await page.getByRole('navigation',{name:'Sections'}).getByRole('button',{name:'Projects'}).click();
  await expect(activity).toContainText('Upgrading Antigravity CLI');
  row.latest = result;
  await expect(activity).not.toContainText('Upgrading Antigravity CLI');
  await openAgents(page,'CLI installations');
  await expect(feedback).toContainText('Upgrade done');
  await expect(feedback.locator('.command-spinner')).toHaveCount(0);
  await expect(upgrade).toBeEnabled();
  await expect(upgrade).not.toHaveAttribute('aria-busy','true');
  await feedback.getByText('Update status',{exact:true}).click();
  await expect(feedback.getByRole('term')).toHaveText(['Before','After']);
  await expect(feedback.getByRole('heading',{name:'Updater output'})).toBeVisible();
  await expect(feedback.getByText('Updated Antigravity CLI')).toBeVisible();
});

test('an upgrade preview places a registered pane in its project and stays dismissible while the list refresh is pending', async ({page,request})=>{
  const discovery = await (await request.get('/api/v1/workspaces', {headers})).json() as WorkspaceDiscovery;
  const project = discovery.projects!.find(p => p.worktrees.some(w => w.path === '/demo/project'))!;
  const tree = project.worktrees.find(w => w.path === '/demo/project')!;
  // Holds the installation-list refresh that follows a preview; the preview itself is not held.
  const held: Route[] = []; let stall = false;
  await page.route('**/api/v1/cli-installations', route => { if (stall && route.request().method() === 'GET') held.push(route); else return route.continue(); });
  const release = async () => { stall = false; for (const route of held.splice(0)) await route.continue(); };
  try {
    await unlock(page); await openAgents(page,'CLI installations');
    await page.getByRole('tablist',{name:'CLI tools'}).getByRole('tab',{name:'Codex'}).click();
    const card = page.getByRole('region',{name:'Codex',exact:true}), dialog = page.getByRole('dialog',{name:'Upgrade Codex'});
    for (const dismiss of ['Cancel upgrade','Escape']) {
      stall = true;
      await card.getByRole('button',{name:'Upgrade…'}).click();
      // The registered Codex pane at /demo/project is listed under that project with its branch, not under Other sessions.
      const pane = dialog.getByRole('region',{name:project.name,exact:true}).getByRole('listitem').filter({has:page.getByText('Codex',{exact:true})});
      await expect(pane).toBeVisible();
      if (tree.branch) await expect(pane.locator('.branch-chip')).toHaveText(tree.branch);
      await expect(dialog.getByRole('region',{name:'Other sessions',exact:true}).getByText('Codex',{exact:true})).toHaveCount(0);
      await expect.poll(() => held.length).toBeGreaterThan(0);
      if (dismiss === 'Escape') await page.keyboard.press('Escape'); else await dialog.getByRole('button',{name:dismiss}).click();
      await expect(dialog).toBeHidden();
      await release();
      await expect(card.getByRole('button',{name:'Upgrade…'})).toBeEnabled();
    }
  } finally { await release(); }
});

test('a Helper profile inherits the shared path and can pin its own launcher', async ({page,request})=>{
  const rows = await (await request.get('/api/v1/cli-installations',{headers})).json();
  const prior = rows.find((i:{cli:string})=>i.cli==='codex').default;
  const update = await request.patch('/api/v1/cli-installations/codex',{headers,data:{executable:'/shared/codex',expectedRevision:prior.revision}});
  expect(update.ok()).toBe(true);
  try {
    await unlock(page);await openAgents(page,'Helper','Profiles');
    const form=page.getByRole('region',{name:'Helper profiles'});
    await form.getByRole('combobox',{name:'CLI',exact:true}).selectOption('codex');
    await expect(form.getByLabel('Helper command preview')).toContainText('/shared/codex');
    await form.getByRole('button',{name:'Override path'}).click();
    await form.getByRole('textbox',{name:/Executable override/}).fill('/pinned/codex');
    await expect(form.getByLabel('Helper command preview')).toContainText('/pinned/codex');
    await form.getByRole('button',{name:'Use CLI default'}).click();
    await expect(form.getByLabel('Helper command preview')).toContainText('/shared/codex');
  } finally {
    await request.patch('/api/v1/cli-installations/codex',{headers,data:{executable:prior.path,expectedRevision:prior.revision+1}});
  }
});

for(const scenario of ['linked profile','CLI default and parent shell exit','matching profile choice'])test(`Relaunch previews the ${scenario} and waits for confirmation`,async({page,request})=>{
  const adopted=scenario!=='linked profile',relink=scenario==='matching profile choice';
  const profileId=crypto.randomUUID(),args=['--sandbox','danger-full-access','--ask-for-approval','never','--no-daemon'];
  const profileChoices=relink?{preferredId:null,profiles:[{id:crypto.randomUUID(),label:'Review'},{id:profileId,label:'CX'}]}:undefined;
  const rows:CliInstallation[]=await (await request.get('/api/v1/cli-installations',{headers})).json();
  const row=rows.find(r=>r.cli==='codex')!,launchId=crypto.randomUUID(),id=crypto.randomUUID(),next=crypto.randomUUID();
  const destination={surface:'launch' as const,projectId:'project',worktreeId:'worktree',repository:'/demo/project',launchId};
  row.latest=null;row.currentSessions=[];
  row.drift=[{id:launchId,name:'CX-same-pane',next:'/new/codex',recorded:'/old/codex',busy:false,relaunch:true,destination,
    ...(adopted?{installedDefault:true as const}:{})}];
  const item={id:next,sessionName:'CX-same-pane',worktree:{root:destination.repository},profile:{label:'CX'},executable:'/new/codex',
    relaunch:{paneId:'%42',...(adopted?{installedDefault:!relink,exitShell:true}:{})},resume:{conversationId:id,args:[...(relink?args:['--no-daemon']),'resume',id]}};
  const requestId=crypto.randomUUID(),calls:string[]=[];
  await page.route('**/api/v1/cli-installations',route=>route.fulfill({json:rows}));
  await page.route('**/api/v1/launches/'+launchId+'/relaunch',route=>route.fulfill({json:{current:adopted?id:null,conversations:[{id,at:new Date().toISOString()}],profileChoices}}));
  await page.route('**/api/v1/launches/preview',route=>{
    calls.push('preview');
    expect(route.request().postDataJSON()).toEqual({projectId:'project',recreateLaunchIds:[launchId],resume:true,relaunch:true,conversationIds:{[launchId]:id},...(relink?{profileId}:{})});
    return route.fulfill({json:{requestId,digest:'reviewed',items:[item],blockers:[]}});
  });
  await page.route('**/api/v1/launches',route=>{
    if(route.request().method()==='GET')return route.continue();
    calls.push('confirm');
    expect(route.request().postDataJSON()).toEqual({requestId,previewDigest:'reviewed',confirm:true,resume:true,relaunch:true});
    return route.fulfill({json:{items:[{...item,status:'running'}]}});
  });
  await page.route('**/api/v1/recovery/run',route=>route.fulfill({json:[{launchId:next,conversation:'verified',conversationId:id}]}));
  await unlock(page);await openAgents(page,'CLI installations');
  await page.getByRole('tab',{name:/Codex/}).click();
  await page.getByRole('button',{name:'Relaunch…'}).click();
  const dialog=page.getByRole('dialog',{name:'Relaunch CX-same-pane'});
  const select=dialog.getByRole('combobox',{name:'Saved conversation'});
  if(adopted){
    await expect(select).toHaveValue(id);
    if(relink){
      const profiles=dialog.getByRole('combobox',{name:'Launch profile'});
      await expect(profiles).toHaveValue('');
      await expect(dialog.getByRole('button',{name:'Confirm relaunch'})).toHaveCount(0);
      expect(calls).toEqual([]);
      await whilePending(page,'**/api/v1/launches/preview',async()=>{
        await profiles.selectOption(profileId);
        await expect(profiles).toHaveAttribute('aria-busy','true');
        await expect(select).not.toHaveAttribute('aria-busy','true');
        await expect(dialog.locator('label .command-spinner')).toBeVisible();
      });
      await expect(profiles).not.toHaveAttribute('aria-busy','true');
      await expect(dialog).toContainText('links the CX profile');
      await expect(dialog.locator('pre')).toHaveText(JSON.stringify(['/new/codex',...args,'resume',id]));
    }else await expect(dialog).toContainText('installation default');
    await expect(dialog).toContainText('parent shell');
  }else{
    await expect(select).toHaveValue('');expect(calls).toEqual([]);
    await select.selectOption(id);
    await expect(dialog).toContainText('current CX profile');
  }
  await expect(dialog).toContainText('%42');await expect(dialog.locator('pre')).toContainText(id);
  expect(calls).toEqual(['preview']);
  await dialog.getByRole('button',{name:'Confirm relaunch'}).click();
  await expect(dialog.getByRole('status')).toContainText('Relaunched CX-same-pane with conversation '+id);
  expect(calls).toEqual(['preview','confirm']);
});

test('a shared database warning follows the user across tabs and clears on a fresh state read',async({page,request})=>{
  const snapshot=await state(request);
  snapshot.sharedDatabaseWarning='AltCLI on port 8788 shares this database with AltCLI on port 8787.';
  await page.route('**/api/v1/state',route=>route.fulfill({json:snapshot}));
  await unlock(page);
  const warning=page.getByRole('alert').filter({hasText:'shares this database'});
  await expect(warning).toContainText('8788');
  await openAgents(page,'CLI installations');
  await expect(warning).toContainText('8787');
  delete snapshot.sharedDatabaseWarning;
  await expect(warning).toHaveCount(0,{timeout:8000});
});

test('Relaunch reviews only the matching keyboard record and keeps unknown activity visible',async({page,request})=>{
  const snapshot=await state(request),rows:CliInstallation[]=await (await request.get('/api/v1/cli-installations',{headers})).json();
  const row=rows.find(r=>r.cli==='codex')!,launchId=crypto.randomUUID(),id=crypto.randomUUID(),now=new Date().toISOString();
  const destination={surface:'launch' as const,projectId:'project',worktreeId:'worktree',repository:'/demo/project',launchId};
  row.latest=null;row.drift=[];row.currentSessions=[{id:launchId,name:'CX-review',next:'/bin/codex',recorded:'/bin/codex',busy:false,relaunch:true,destination}];
  const manual=(root:string)=>({id:crypto.randomUUID(),scope:{root,gitDir:root+'/.git',indexPath:root+'/.git/index'},
    revision:4,bootId:'boot',clientInstanceId:'client',connectionId:'gone',generation:'g',target:{launchId},targets:[],
    live:false,reconciliationRequired:true,recoveryRequired:true,inputMayHaveOccurred:true,bytes:5,createdAt:now,updatedAt:now,
    reason:'Host restarted',panes:[],runs:[],writers:[]});
  const here=manual(destination.repository),other=manual('/demo/other');
  snapshot.manualSessions=[here,other];
  const calls:string[]=[];
  let idle=false;
  await page.route('**/api/v1/state',r=>r.fulfill({json:snapshot}));
  await page.route('**/api/v1/cli-installations',r=>r.fulfill({json:rows}));
  await page.route('**/api/v1/launches/'+launchId+'/relaunch',r=>idle
    ? r.fulfill({json:{current:id,conversations:[{id,at:now}]}})
    : r.fulfill({status:409,json:{error:{code:'UNKNOWN_ACTIVITY',message:'AltCLI cannot verify that Codex is idle.'}}}));
  await page.route('**/api/v1/terminals/reconcile',r=>{
    calls.push('review');
    expect(r.request().postDataJSON()).toMatchObject({manualSessionId:here.id,expectedRevision:5,confirmInspected:true});
    snapshot.manualSessions=[other];
    return r.fulfill({json:{...here,revision:6,reconciliationRequired:false}});
  });
  await page.route('**/api/v1/launches/preview',r=>{
    calls.push('preview');
    return r.fulfill({json:{requestId:crypto.randomUUID(),digest:'fresh',blockers:[],items:[{sessionName:'CX-review',
      worktree:{root:destination.repository},profile:{label:'CX'},executable:'/bin/codex',relaunch:{paneId:'%22'},resume:{conversationId:id,args:['--no-daemon','resume',id]}}]}});
  });
  await page.route('**/api/v1/launches',r=>{if(r.request().method()==='GET')return r.continue();calls.push('confirm');return r.abort();});
  await unlock(page);await openAgents(page,'CLI installations');
  await page.getByRole('tab',{name:/Codex/}).click();
  const open=page.getByRole('button',{name:'Relaunch…'}),dialog=page.getByRole('dialog',{name:'Relaunch CX-review'});
  await open.click();
  await expect(dialog).toContainText('off for /demo/project');
  await expect(dialog).not.toContainText('/demo/other');
  await expect(dialog.getByRole('alert')).toContainText('cannot verify');
  const accept=dialog.getByRole('checkbox'),review=dialog.getByRole('button',{name:'Acknowledge and recheck'});
  await accept.check();await dialog.getByRole('button',{name:'Cancel'}).click();
  await open.click();await expect(accept).not.toBeChecked();await expect(review).toBeDisabled();
  await accept.check();here.revision++;
  await expect(accept).not.toBeChecked();await expect(review).toBeDisabled();expect(calls).toEqual([]);
  await accept.check();await review.click();
  await expect(dialog).toContainText('Manual input review recorded.');
  await expect(dialog.getByRole('alert')).toContainText('cannot verify');
  await expect(dialog.getByRole('button',{name:'Confirm relaunch'})).toHaveCount(0);
  expect(calls).toEqual(['review']);
  idle=true;await dialog.getByRole('button',{name:'Recheck',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Confirm relaunch'})).toBeEnabled();
  expect(calls).toEqual(['review','preview']);
});

test('Relaunch continues without idle evidence only after the owner checks the terminal',async({page,request})=>{
  const rows:CliInstallation[]=await (await request.get('/api/v1/cli-installations',{headers})).json();
  const row=rows.find(r=>r.cli==='codex')!,launchId=crypto.randomUUID(),id=crypto.randomUUID(),now=new Date().toISOString();
  const destination={surface:'launch' as const,projectId:'project',worktreeId:'worktree',repository:'/demo/project',launchId};
  row.latest=null;row.drift=[];row.currentSessions=[{id:launchId,name:'CX-unknown',next:'/bin/codex',recorded:'/bin/codex',busy:false,relaunch:true,destination}];
  const calls:string[]=[];
  await page.route('**/api/v1/cli-installations',r=>r.fulfill({json:rows}));
  await page.route('**/api/v1/launches/'+launchId+'/relaunch*',r=>{
    const unverified=new URL(r.request().url()).searchParams.get('activity')==='unverified';
    calls.push(unverified?'options-unverified':'options');
    return unverified?r.fulfill({json:{current:id,conversations:[{id,at:now}]}})
      :r.fulfill({status:409,json:{error:{code:'UNKNOWN_ACTIVITY',message:'AltCLI cannot verify that Codex is idle.'}}});
  });
  await page.route('**/api/v1/launches/preview',r=>{
    calls.push('preview');
    expect(r.request().postDataJSON()).toEqual({projectId:'project',recreateLaunchIds:[launchId],resume:true,relaunch:true,conversationIds:{[launchId]:id},unverifiedActivity:true});
    return r.fulfill({json:{requestId:crypto.randomUUID(),digest:'unverified',blockers:[],items:[{sessionName:'CX-unknown',
      worktree:{root:destination.repository},profile:{label:'CX'},executable:'/bin/codex',relaunch:{paneId:'%23',unverifiedActivity:true},resume:{conversationId:id,args:['--no-daemon','resume',id]}}]}});
  });
  await unlock(page);await openAgents(page,'CLI installations');
  await page.getByRole('tab',{name:/Codex/}).click();
  const open=page.getByRole('button',{name:'Relaunch…'}),dialog=page.getByRole('dialog',{name:'Relaunch CX-unknown'});
  await open.click();
  await expect(dialog.getByRole('alert')).toContainText('cannot verify');
  const accept=dialog.getByRole('checkbox',{name:'Relaunch without idle evidence'}),proceed=dialog.getByRole('button',{name:'Continue without idle evidence'});
  await expect(proceed).toBeDisabled();
  await expect(dialog.getByRole('button',{name:'Confirm relaunch'})).toHaveCount(0);
  await accept.check();await dialog.getByRole('button',{name:'Cancel'}).click();
  await open.click();await expect(accept).not.toBeChecked();await expect(proceed).toBeDisabled();
  expect(calls).toEqual(['options','options']);
  await accept.check();await proceed.click();
  await expect(dialog).toContainText('no idle report');
  await expect(accept).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'Confirm relaunch'})).toBeEnabled();
  expect(calls).toEqual(['options','options','options-unverified','preview']);
  await dialog.getByRole('button',{name:'Cancel'}).click();
  await open.click();
  await expect(accept).toBeVisible();
  await expect(accept).not.toBeChecked();
  await expect(proceed).toBeDisabled();
  await expect(dialog.getByRole('button',{name:'Confirm relaunch'})).toHaveCount(0);
  expect(calls).toEqual(['options','options','options-unverified','preview','options']);
});

test('repair a missing launcher, inspect drift and reconcile an interrupted upgrade', async ({page, request}) => {
  const rows: CliInstallation[] = await (await request.get('/api/v1/cli-installations', {headers})).json();
  const row = rows.find(r => r.cli === 'claude')!;
  const missing = '/old/bin/claude', repaired = '/new/bin/claude', id = crypto.randomUUID();
  const preview = await post(request, 'cli-installations/claude/upgrades/preview', {});
  const operation: CliUpgrade = {preview: {...preview, requestId:id}, status:'uncertain', pid:null, processStart:null,
    startedAt:new Date().toISOString(), endedAt:null, exitCode:null, signal:null, outputTail:'', after:null, message:'Host restarted during upgrade.'};
  Object.assign(row, {default:{...row.default,path:missing}, resolved:null, problem:'Configured launcher is missing.', latest:operation});
  const discovery = await (await request.get('/api/v1/workspaces', {headers})).json() as WorkspaceDiscovery;
  const project = discovery.projects!.find(p => p.worktrees.some(w => w.path === '/demo/project'))!;
  const tree = project.worktrees.find(w => w.path === '/demo/project')!;
  row.drift = [{id:'background', name:'Background assistant', recorded:missing, next:null, busy:false, destination:{surface:'background-settings'}},
    {id:'launch', name:'claude-main', recorded:missing, next:null, busy:true, destination:{surface:'launch', projectId:project.id, worktreeId:tree.id, launchId:'launch', repository:tree.path}}];
  const effects: string[] = [];
  await page.route('**/api/v1/cli-installations', route => route.fulfill({json:rows}));
  await page.route('**/api/v1/cli-installations/claude', async route => {
    expect(route.request().method()).toBe('PATCH');
    expect(route.request().postDataJSON()).toEqual({executable:repaired, expectedRevision:row.default.revision});
    effects.push('repair');
    row.default = {...row.default,path:repaired,revision:row.default.revision+1};
    row.resolved = repaired; for (const use of row.drift) use.next = repaired; row.problem = null;
    await route.fulfill({json:row.default});
  });
  await page.route('**/api/v1/cli-installations/claude/upgrades/'+id, async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({json:{operation,groupAlive:false,matchingProcess:null,target:repaired,digest:'inspection'}});
    }
    expect(route.request().postDataJSON()).toEqual({digest:'inspection',confirm:true});
    effects.push('release'); operation.status='reconciled'; operation.message='Owner verified settlement.';
    await route.fulfill({json:operation});
  });
  await unlock(page); await openAgents(page,'CLI installations');
  const tab = page.getByRole('tablist',{name:'CLI tools'}).getByRole('tab',{name:'Claude Code'});
  await expect(tab).toHaveAccessibleName(/needs attention/); await tab.click();
  const card = page.getByRole('region',{name:'Claude Code',exact:true});
  await expect(card).toContainText('Configured launcher is missing.');
  // Sessions are grouped by project, each row naming its branch; sessions without a launch in a project follow.
  await expect(card.locator('.cli-project h4')).toHaveText([new RegExp('^'+project.name), /^Other sessions/]);
  const launched = card.getByRole('region',{name:project.name,exact:true}), others = card.getByRole('region',{name:'Other sessions',exact:true});
  await expect(launched.getByRole('listitem')).toContainText(['claude-main']);
  if (tree.branch) await expect(launched.locator('.branch-chip')).toHaveText(tree.branch);
  await expect(launched.getByText('Busy',{exact:true})).toBeVisible();
  await launched.locator('summary').click();
  await expect(launched.getByRole('listitem')).toHaveCount(0);
  await expect(others.getByRole('definition')).toHaveText([missing,'unavailable']);
  await launched.locator('summary').click();
  await expect(launched.getByRole('listitem')).toBeVisible();
  await card.getByRole('button',{name:'Edit path'}).click();
  await card.getByLabel('Default launcher path').fill(repaired);
  await card.getByRole('button',{name:'Save path'}).click();
  await expect(others.getByRole('definition')).toHaveText([missing,repaired]);
  await others.getByRole('button',{name:'Open Background assistant'}).click();
  await openAgents(page,'CLI installations');
  await expect(tab).toHaveAttribute('aria-selected','true'); // The chosen tool's tab is remembered across navigation.
  await card.getByText('Update status',{exact:true}).click();
  await card.getByRole('button',{name:'Inspect upgrade'}).click();
  await expect(card).toContainText('Updater group · gone');
  expect(effects).toEqual(['repair']);
  await card.getByRole('button',{name:/I verified settlement/}).click();
  await expect(card).toContainText('Upgrade reconciled');
  expect(effects).toEqual(['repair','release']);
});

test('a run paused on unknown background work becomes one Attention item; Mark seen and Open change no run', async ({ page, request }) => {
  const group = (await state(request)).groups.find((g) => g.cwd === '/demo/project')!;
  const requestId = crypto.randomUUID();
  await post(request, 'commands', { requestId, agentId: 'claude', kind: 'relay', confirmReady: true, pairId: group.id, stage: MAIN });
  const current = await state(request), run = current.runs.find((r) => r.id === requestId)!, session = current.sessions.find((s) => s.id === 'claude')!;
  const lifecycle = { source: 'claude', commandId: run.currentCommandId, paneId: session.identity.paneId, socketPath: session.identity.socketPath, identity: session.identity,
    sessionId: 'attention-claude', sourceTurnId: `turn-${run.currentCommandId}`, prompt: current.executions.find((e) => e.commandId === run.currentCommandId)!.wireText,
    settled: true, backgroundState: 'unknown' };
  await post(request, 'events', { ...lifecycle, event: 'turn_started' });
  await post(request, 'events', { ...lifecycle, event: 'turn_complete', outcome: 'accept_and_improve' });
  const feed = (await state(request)).attention!;
  const item = feed.items.find((i) => i.subject.type === 'run' && i.subject.runId === requestId)!;
  expect([item.kind, item.facets, item.revision, item.seenRevision]).toEqual(['run', ['paused'], 1, null]);
  expect(feed.items.filter((i) => i.key === item.key)).toHaveLength(1);

  await unlock(page); const sent = effects(page);
  const discovery = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const other = discovery.projects!.find(p => p.name === 'other')!;
  await page.getByRole('combobox', { name: 'Switch worktree' }).selectOption(other.worktrees[0]!.id);
  await expect(await worktreeDetails(page)).toContainText('/demo/other');
  // The heading entry, on every tab, distinguishes open and unseen items and opens the list.
  const entry = page.locator('.topbar').getByRole('button', { name: /^Attention · \d+ open · \d+ unseen$/ });
  await expect(entry).toBeVisible(); await entry.click();
  await expect(page.getByRole('navigation', { name: 'Agent kinds' }).getByRole('button', { name: /^Background assistant/ })).toHaveAttribute('aria-pressed', 'true');
  const list = page.getByRole('region', { name: 'Attention', exact: true });
  const card = list.getByRole('listitem').filter({ hasText: 'Paused run needs inspection · Stage relay' });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Completion or background-work state is unknown; inspect the workers.');
  await expect(card).toContainText('Codex ⇄ Claude');
  await card.getByRole('button', { name: 'Mark seen', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Mark seen', exact: true })).toHaveCount(0);
  const seen = (await state(request)).attention!.items.find((i) => i.id === item.id)!;
  expect(seen.seenRevision).toBe(1);
  // Open shows the existing control for that checkout and nothing else.
  await card.getByRole('button', { name: 'Open Control access', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: 'Control access', exact: true })).toBeVisible();
  await expect(page.locator('.access-scope')).toContainText('/demo/project');
  await expect(page.getByRole('heading', { name: /^Controller paused/ })).toBeVisible();
  await page.getByRole('combobox', { name: 'Switch worktree' }).selectOption(other.worktrees[0]!.id);
  await expect(page.getByRole('region', { name: 'Control access', exact: true })).toBeHidden();
  expect(sent).toEqual([]);
  expect((await state(request)).runs.find((r) => r.id === requestId)!.status).toBe('paused');
  // Taking control resolves the item with a truthful disposition; it is kept in recent history, not reopened.
  await post(request, 'runs', { runId: requestId, action: 'takeover', confirmReady: true });
  const after = (await state(request)).attention!;
  expect(after.items.some((i) => i.id === item.id)).toBe(false);
  expect(after.recent.find((i) => i.id === item.id)!.resolution).toBe('Control returned to you. Taking control neither stops an agent nor proves its work settled.');
});

function fixtureItem(more: Partial<AttentionItem>): AttentionItem {
  return { id: crypto.randomUUID(), key: `launch:${crypto.randomUUID()}`, kind: 'launch', facets: ['start_uncertain'], title: 'Launch needs inspection · codex-main',
    subject: { type: 'launch', launchId: 'l', projectId: 'p', worktreeId: 'w', repository: '/demo/project', sessionName: 'codex-main', profileLabel: 'Codex' },
    detail: 'Host restarted during startup. Inspect the original instance; nothing was retried.', destination: { surface: 'launch', projectId: 'p', worktreeId: 'w', repository: '/demo/project', launchId: 'l' },
    revision: 1, sourceVersion: 1, status: 'open', openedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), resolvedAt: null, resolution: null,
    seenRevision: null, stale: false, ...more };
}
test('launch, Helper and upgrade items open their own surfaces; Show all pages through every open item', async ({ page, request }) => {
  // Browser-only fixture of the attention feed; the server's derivation and paging have node coverage.
  const discovery = await (await request.get('/api/v1/workspaces', { headers })).json() as WorkspaceDiscovery;
  const project = discovery.projects!.find((p) => p.worktrees.some((w) => w.path === '/demo/project'))!, tree = project.worktrees.find((w) => w.path === '/demo/project')!;
  const launch = fixtureItem({ destination: { surface: 'launch', projectId: project.id, worktreeId: tree.id, repository: tree.path, launchId: 'l' } });
  const helper = fixtureItem({ key: 'helper:h', title: 'Helper start needs inspection', facets: ['start_uncertain'], subject: { type: 'helper', instanceId: 'h', sessionName: 'altcli-global-h', profileLabel: 'Helper' },
    destination: { surface: 'helper-session', instanceId: 'h' } });
  const upgrade = fixtureItem({ key: 'upgrade:u', kind: 'upgrade', title: 'Antigravity CLI upgrade needs inspection', facets: ['upgrade_uncertain'], subject: { type: 'upgrade', operationId: 'u', cli: 'agy' },
    destination: { surface: 'cli-installations', cli: 'agy' } });
  const extra = Array.from({ length: 21 }, (_, i) => fixtureItem({ title: `Launch needs inspection · fixture-${i}` }));
  const feed: AttentionFeed = { open: 24, unseen: 24, items: [launch, helper, upgrade, ...extra.slice(0, 17)], recent: [], truncated: true, revision: 'r1', observedAt: new Date().toISOString() };
  await page.route('**/api/v1/state', async (route) => { const response = await route.fetch(); await route.fulfill({ response, json: { ...(await response.json()), attention: feed } }); });
  const pages: string[] = [];
  await page.route((url) => url.pathname === '/api/v1/attention' && url.searchParams.has('status'), async (route) => {
    const url = new URL(route.request().url()); pages.push(url.search);
    await route.fulfill({ json: url.searchParams.get('cursor') ? { items: extra.slice(9), next: null, revision: 'r1', observedAt: feed.observedAt }
      : { items: [launch, helper, upgrade, ...extra.slice(0, 9)], next: 'cursor-2', revision: 'r1', observedAt: feed.observedAt } });
  });
  await unlock(page); const sent = effects(page);
  await openAgents(page, 'Background assistant', 'Attention');
  const list = page.getByRole('region', { name: 'Attention', exact: true });
  await expect(list.getByRole('list', { name: 'Open attention items' }).getByRole('listitem')).toHaveCount(20);
  await list.getByRole('button', { name: 'Show all 24 open items', exact: true }).click();
  await expect(list.getByRole('list', { name: 'Open attention items' }).getByRole('listitem')).toHaveCount(24);
  expect(pages).toEqual(['?status=open', '?status=open&cursor=cursor-2']);
  await list.getByRole('listitem').filter({ hasText: 'Helper start needs inspection' }).getByRole('button', { name: 'Open Helper session', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Agent kinds' }).getByRole('button', { name: 'Helper', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('navigation', { name: 'Helper sections' }).getByRole('button', { name: 'Session', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await openAgents(page, 'Background assistant', 'Attention');
  await list.getByRole('listitem').filter({ hasText: 'Launch needs inspection · codex-main' }).getByRole('button', { name: 'Open launch card', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const revealed = page.locator(`[id="worktree-${tree.id}"]`);
  await expect(revealed.locator('details')).toHaveAttribute('open', '');
  await expect(revealed.getByRole('tab', { name: 'Agents', exact: true })).toHaveAttribute('aria-selected', 'true');
  // An upgrade item opens CLI installations on that tool's tab.
  await openAgents(page, 'Background assistant', 'Attention');
  await list.getByRole('listitem').filter({ hasText: 'Antigravity CLI upgrade needs inspection' }).getByRole('button', { name: 'Open CLI installations', exact: true }).click();
  await expect(page.getByRole('tablist', { name: 'CLI tools' }).getByRole('tab', { name: 'Antigravity CLI' })).toHaveAttribute('aria-selected', 'true');
  expect(sent).toEqual([]);
});
test('Show all follows the feed: another browser\'s Mark seen, a new revision, a change while paging, and resolution', async ({ page }) => {
  // Browser-only fixture whose feed and pages change under the open list; the server's revision has node coverage.
  let items = Array.from({ length: 24 }, (_, i) => fixtureItem({ title: `Launch needs inspection · item-${i}` }));
  let revision = 'r1', changeBeforePage2: string | null = null;
  const observedAt = new Date().toISOString();
  const feed = (): AttentionFeed => ({ open: items.length, unseen: items.filter((i) => i.seenRevision !== i.revision).length, items: items.slice(0, 20), recent: [],
    truncated: items.length > 20, revision, observedAt });
  await page.route('**/api/v1/state', async (route) => { const response = await route.fetch(); await route.fulfill({ response, json: { ...(await response.json()), attention: feed() } }); });
  const reads: string[] = [];
  await page.route((url) => url.pathname === '/api/v1/attention' && url.searchParams.has('status'), async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor'); reads.push(cursor ?? 'first');
    // The open set changes after the first page was read.
    if (cursor && changeBeforePage2) { revision = changeBeforePage2; changeBeforePage2 = null; }
    await route.fulfill({ json: cursor ? { items: items.slice(12), next: null, revision, observedAt } : { items: items.slice(0, 12), next: 'page-2', revision, observedAt } });
  });
  await unlock(page); await openAgents(page, 'Background assistant', 'Attention');
  const list = page.getByRole('region', { name: 'Attention', exact: true }), cards = list.getByRole('list', { name: 'Open attention items' }).getByRole('listitem');
  await list.getByRole('button', { name: 'Show all 24 open items', exact: true }).click();
  await expect(cards).toHaveCount(24);
  // Another browser marks an item beyond the newest 20 seen: the copy is read again and its Mark seen goes away.
  items[23] = { ...items[23]!, seenRevision: 1 }; revision = 'r2';
  await expect(cards.filter({ hasText: 'item-23' }).getByRole('button', { name: 'Mark seen' })).toHaveCount(0);
  await expect(cards).toHaveCount(24);
  // A new revision beyond the newest 20 replaces the old text instead of showing both.
  items[22] = { ...items[22]!, title: 'Cleanup needs inspection · item-22', revision: 2 }; revision = 'r3';
  await expect(cards.filter({ hasText: 'Cleanup needs inspection · item-22' })).toHaveCount(1);
  await expect(cards.filter({ hasText: 'Launch needs inspection · item-22' })).toHaveCount(0);
  // Pages that disagree were read across a change: the read starts again and never mixes the two states.
  reads.length = 0; items[21] = { ...items[21]!, title: 'Launch needs inspection · item-21 revised', revision: 2 }; revision = 'r4'; changeBeforePage2 = 'r5';
  await expect.poll(() => reads.slice(0, 3)).toEqual(['first', 'page-2', 'first']);
  await expect(cards.filter({ hasText: 'item-21 revised' })).toHaveCount(1);
  await expect(cards).toHaveCount(24);
  // Once every item resolves, nothing from the old copy stays on screen.
  items = []; revision = 'r6';
  await expect(list).toContainText('Nothing needs attention.'); await expect(cards).toHaveCount(0);
  await expect(list.getByRole('button', { name: /^Show / })).toHaveCount(0);
});
test('Agents holds three kinds with their own profiles; a Background profile stays out of agent and Helper lists', async ({ page, request }) => {
  const list = async () => (await (await request.get('/api/v1/launch-profiles', { headers })).json()) as { id: string; label: string; revision: number; purpose: string; args: string[] }[];
  try {
    await unlock(page);
    await openAgents(page, 'Workspace agents', 'Inventory');
    const inventory = page.getByRole('region', { name: 'Workspace agent inventory' });
    await expect(inventory.getByRole('list', { name: 'Agents in the selected checkout' }).getByRole('listitem')).toHaveCount(2);
    const sent = effects(page);
    await inventory.getByRole('button', { name: 'Show Claude in Console', exact: true }).click();
    await expect(page.locator('#agent-pane-claude')).toBeFocused();
    expect(sent).toEqual([]);
    await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Console', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await openAgents(page, 'Background assistant');
    await expect(page.getByRole('navigation', { name: 'Background assistant sections' }).getByRole('button')).toHaveText(['Attention', 'Activity', 'Log', 'Profiles', 'Settings']);
    await page.getByRole('navigation', { name: 'Background assistant sections' }).getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Background assistant settings' })).toContainText('Background uses its own private tmux session');
    await expect(page.getByRole('button', { name: 'Preview enablement', exact: true })).toBeDisabled();
    await page.getByRole('navigation', { name: 'Background assistant sections' }).getByRole('button', { name: 'Profiles', exact: true }).click();
    const profiles = page.getByRole('region', { name: 'Background assistant profiles' });
    const cli = profiles.getByRole('combobox', { name: 'CLI', exact: true });
    await expect(cli.locator('option')).toHaveText(['Claude Code', 'Codex']);
    await expect(profiles.getByLabel('Name', { exact: true })).toHaveValue('Background');
    await profiles.getByLabel('Model', { exact: true }).fill('sonnet'); await profiles.getByLabel('Reasoning effort').selectOption('high');
    await expect(profiles.getByLabel('Background command preview')).toHaveText(JSON.stringify(['claude', '--model', 'sonnet', '--effort', 'high'], null, 2));
    await profiles.getByRole('button', { name: 'Create Background profile', exact: true }).click();
    await expect(profiles.getByRole('status')).toContainText('nothing was launched or enabled');
    const saved = (await list()).find((p) => p.purpose === 'background')!;
    expect([saved.label, saved.args]).toEqual(['Background', ['--model', 'sonnet', '--effort', 'high']]);
    await profiles.getByRole('button', { name: 'New profile' }).click();
    await profiles.getByLabel('Name', { exact: true }).fill('Codex analyst');
    await cli.selectOption('codex');
    await profiles.getByLabel('Model', { exact: true }).fill('test-model');
    await profiles.getByLabel('Reasoning effort').selectOption('medium');
    const args = ['-m', 'test-model', '-c', 'model_reasoning_effort=medium'];
    await expect(profiles.getByLabel('Background command preview')).toHaveText(JSON.stringify(['codex', ...args], null, 2));
    await profiles.getByRole('button', { name: 'Create Background profile', exact: true }).click();
    await expect(profiles.getByRole('status')).toContainText('Saved “Codex analyst”');
    expect((await list()).find(p => p.label === 'Codex analyst')).toMatchObject({purpose:'background',adapterHint:'codex',args});
    // Agent launch profiles and Helper list only their own purposes.
    await openAgents(page, 'Workspace agents', 'Profiles');
    await expect(page.getByRole('region', { name: 'Launch profiles' }).getByRole('group', { name: 'Saved profiles' }).getByRole('button', { name: 'Background', exact: true })).toHaveCount(0);
    await openAgents(page, 'Helper', 'Chat');
    await expect(page.getByLabel('Helper launch profile').locator('option', { hasText: 'Background' })).toHaveCount(0);
  } finally {
    for (const p of (await list()).filter((p) => p.purpose === 'background')) await request.delete(`/api/v1/launch-profiles/${p.id}`, { headers, data: { expectedRevision: p.revision } });
  }
});

test('Background wait presets and custom seconds save independently of enablement', async ({ page }) => {
  const writes: number[] = [];
  const settings = { enabled:false, settleMs:20000, settleRevision:0 };
  await page.route('**/api/v1/background', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      expect(body).toEqual({action:'wait',expectedRevision:settings.settleRevision,settleMs:body.settleMs});
      writes.push(body.settleMs); settings.settleMs=body.settleMs; settings.settleRevision++;
    }
    await route.fulfill({ json: {settings, profiles:[], attempts:[], explanations:[], available:true, pending:0,
      limits:{...BACKGROUND_LIMITS,settleMs:settings.settleMs}} });
  });
  await unlock(page); await openAgents(page,'Background assistant','Settings');
  const panel=page.getByRole('region',{name:'Background assistant settings'});
  const wait=panel.getByLabel('Wait before investigating'), save=panel.getByRole('button',{name:'Save wait'});
  await expect(wait.locator('option')).toHaveText(['20 seconds','1 minute','5 minutes','15 minutes','Custom']);
  await expect(wait).toHaveValue('20'); await expect(save).toBeDisabled();
  await wait.selectOption('300'); await save.click(); await expect(panel).toContainText('unchanged for 5 minutes');
  await wait.selectOption('custom');
  const custom=panel.getByLabel('Custom wait in seconds');
  await custom.fill('0'); await expect(save).toBeDisabled();
  await custom.fill('90'); await save.click(); await expect(panel).toContainText('unchanged for 90 seconds');
  await openAgents(page,'Background assistant','Activity'); await openAgents(page,'Background assistant','Settings');
  await expect(custom).toHaveValue('90'); await expect(panel).toContainText('ntfy');
  expect(writes).toEqual([300000,90000]);
});

test('Background enablement requires its exact preview and acknowledgement; viewing and switching tabs never enables it', async ({ page }) => {
  const profile = { id: 'background-fixture', revision: 1, purpose: 'background' as const, label: 'Incident analyst', executable: 'claude', args: ['--model', 'haiku'], adapterHint: 'claude' as const, enabled: true };
  const view: BackgroundView = { settings: { revision: 0, settleMs: 20000, settleRevision: 0, enabled: false, paused: false, needsInspection: false, failures: 0, startup: null, instance: null, message: 'Background is disabled.' },
    profiles: [profile], attempts: [], explanations: [], available: true, limits: BACKGROUND_LIMITS, pending: 0 };
  const posts: string[] = [], id = crypto.randomUUID();
  await page.route('**/api/v1/background', async route => {
    if (route.request().method() === 'GET') { await route.fulfill({ json: view }); return; }
    const body = route.request().postDataJSON(); posts.push(body.action);
    if (body.action === 'preview') await route.fulfill({ json: { id, digest: 'bound-preview', profile, executable: '/installed/claude', args: profile.args,
      directory: '/private/background', sessionName: `altcli-background-${id}`, providerVersion: 'fixture', expiresAt: new Date(Date.now() + 120000).toISOString(),
      limits: BACKGROUND_LIMITS, disclosure: 'This fixture shares only scoped issue evidence with the selected provider.' } });
    else { expect(body).toMatchObject({ action: 'enable', id, digest: 'bound-preview', confirm: true }); view.settings.enabled = true; view.settings.message = 'Enabled; waiting for an eligible issue.'; await route.fulfill({ json: view }); }
  });
  await unlock(page); await openAgents(page, 'Background assistant', 'Settings');
  const settings = page.getByRole('region', { name: 'Background assistant settings' });
  await expect(settings.getByRole('button', { name: 'Preview enablement' })).toBeEnabled();
  expect(posts).toEqual([]);
  await settings.getByRole('button', { name: 'Preview enablement' }).click();
  await expect(settings.getByRole('button', { name: 'Enable Background', exact: true })).toBeDisabled();
  await settings.getByRole('checkbox', { name: /I confirm this profile/ }).check();
  await settings.getByRole('button', { name: 'Enable Background', exact: true }).click();
  await expect(settings).toContainText('Enabled; waiting for an eligible issue.'); expect(posts).toEqual(['preview', 'enable']);
  await openAgents(page, 'Background assistant', 'Activity'); await expect(page.getByRole('region', { name: 'Background activity' })).toContainText('No Background jobs have run.');
  expect(posts).toEqual(['preview', 'enable']);
});

test('Background explanation is plain text and disappears on semantic supersession even before its own poll refreshes', async ({ page }) => {
  const item = fixtureItem({ kind: 'run', title: 'Synthetic uncertainty' });
  const feed: AttentionFeed = { open: 1, unseen: 1, items: [item], recent: [], truncated: false, revision: 'v1', observedAt: new Date().toISOString() };
  await page.route('**/api/v1/state', async route => { const response = await route.fetch(); await route.fulfill({ response, json: { ...await response.json(), attention: feed } }); });
  await page.route('**/api/v1/background', route => route.fulfill({ json: { settings: { enabled: true }, attempts: [], profiles: [],
    explanations: [{ id: 'attempt', itemId: item.id, itemRevision: 1, sourceVersion: 1, model: 'fixture', assessment: { summary: '<script>fixture</script>',
      likelyCause: 'A receipt is absent.', nextSteps: ['Inspect the original delivery.'], uncertainties: ['It may have run.'], evidence: [{ id: 'e', source: 'fixture', revision: 'r', note: 'Recorded receipt.' }] } }],
    available: true, pending: 0, limits: BACKGROUND_LIMITS } }));
  await unlock(page); await openAgents(page, 'Background assistant', 'Attention');
  await expect(page.getByRole('heading', { name: 'Background explanation' })).toBeVisible();
  await expect(page.getByText('<script>fixture</script>', { exact: true })).toBeVisible();
  expect(await page.locator('.background-assessment script').count()).toBe(0);
  item.sourceVersion = 3; feed.revision = 'v3';
  await expect(page.getByRole('heading', { name: 'Background explanation' })).toHaveCount(0);
  await expect(page.getByText('Synthetic uncertainty', { exact: true })).toBeVisible();
});

test('queued Background diagnoses stay visible through execution and uncertainty', async ({ page }) => {
  let diagnosis: NonNullable<WorkflowState['backgroundActivity']>['diagnosis'] = 'queued';
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), backgroundActivity: { diagnosis, executing: false } } });
  });
  await unlock(page);
  const activity = page.getByRole('status', { name: 'Command activity' });
  await expect(activity).toContainText('Background diagnosis queued');
  diagnosis = 'active';
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects' }).click();
  await expect(activity).toContainText('Background diagnosis in progress');
  diagnosis = 'uncertain';
  await expect(activity).toContainText('Background diagnosis needs inspection');
  await expect(activity).not.toContainText('in progress');
  diagnosis = null;
  await expect(activity).not.toContainText('Background diagnosis');
});

test('Background Log requires exact confirmation, renders requests as text, and navigation never approves', async ({ page }) => {
  const now = new Date().toISOString(), id = crypto.randomUUID();
  const action = { id, requestKey: 'fixture', digest: 'exact-request', attemptId: 'job', instanceId: 'instance', enablement: 1, itemId: 'issue', itemRevision: 1, sourceVersion: 1, policyRevision: 0,
    operation: { kind: 'command', directory: '/synthetic', executable: '/bin/echo', args: ['<script>fixture</script>'] }, reason: 'Write the requested fixture output.', risk: false,
    status: 'pending', createdAt: now, expiresAt: new Date(Date.now() + 1800000).toISOString(), updatedAt: now, authorization: null, pid: null, result: null, message: 'Waiting for confirmation.' };
  const view = { permissions: { revision: 0, app: 'ask', command: 'ask', risk: 'ask' }, actions: [action], entries: [] as unknown[], next: null };
  const posts: unknown[] = [];
  let executing = false;
  await page.route('**/api/v1/state', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), backgroundActivity: { diagnosis: null, executing } } });
  });
  await page.route('**/api/v1/background/actions', async route => {
    if (route.request().method() === 'GET') { await route.fulfill({ json: view }); return; }
    const body = route.request().postDataJSON(); posts.push(body);
    expect(body).toEqual({ action: 'approve', id, digest: 'exact-request', confirm: true });
    executing = true; view.actions = []; view.entries = [{ id: 1, at: now, actor: 'owner', kind: 'running', actionId: id, attemptId: 'job', message: 'You approved this exact action.', detail: { operation: action.operation } }];
    await route.fulfill({ json: { ...action, status: 'running' } });
  });
  await unlock(page); await openAgents(page, 'Background assistant', 'Log');
  const log = page.getByRole('region', { name: 'Background action log' });
  await expect(log.getByRole('button', { name: 'Approve and run' })).toBeDisabled();
  await expect(log.getByLabel('Exact requested action')).toContainText('<script>fixture</script>');
  expect(await log.locator('script').count()).toBe(0);
  await openAgents(page, 'Background assistant', 'Activity'); await openAgents(page, 'Background assistant', 'Log');
  expect(posts).toEqual([]);
  await log.getByRole('checkbox', { name: /I reviewed this exact request/ }).check();
  await log.getByRole('button', { name: 'Approve and run' }).click();
  await expect(log).toContainText('You approved this exact action.'); expect(posts).toHaveLength(1);
  await expect(log.getByRole('button', { name: 'Approve and run' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Projects' }).click();
  const activity = page.getByRole('status', { name: 'Command activity' });
  await expect(activity).toContainText('Background action in progress');
  executing = false;
  await expect(activity).not.toContainText('Background action in progress');
});

test('Background permissions need an explicit save and acknowledgement; another client invalidates the draft', async ({ page }) => {
  const view = { permissions: { revision: 0, app: 'ask', command: 'ask', risk: 'ask' }, actions: [], entries: [], next: null };
  const posts: unknown[] = [];
  await page.route('**/api/v1/background/actions', async route => {
    if (route.request().method() === 'GET') { await route.fulfill({ json: view }); return; }
    const body = route.request().postDataJSON(); posts.push(body);
    expect(body).toMatchObject({ action: 'permissions', expectedRevision: 0, app: 'ask', command: 'allow', risk: 'ask', confirm: true });
    view.permissions = { revision: 1, app: 'ask', command: 'allow', risk: 'ask' }; await route.fulfill({ json: view.permissions });
  });
  await unlock(page); await openAgents(page, 'Background assistant', 'Settings');
  const settings = page.getByRole('region', { name: 'Background action permissions' });
  await expect(settings.getByRole('combobox', { name: 'Host commands and file changes', exact: true })).toHaveValue('ask');
  await settings.getByRole('combobox', { name: 'Host commands and file changes', exact: true }).selectOption('allow');
  await expect(settings.getByRole('button', { name: 'Save action permissions' })).toBeDisabled(); expect(posts).toEqual([]);
  await settings.getByRole('checkbox', { name: /I authorize these permissions/ }).check();
  await settings.getByRole('button', { name: 'Save action permissions' }).click();
  await expect(settings.getByRole('status')).toContainText('Saved action permissions.'); expect(posts).toHaveLength(1);
  await settings.getByRole('combobox', { name: 'App actions', exact: true }).selectOption('allow');
  view.permissions = { ...view.permissions, revision: 2, command: 'ask' };
  await expect(settings).toContainText('Permissions changed in another client.');
  await expect(settings.getByRole('button', { name: 'Save action permissions' })).toBeDisabled(); expect(posts).toHaveLength(1);
});

test('Background Log distinguishes accepted requests, known refusals and uncertain effects without approving on read', async ({ page }) => {
  const now = new Date().toISOString(), posts: unknown[] = [];
  const entries = [
    { kind: 'accepted', message: 'App request accepted. Task completion is unverified; inspect the original operation and its ownership.' },
    { kind: 'failed', message: 'The app handler did not run. Its unused grant was revoked; nothing will be replayed.' },
    { kind: 'uncertain', message: 'The app handler may have changed state. Inspect the original operation before reconciling; nothing will be replayed.' },
  ].map((entry, i) => ({ ...entry, id: i + 1, at: now, actor: 'host', actionId: `action-${i}`, attemptId: 'job', detail: null }));
  await page.route('**/api/v1/background/actions', async route => {
    if (route.request().method() !== 'GET') posts.push(route.request().postDataJSON());
    await route.fulfill({ json: { permissions: { revision: 0, app: 'ask', command: 'ask', risk: 'ask' }, next: null, entries,
      actions: [{ id: 'action-2', digest: 'fixture', status: 'uncertain', operation: { kind: 'app', method: 'POST', path: '/api/v1/runs' },
        reason: 'Inspect the original request.', message: entries[2]!.message, createdAt: now, expiresAt: now, pid: null, result: null }] } });
  });
  await unlock(page); await openAgents(page, 'Background assistant', 'Log');
  const log = page.getByRole('region', { name: 'Background action log' });
  for (const entry of entries) await expect(log).toContainText(entry.message);
  await expect(log.getByText('accepted', { exact: true })).toBeVisible();
  await expect(log.getByText('failed', { exact: true })).toBeVisible();
  await expect(log.getByText('Record inspection', { exact: true })).toHaveCount(1);
  // An app action has no command process; its acknowledgement names the app request and original operation.
  await log.getByText('Record inspection', { exact: true }).click();
  await expect(log.getByText('I inspected the possible effects of this app request and the state of its original operation.')).toBeVisible();
  await expect(log.getByText(/command has stopped/)).toHaveCount(0);
  await expect(log.getByRole('button', { name: 'Approve and run' })).toHaveCount(0);
  await openAgents(page, 'Background assistant', 'Activity'); await openAgents(page, 'Background assistant', 'Log');
  await expect(log).toContainText('Task completion is unverified'); expect(posts).toEqual([]);
});

for (const state of ['open','resolved','pruned'] as const) test('a locked notice link opens the exact '+state+' issue outside the feed without writes',async({page})=>{
  const item=fixtureItem({title:'Linked issue',...(state==='resolved'?{status:'resolved',resolution:'Inspection finished.'}:{})});
  const writes:string[]=[];
  page.on('request',r=>{if (r.method()!=='GET' && r.url().includes('/attention')) writes.push(r.method());});
  await page.route('**/api/v1/attention?id='+item.id,r=>r.fulfill(state==='pruned'
    ? {status:404,json:{error:{code:'ATTENTION_UNKNOWN',message:'Pruned'}}} : {json:item}));
  await unlock(page,'/?attention='+item.id);
  const list=page.getByRole('region',{name:'Attention',exact:true});
  if(state==='pruned') await expect(list).toContainText('linked attention item is unavailable');
  else {
    await expect(page.locator('#attention-item-'+item.id)).toBeFocused();
    await expect(list).toContainText(state==='resolved'?'Inspection finished.':'Linked issue');
  }
  expect(new URL(page.url()).searchParams.has('attention')).toBe(false);
  expect(writes).toEqual([]);
});

test('phone settings explicitly save before a single test send and clear the write-only input',async({page,baseURL})=>{
  const settings={revision:0,server:'',topic:'',consoleOrigin:baseURL,hasToken:false,details:false,enabled:false,used:0,limit:20,recent:[]};
  const writes:string[]=[];
  await page.route('**/api/v1/notices',async route=>{
    if(route.request().method()==='PATCH') {
      const input=route.request().postDataJSON();
      expect(input).toMatchObject({expectedRevision:0,credential:'replace',details:false,server:'https://notice.test'});
      Object.assign(settings,{server:input.server,topic:input.topic,hasToken:true,revision:1});
      writes.push('save');
    }
    await route.fulfill({json:settings});
  });
  await page.route('**/api/v1/notices/test',async route=>{
    expect(route.request().postDataJSON().expectedRevision).toBe(1);writes.push('test');
    await route.fulfill({json:{status:'uncertain',code:'receipt'}});
  });
  await unlock(page);
  await page.getByRole('navigation',{name:'Sections'}).getByRole('button',{name:'Settings'}).click();
  await page.getByRole('button',{name:'Host configuration'}).click();
  const card=page.getByRole('region',{name:'Phone notices'});
  await card.getByLabel('HTTPS server').fill('https://notice.test');
  await card.getByLabel('Topic').fill('fixture');
  await card.getByRole('combobox',{name:/Publishing token/}).selectOption('replace');
  const secret=crypto.randomUUID();
  await card.getByLabel('New publishing token').fill(secret);
  await card.getByRole('button',{name:'Save phone notices'}).click();
  await expect(card.getByLabel('New publishing token')).toHaveCount(0);
  expect(writes).toEqual(['save']);
  await card.getByRole('button',{name:'Send test notice'}).click();
  await expect(card).toContainText('Test notice uncertain');
  expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toContain(secret);
  expect(writes).toEqual(['save','test']);
  const reload=card.getByRole('button',{name:'Reload saved notices'});
  await whilePending(page,'**/api/v1/notices',async()=>{
    await reload.click();
    await expect(reload).toHaveAttribute('aria-busy','true');
    await expect(page.getByRole('status',{name:'Command activity'})).toContainText('Reload saved notices');
  });
  await expect(reload).not.toHaveAttribute('aria-busy','true');
  expect(writes).toEqual(['save','test']);
});

test('a Codex version refusal opens qualification for the selected CLI',async({page})=>{
  await page.route('**/api/v1/background',route=>route.request().method()==='GET'
    ? route.fulfill({json:{settings:{enabled:false,settleRevision:0},profiles:[{id:'cx',label:'Analyst',adapterHint:'codex'}],
      attempts:[],explanations:[],available:true,limits:BACKGROUND_LIMITS,pending:0}})
    : route.fulfill({status:409,json:{error:{code:'ADAPTER_VERSION',message:'Codex needs local qualification.'}}}));
  await unlock(page); await openAgents(page,'Background assistant','Settings');
  await page.getByRole('button',{name:'Preview enablement'}).click();
  await page.getByRole('button',{name:'Qualify this release for Background in CLI installations'}).click();
  await expect(page.getByRole('tab',{name:/Codex/})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('region',{name:'Codex',exact:true}).getByRole('button',{name:'Qualify this release for Background'})).toBeVisible();
});

test('qualification requires consent and records progress, inspection and explicit revocation',async({page})=>{
  const requestId=crypto.randomUUID();
  const preview={requestId,digest:'fixture',launcher:'/fixture/claude',realpath:'/fixture/claude',version:'9.8.7',sha256:'0'.repeat(64),disclosure:'Use fixture allowance.'};
  let status='',reads=0;
  const record=()=>({preview,status,message:'Recorded '+status,steps:[{kind:'native',status:'passed'}]});
  const approved={...record(),preview:{...preview,requestId:crypto.randomUUID()},status:'qualified'};
  let revoked=false;
  const calls:string[]=[];
  await page.route('**/api/v1/cli-installations/claude/qualifications**',async route=>{
    const request=route.request();
    if(request.method()==='GET') {
      if (status==='running' && reads++>0) status='interrupted';
      return route.fulfill({json:{latest:status?record():null,profiles:[],approvals:revoked?[]:[approved]}});
    }
    if(request.url().endsWith('/preview')) { calls.push('preview');return route.fulfill({json:preview}); }
    const body=request.postDataJSON();
    calls.push(body.action ?? 'confirm');
    if(body.action==='inspect') status='failed';
    else if(body.action==='revoke') revoked=true;
    else { expect(body).toEqual({requestId,digest:'fixture',confirm:true});status='running'; }
    return route.fulfill({json:record()});
  });
  await unlock(page); await openAgents(page,'CLI installations');
  await page.getByRole('tab',{name:/Claude Code/}).click();
  const panel=page.getByRole('region',{name:'Local Background support'});
  const qualify=panel.getByRole('button',{name:'Qualify this release for Background'});
  await qualify.click();
  await expect(panel.getByRole('button',{name:'Run both checks'})).toBeDisabled();
  await panel.getByRole('checkbox').check(); await panel.getByRole('button',{name:'Run both checks'}).click();
  await expect(panel).toContainText('Recorded running');
  await expect(qualify).toHaveAttribute('aria-busy','true');
  await expect(panel.getByRole('button',{name:'Inspect probe processes'})).toBeVisible();
  await expect(qualify).not.toHaveAttribute('aria-busy','true');
  await panel.getByRole('button',{name:'Inspect probe processes'}).click();
  await expect(panel).toContainText('Recorded failed');
  await panel.getByRole('button',{name:'Revoke for future jobs'}).click();
  await expect(panel.getByText('Revoke for future jobs')).toHaveCount(0);
  expect(calls).toEqual(['preview','confirm','inspect','revoke']);
});
