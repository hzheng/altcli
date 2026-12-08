export async function register() {
  if(process.env.NEXT_RUNTIME==='nodejs'){
    const {terminalHost}=await import('./server/terminal-gateway.ts');
    const bridge=terminalHost();
    if(bridge.active)bridge.bootstrap=()=>{
      void import('./server/runtime.ts').then(m=>m.bootstrapRecovery()).catch(()=>console.error('Could not start agent recovery. Inspect the host configuration.'));
    };
  }
}
