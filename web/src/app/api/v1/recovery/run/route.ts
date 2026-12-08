import { endpoint, jsonBody } from '../../../../../server/http.ts';
import { controller } from '../../../../../server/runtime.ts';
import { terminalFields } from '../../../../../core/terminal-validation.ts';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function GET(request:Request) {
  return endpoint(request,()=>controller().launches.recoveryViews());
}
export async function POST(request:Request) {
  return endpoint(request,async()=>{
    terminalFields(await jsonBody(request),[]);
    const plane=controller();await plane.workspaces();await plane.launches.runRecovery();
    return plane.launches.recoveryViews();
  });
}
