import { terminalFields } from '../../../../../../../core/terminal-validation.ts';
import { AppError } from '../../../../../../../core/errors.ts';
import { endpoint, jsonBody } from '../../../../../../../server/http.ts';
import { controller } from '../../../../../../../server/runtime.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request, c: {params:Promise<{id:string}>}) { return endpoint(request, async () => {
  const body=request.body?await jsonBody(request):{};
  const input=terminalFields(body,['restore','deadSession']);
  if(input.restore!==undefined&&input.restore!==true)throw new AppError('INVALID_PREVIEW','Invalid restore choice.');
  if(input.deadSession!==undefined){
    const choice=terminalFields(input.deadSession,['name','action']);
    if(input.restore || typeof choice.name!=='string' || (choice.action!=='delete'&&choice.action!=='recreate'))throw new AppError('INVALID_PREVIEW','Choose a dead session to delete or recreate.');
    return controller().previewLaunchCleanup((await c.params).id,false,{name:choice.name,action:choice.action});
  }
  return controller().previewLaunchCleanup((await c.params).id,input.restore===true);
}); }
