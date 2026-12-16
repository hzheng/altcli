import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { providerForVersion, VERIFIED_CLAUDE_VERSIONS } from '../../../scripts/background-native.mjs';
import type { QualificationIdentity } from '../../contracts/qualifications.ts';
import { executableFile } from '../cli-defaults.ts';
import { GlobalAIError } from '../global-ai/reads.ts';

export const changed = () => new GlobalAIError('PROFILE_CHANGED','The Background executable or selection changed. Preview again.');
export function verifyFile(path: string, fileId: QualificationIdentity['fileId']) {
  const file = executableFile(path);
  if (file.realpath !== path || !isDeepStrictEqual(file.fileId,fileId)) throw changed();
}
export async function fingerprint(path: string) {
  const file = executableFile(path);
  if (file.realpath !== path) throw changed();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== file.fileId.dev || stat.ino !== file.fileId.ino) throw changed();
    const digest = createHash('sha256');
    for await (const chunk of handle.createReadStream({autoClose:false})) digest.update(chunk);
    verifyFile(path,file.fileId);
    return {...file,sha256:digest.digest('hex')};
  } finally { await handle.close(); }
}
export type Approval = Pick<QualificationIdentity,'realpath'|'fileId'|'version'|'sha256'>;
export function localApproval(db: Database.Database, identity: Approval): string | undefined {
  return db.prepare(`SELECT id FROM background_qualifications WHERE status='qualified'
    AND json_extract(value,'$.preview.realpath')=? AND json_extract(value,'$.preview.version')=?
    AND json_extract(value,'$.preview.sha256')=?`).pluck().get(identity.realpath,identity.version,identity.sha256) as string | undefined;
}
export const builtin = (version:string) => VERIFIED_CLAUDE_VERSIONS.includes(version);
export function unsupported(version: string) {
  if (providerForVersion(version) === 'codex') return new GlobalAIError('ADAPTER_VERSION',
    `Detected ${version}. Codex requires local qualification. Run both checks in CLI installations → Codex.`);
  return new GlobalAIError('ADAPTER_VERSION',`Detected ${version}. Background supports ${VERIFIED_CLAUDE_VERSIONS.join(' or ')}. Other versions need a native capability probe. Qualify this release in CLI installations.`);
}
