import { endpoint, jsonBody } from '../../../../../../../server/http.ts';
import { controller } from '../../../../../../../server/runtime.ts';
import { qualificationCli } from '../../../../../../../server/background/qualifications.ts';
export const runtime = 'nodejs';
type Context = { params: Promise<{cli:string;id:string}> };
export async function GET(request: Request, context: Context) {
  return endpoint(request, async () => { const {cli,id}=await context.params; return controller().qualifications.get(id,qualificationCli(cli)); });
}
export async function POST(request: Request, context: Context) {
  return endpoint(request, async () => { const {cli,id}=await context.params; return controller().qualifications.decide(id,await jsonBody(request),qualificationCli(cli)); });
}
