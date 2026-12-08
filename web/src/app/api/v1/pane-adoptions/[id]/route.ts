import { endpoint, jsonBody } from '../../../../../server/http.ts';
import { controller } from '../../../../../server/runtime.ts';
export const runtime = 'nodejs';
export async function DELETE(request: Request, context: {params:Promise<{id:string}>}) {
  return endpoint(request, async () => controller().launches.stopManagingPane((await context.params).id,await jsonBody(request)));
}
