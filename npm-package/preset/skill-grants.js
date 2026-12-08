// This is operator consent, not a role override. Read only the active host's
// explicit user layer, not cwd files, merged factory/named settings or env.
import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';

export function skillFingerprint(def) {
  if (!def || typeof def.content !== 'string' || !def.content.trim() || typeof def.name !== 'string' || !def.name || typeof def.provider !== 'string' || !def.provider) return undefined;
  const base = def.resourceBase;
  const ref = base?.kind === 'directory' ? base.path : base?.kind === 'url' ? base.url : base?.description;
  // This pins loaded instructions and origin, NOT arbitrary files mentioned
  // in those instructions. Granting a shell requires trusting those files too.
  return createHash('sha256').update(JSON.stringify([def.name,def.provider,def.source??null,def.path??null,base?.kind??null,ref??null,def.content])).digest('hex');
}
export function approvedProfileGrant(ctx,contract,definition,cwd) {
  if (!contract || typeof cwd !== 'string' || !isAbsolute(cwd) || contract.skill !== definition?.name || !Array.isArray(contract.allowedTools)) return false;
  const fp=skillFingerprint(definition);
  if (!fp) return false;
  const grants=ctx?.get?.('settings')?.describe?.().find(row=>row.ns==='oh-my-dsh-slim')?.user?.skillGrants;
  const g=grants && Object.hasOwn(grants,contract.skill) && grants[contract.skill];
  return Boolean(g && g.workspace===cwd && g.fingerprint===fp && Array.isArray(g.tools) && contract.allowedTools.every(t=>typeof t==='string' && g.tools.includes(t)));
}
