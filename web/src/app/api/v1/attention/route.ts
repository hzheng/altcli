import { requireOwner } from '../../../../server/background/action-context.ts';
import { AppError } from '../../../../core/errors.ts';
import { endpoint, jsonBody } from '../../../../server/http.ts';
import { controller } from '../../../../server/runtime.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  return endpoint(request, () => {
    const params = new URL(request.url).searchParams, status = params.get('status') ?? 'open';
    if (params.has('id')) {
      requireOwner();
      const id = params.get('id')!;
      if (params.size !== 1 || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new AppError('INVALID_INPUT','Choose one attention ID without paging.');
      const item = controller().attention.item(id);
      if (!item) throw new AppError('ATTENTION_UNKNOWN','This attention item is no longer recorded.',404);
      return item;
    }
    if (status !== 'open' && status !== 'resolved') throw new AppError('INVALID_INPUT', 'Choose status open or resolved.');
    return controller().attention.page(status, params.get('cursor'));
  });
}
export async function POST(request: Request) { return endpoint(request, async () => controller().attention.markSeen(await jsonBody(request))); }
