import { endpoint } from '../../../../../../server/http.ts';
import { controller } from '../../../../../../server/runtime.ts';
import { AppError } from '../../../../../../core/errors.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request, c: {params:Promise<{id:string}>}) {
  return endpoint(request, async () => {
    const activity = new URL(request.url).searchParams.get('activity');
    if (activity !== null && activity !== 'unverified') throw new AppError('INVALID_INPUT', 'Use activity=unverified or omit it.');
    return controller().launches.relaunchOptions((await c.params).id, activity === 'unverified');
  });
}
