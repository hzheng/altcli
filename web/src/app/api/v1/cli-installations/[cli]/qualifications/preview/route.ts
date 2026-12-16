import { endpoint, jsonBody } from '../../../../../../../server/http.ts';
import { controller } from '../../../../../../../server/runtime.ts';
import { qualificationCli } from '../../../../../../../server/background/qualifications.ts';
export const runtime = 'nodejs';
type Context = { params: Promise<{cli:string}> };
export async function POST(request: Request, context: Context) {
  return endpoint(request, async () => controller().qualifications.preview(await jsonBody(request),qualificationCli((await context.params).cli)));
}
