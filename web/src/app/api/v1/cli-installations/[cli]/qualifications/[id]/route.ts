import { endpoint, jsonBody } from '../../../../../../../server/http.ts';
import { controller } from '../../../../../../../server/runtime.ts';
import { AppError } from '../../../../../../../core/errors.ts';
export const runtime = 'nodejs';
type Context = { params: Promise<{cli:string;id:string}> };
function service(cli:string) {
  if (cli!=='claude') throw new AppError('CLI_NAME','Only Claude Code supports local qualification.',404);
  return controller().qualifications;
}
export async function GET(request: Request, context: Context) {
  return endpoint(request, async () => { const {cli,id}=await context.params; return service(cli).get(id); });
}
export async function POST(request: Request, context: Context) {
  return endpoint(request, async () => { const {cli,id}=await context.params; return service(cli).decide(id,await jsonBody(request)); });
}
