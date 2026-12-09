// Short-lived task authority owned by one live parent tool call, never by a label.
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { hostImport } from './bridge.js';
import { resolveRole, authorizeRolePin, isSubagent } from './roles.js';
import { TASK_ROLE_IDS } from './role-ids.js';
import { runActivation } from './routed-plan.js';
import { SKILL_TOOLS, skillToolCeiling } from './skill-child-policy.js';
import { approvedProfileGrant, skillFingerprint } from './skill-grants.js';

const pending = new Map();
const marker = ' · slim-task:';
const labelFor = (roleId,id) => roleId + marker + id;
function descriptorLabel(agent) {
  const session = agent?.session;
  const events = session?.ownEvents?.() ?? session?.snapshotEvents?.(session.inheritedEventCount ?? 0) ?? session?.events?.slice(session.inheritedEventCount ?? 0);
  return events?.find(e => e.type === 'subagent/descriptor')?.data?.label;
}
// Recognize a reserved child even if a host lost the label; recognize a
// persisted task label even if its reservation is gone (including old roles).
// Neither signal alone authorizes a claim.
export function isSkillChild(agent) {
  const label = descriptorLabel(agent);
  const sep = typeof label === 'string' ? label.indexOf(' · ') : -1;
  return pending.has(agent?.id) || (sep > 0 && label.startsWith(marker,sep));
}
const fields = ['skill','goal','acceptance','allowedTools'];

export function skillContract(args) {
  if (!args || ![Object.prototype,null].includes(Object.getPrototypeOf(args)) || Reflect.ownKeys(args).length !== fields.length ||
      !fields.every(k=>Object.hasOwn(args,k)) || typeof args.skill !== 'string' || args.skill.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(args.skill) ||
      ![args.goal,args.acceptance].every(s=>typeof s==='string' && s.trim() && s.length<=4096 && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s)) ||
      !Array.isArray(args.allowedTools) || args.allowedTools.length>SKILL_TOOLS.length || new Set(args.allowedTools).size!==args.allowedTools.length ||
      !Array.from(args.allowedTools).every(t=>SKILL_TOOLS.includes(t))) throw new Error('Invalid skill task: expected one installed skill, goal, acceptance and distinct supported native tools');
  return Object.freeze({skill:args.skill,goal:args.goal,acceptance:args.acceptance,allowedTools:Object.freeze([...args.allowedTools])});
}

function checkChildRoute(agent,pin) {
  const actual = agent.session.requestHeader?.()?.config ?? agent.options;
  if (actual?.model !== pin.model || actual.provider !== pin.provider) throw new Error('Host did not preserve pinned skill worker model');
}
export function claimSkillChild(agent) {
  const live = pending.get(agent.id);
  const label = descriptorLabel(agent);
  if (!live || live.owner || agent.session.id!==agent.id || label!==labelFor(live.roleId,agent.id) || agent.session.header?.parentSession!==live.parent.id)
    throw new Error('No matching live skill task; cannot resume or retry a skill worker');
  checkChildRoute(agent,live.options);
  live.checkLive();
  live.owner=agent;
  return live;
}

export async function runSkillDelegation(roleId,args,exec,deps) {
  if (!TASK_ROLE_IDS.includes(roleId)) throw new Error('Role does not support skill tasks');
  const contract = skillContract(args), parent = exec.agent;
  if (!exec.toolSet || !parent?.id || parent.session?.id!==parent.id || isSubagent(parent)) throw new Error('Skill delegation requires a live root step');
  if (contract.allowedTools.some(n=>!skillToolCeiling(roleId).includes(n))) throw new Error('Tool outside role skill ceiling: '+roleId);
  const signal = AbortSignal.any([exec.signal,AbortSignal.timeout(600000)]);
  const names = ['skill',...contract.allowedTools], options = deps.pin(contract);
  const authorized = new Map(names.map(n=>[n,deps.admitted(n)]));
  for (const [name,def] of authorized) if (!def) throw new Error('Native tool not admitted by parent: '+name);
  const {cwd,skillDefinition} = await deps.lookup(contract.skill,signal);
  const fingerprint = skillFingerprint(skillDefinition);
  if (!isAbsolute(cwd) || !fingerprint || skillDefinition?.name!==contract.skill) throw new Error('No matching model-invocable skill definition');
  const standing = deps.granted(contract,skillDefinition,cwd) === true;
  if (!standing) {
    const reason = 'Allow this worker to independently execute one installed skill task? '+JSON.stringify({roleId,contract,cwd,provider:options.provider,model:options.model,skillProvider:skillDefinition.provider,resourceBase:skillDefinition.resourceBase,fingerprint})+
      (contract.allowedTools.includes('bash')?' Bash grants general foreground shell access under host policy, not a command, path or network allowlist.':'');
    const outcome = await deps.approve({agent:parent,toolName:'subagent_'+roleId,callId:exec.callId,reason,signal});
    if (outcome!=='allowed-once') throw new Error('No matching standing grant and native skill approval '+(outcome??'unavailable')+'; no child started. Skill fingerprint: '+fingerprint);
  }
  const childId=randomUUID(), calls=[];
  let loaded=false, totalCalls=0;
  const live={roleId,parent,parentToolSet:exec.toolSet,options,contract,skillDefinition,cwd,signal,
    checkLive() {
      signal.throwIfAborted();
      if (pending.get(childId)!==live || JSON.stringify(deps.pin(contract))!==JSON.stringify(options) ||
          names.some(n=>deps.admitted(n)!==authorized.get(n)) || (standing && deps.granted(contract,skillDefinition,cwd)!==true)) throw new Error('Skill task expired or authorization changed');
      if (live.owner) checkChildRoute(live.owner,options);
    },
    record(name,ok) {
      if (pending.get(childId)!==live || !names.includes(name)) return;
      if (name==='skill' && ok===true) loaded=true;
      totalCalls++;
      if (calls.length<128) calls.push({name,ok:ok===true});
    }};
  pending.set(childId,live);
  try {
    live.checkLive();
    let report, failure;
    try {
      // JSON, not a user slash gesture: the child must load the bound definition itself.
      report=await runActivation(deps.subagents,{childId,label:labelFor(roleId,childId),cwd,parent,signal,agentOptions:options,
        prompt:[{type:'text',text:'Load the assigned skill using the native skill tool first. Execute the task independently using only its approved tools. Return evidence and uncertainties. For asynchronous work, submit once and report submitted with the observed Job/Run ID, not completed. For a status or download request, use the supplied ID; never resubmit. Never repeat an uncertain side effect. Task JSON: '+JSON.stringify(contract).replaceAll('/','\\u002f')}]});
    } catch(error) { failure=String(error?.message??error).slice(0,1024); }
    // A settled tool call is not proof of an external job outcome. Never infer
    // success from worker prose or discard observed effects on worker failure.
    return JSON.stringify({childId,roleId,skill:contract.skill,provider:options.provider,model:options.model,skillLoaded:loaded,
      state:failure?'worker-failed':loaded?'worker-completed':'skill-not-loaded',calls,totalCalls,
      ...(failure?{error:failure}:{}),workerReport:report?.slice(0,10000)??'',retry:false});
  } finally { pending.delete(childId); }
}

// Called only by the existing role tool's structured branch. No second tool,
// role registration, or independently configurable model selection.
export async function executeRoleSkill(ctx,role,task,exec) {
  const [{scopeOf},{isModelInvocable}] = await Promise.all(['dsh-scope','dsh-skill'].map(n=>hostImport(ctx,'@deepseek-ai/'+n)));
  const parent=exec.agent, subagents=ctx.get('subagents');
  return runSkillDelegation(role.roleId,task,exec,{subagents,
    pin(contract) {
      const current=resolveRole(role.config,ctx), configured=current.roleConfig, opts=current.stock.agentOptions;
      if (!current.enabled || !configured?.enabled || !configured.model || !configured.provider || !opts?.provider || !opts.model)
        throw new Error('Bounded skill task requires enabled '+role.roleId+' with an explicit provider/model pin');
      const names=['skill',...contract.allowedTools], row=role.config.definition;
      for (const n of names) if ([configured.tools,row.allow].some(a=>a?.length && !a.includes(n)) ||
          configured.deny?.includes(n) || row.deny?.includes(n)) throw new Error('Tool denied by role policy: '+n);
      authorizeRolePin(parent,opts);
      if (subagents.getProvider('spawn')?.capabilities?.agentOptions!==true) throw new Error('Host cannot pin skill worker model');
      return opts;
    },
    admitted(name) {const scope=scopeOf(parent.ctx); return scope && parent.ctx.get('tools').executable(name,scope,exec.toolSet);},
    async lookup(skill,signal) {
      const cwd=await parent.ctx.get('workingDirectory').ensure(parent,signal);
      const def=await parent.ctx.get('skills').get(skill,{cwd,signal,scope:parent});
      if (!def || !isModelInvocable(def)) throw new Error('Unknown or non-model-invocable skill: '+skill);
      return {cwd,skillDefinition:structuredClone(def)};
    },
    granted:(contract,def,cwd)=>approvedProfileGrant(ctx,contract,def,cwd),
    approve:req=>parent.ctx.get('approval')?.request(req),
  });
}
