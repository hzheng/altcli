import { endpoint, jsonBody } from '../../../../../../server/http.ts';
import { controller } from '../../../../../../server/runtime.ts';
import { missingInstallationSessions } from '../../../../../../server/control-plane.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = {params: Promise<{cli: string}>};
export async function POST(request: Request, context: Context) {
  return endpoint(request, async () => {
    const {cli} = await context.params;
    const plane=controller();
    return plane.cliInstallations.confirm(cli,await jsonBody(request),await missingInstallationSessions(plane));
  });
}
