import type { ExecutableSource } from '../contracts/cli-defaults';

export function ExecutableSourceLabel({source}: {source: ExecutableSource}) {
  return <small className="fine">{source.cli} default · {source.path ?? 'Host PATH'} · revision {source.revision}</small>;
}
