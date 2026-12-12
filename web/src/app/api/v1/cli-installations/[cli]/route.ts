import { endpoint, jsonBody } from '../../../../../server/http.ts';
import { controller } from '../../../../../server/runtime.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = {params: Promise<{cli: string}>};
export async function PATCH(request: Request, context: Context) {
  return endpoint(request, async () => {
    const {cli} = await context.params;
    return controller().cliInstallations.save(cli,await jsonBody(request));
  });
}
