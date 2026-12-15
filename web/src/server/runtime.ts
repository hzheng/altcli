// One process owns the store and scheduler. Restart dev after server edits; never replace a live dispatcher on HMR.
import { resolve } from 'node:path';
import { loadConfig } from './config.ts';
import { Store } from './store.ts';
import { Controller } from './controller.ts';
import { GlobalControlPlane } from './global-ai/plane.ts';
import { MockAdapter, mockSessions } from './adapters/mock.ts';
import { TmuxAdapter, createRunner } from './adapters/tmux.ts';
import { terminalHost } from './terminal-gateway.ts';
import { assertExternalDataDir } from './paths.ts';
const runtime = globalThis as typeof globalThis & { altcliControlPlane?: GlobalControlPlane };
export function controller(): GlobalControlPlane {
  if (runtime.altcliControlPlane) return runtime.altcliControlPlane;
  const config = loadConfig();
  assertExternalDataDir(config.dataDir, resolve(process.cwd(), '..'));
  const store = new Store(config.dataDir);
  const adapter = config.mode === 'mock' ? new MockAdapter() : new TmuxAdapter(createRunner(config.tmuxBin, config.tmuxSocket));
  if (adapter instanceof MockAdapter) {
    // Seed the same simulated CLI generations for registration, discovery and lifecycle checks.
    const seed = !store.sessions().length;
    for (const [index, session] of mockSessions().entries()) {
      const simulated = { ...session, cliPid: String(100 + index) };
      adapter.foregrounds.set(simulated.id, simulated.cliPid);
      if (seed) store.saveSession(simulated);
    }
  }
  const plane = new GlobalControlPlane(new Controller(config, store, adapter));
  runtime.altcliControlPlane = plane;
  terminalHost().gateway = plane.terminals;
  terminalHost().shutdownBackground = async () => { await stopRecovery(); plane.attention.stop(); await Promise.all([plane.notices.shutdown(),plane.qualifications.shutdown(),plane.background.shutdown()]); };
  terminalHost().consumeBackgroundAction = (token, method, path, body) => plane.background.actions.consume(token, method, path, body);
  return plane;
}


let timer:ReturnType<typeof setInterval>|undefined;
let sweep:Promise<void>|undefined;
let startup:Promise<void>|undefined;
export function bootstrapRecovery() {
  if(startup || terminalHost().closing)return;
  const plane=controller();
  void plane.databaseWarning().then(warning=>{if(warning)console.warn(warning);});
  startup=(async()=>{
    await Promise.all([plane.recovered, plane.workspaces()]);
    await plane.launches.runRecovery();
  })().catch(()=>console.error('Agent recovery requires inspection.')).finally(()=>{
    if(terminalHost().closing)return;
    timer=setInterval(()=>{
      if(!sweep)sweep=plane.launches.observePending().catch(()=>console.error('Agent observation journal requires inspection.')).finally(()=>{sweep=undefined;});
    },5000);
    timer.unref();
  });
}
async function stopRecovery() {
  if(timer)clearInterval(timer);
  await startup;await sweep;
}
