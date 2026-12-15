import { endpoint, jsonBody } from '../../../../server/http.ts';
import { controller } from '../../../../server/runtime.ts';
export const runtime = 'nodejs';
export async function GET(request: Request) { return endpoint(request, () => controller().notices.view()); }
export async function PATCH(request: Request) { return endpoint(request, async () => controller().notices.save(await jsonBody(request))); }
