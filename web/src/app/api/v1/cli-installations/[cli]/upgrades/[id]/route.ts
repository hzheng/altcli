import { endpoint, jsonBody } from '../../../../../../../server/http.ts';
import { controller } from '../../../../../../../server/runtime.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = {params: Promise<{cli: string; id: string}>};
export async function GET(request: Request, context: Context) {
  return endpoint(request, async () => {
    const {cli, id} = await context.params;
    return controller().cliInstallations.inspect(cli,id);
  });
}
export async function POST(request: Request, context: Context) {
  return endpoint(request, async () => {
    const {cli, id} = await context.params;
    return controller().cliInstallations.reconcile(cli,id,await jsonBody(request));
  });
}
