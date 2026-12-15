import { request } from 'node:https';
import type { NoticeReceipt } from '../contracts/notices.ts';

export type Outcome = Pick<NoticeReceipt,'code'|'messageId'> & { status: 'failed'|'uncertain'|'sent' };
export const failure = (code: string, possible = false): Outcome => ({ status: possible ? 'uncertain' : 'failed', code, messageId:null });

/** One POST to the configured root. No follow, retry, shared cookie jar or response logging. */
export function publish(server: string, body: string, token?: string, timeout = 10_000, ca?: Buffer): Promise<Outcome> {
  if (Buffer.byteLength(body) > 4096) return Promise.resolve(failure('request-size'));
  return new Promise(resolve => {
    let connected = false, done = false;
    const req = request(server, {method:'POST',agent:false,ca,rejectUnauthorized:true,
      headers:{'content-type':'application/json; charset=utf-8', ...(token ? {authorization:'Bearer '+token} : {})}});
    const timer = setTimeout(() => finish(failure('timeout',true)),timeout);
    function finish(result: Outcome) {
      if (done) return;
      done = true; clearTimeout(timer); req.destroy(); resolve(result);
    }
    req.on('socket', socket => socket.once('secureConnect', () => { connected = true; }));
    req.on('error', () => finish(failure('connection',connected)));
    req.on('response', response => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) return finish(failure('http-'+status,status < 400 || status >= 500));
      const parts: Buffer[] = []; let bytes = 0;
      response.on('error', () => finish(failure('response',true)));
      response.on('aborted', () => finish(failure('disconnect',true)));
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 65536) return finish(failure('response-size',true));
        parts.push(chunk);
      });
      response.on('end', () => {
        try {
          const {id} = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) && (!token || !id.includes(token)))
            return finish({status:'sent',code:'accepted',messageId:id});
        } catch { /* No trustworthy receipt. */ }
        finish(failure('receipt',true));
      });
    });
    req.end(body);
  });
}
