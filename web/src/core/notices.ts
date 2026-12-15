import type { NoticeUpdate } from '../contracts/notices.ts';

export const validNoticeToken = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9._~+/-]{1,512}={0,2}$/.test(s);
export function noticeProblem(input: NoticeUpdate, origins: string[]): string | null {
  if (!input || typeof input !== 'object' || typeof input.server !== 'string' || input.server.length > 512 ||
    !/^https:\/\/[^/?#@\\\s]+\/?$/.test(input.server)) return 'Enter an HTTPS server origin without a path or credentials.';
  try { if (new URL(input.server).origin !== input.server.replace(/\/$/, '')) throw new Error(); }
  catch { return 'Enter a canonical HTTPS server origin.'; }
  if (typeof input.topic !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.topic) || ['docs','static','file','app','settings','account','signup','login','v1'].includes(input.topic))
    return 'Choose a topic with up to 64 letters, digits, underscores or hyphens.';
  if (!origins.includes(input.consoleOrigin)) return 'Choose an allowed Console origin.';
  if (typeof input.enabled !== 'boolean' || typeof input.details !== 'boolean' ||
    !Number.isSafeInteger(input.expectedRevision) || !['keep','replace','clear'].includes(input.credential) ||
    Object.keys(input).some(k => !['server','topic','consoleOrigin','enabled','details','expectedRevision','credential'].includes(k) &&
      !(k === 'token' && input.credential === 'replace'))) return 'Invalid phone notice settings.';
  if (input.credential === 'replace' && !validNoticeToken(input.token)) return 'Enter a valid publishing token.';
  return null;
}
