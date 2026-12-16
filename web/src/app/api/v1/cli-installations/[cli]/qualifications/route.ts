import { endpoint, jsonBody } from '../../../../../../server/http.ts';
import { controller } from '../../../../../../server/runtime.ts';
import { qualificationCli } from '../../../../../../server/background/qualifications.ts';
export const runtime = 'nodejs';
type Context = { params: Promise<{cli:string}> };
export async function GET(request: Request, context: Context) {
  return endpoint(request, async () => controller().qualifications.list(qualificationCli((await context.params).cli)));
}
export async function POST(request: Request, context: Context) {
  return endpoint(request, async () => controller().qualifications.confirm(await jsonBody(request),qualificationCli((await context.params).cli)));
}
