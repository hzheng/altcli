import { terminalFields } from '../../../../../../core/terminal-validation.ts';
import { endpoint, jsonBody } from '../../../../../../server/http.ts';
import { controller } from '../../../../../../server/runtime.ts';

export const runtime = 'nodejs';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return endpoint(request, async () => {
    terminalFields(await jsonBody(request), []);
    return controller().launches.checkFileRead((await context.params).id);
  });
}
