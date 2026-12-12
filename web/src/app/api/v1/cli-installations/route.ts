import { endpoint } from '../../../../server/http.ts';
import { controller } from '../../../../server/runtime.ts';
import { missingInstallationSessions } from '../../../../server/control-plane.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  return endpoint(request, async () => {
    const plane=controller();
    return plane.cliInstallations.list(await missingInstallationSessions(plane));
  });
}
