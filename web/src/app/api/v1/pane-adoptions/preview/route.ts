import { endpoint, jsonBody } from '../../../../../server/http.ts';
import { controller } from '../../../../../server/runtime.ts';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  return endpoint(request, async () => controller().launches.previewPaneAdoption(await jsonBody(request)));
}
