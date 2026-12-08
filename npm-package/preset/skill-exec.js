// Short-lived task authority owned by one live parent tool call, never by a label.
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { hostImport } from './bridge.js';
import { loadConfig } from './config.js';
import { resolveRole, authorizeRolePin, isSubagent } from './roles.js';
import { runActivation } from './routed-plan.js';
import { SKILL_TOOLS } from './skill-child-policy.js';
import { approvedProfileGrant, skillFingerprint } from './skill-grants.js';

const pending = new Map();
const parentTool = 'subagent_skill_executor';
const labelFor = id => 'skill-executor · slim-task:' + id;
const fields = ['skill','goal','acceptance','allowedTools'];
const required = {type:'string',required:true};
const parameters = {skill:required,goal:required,acceptance:required,allowedTools:{type:'array',required:true,items:{type:'string',enum:SKILL_TOOLS}}};
const output = {schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};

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
  const label = agent.session?.ownEvents?.().find(e=>e.type==='subagent/descriptor')?.data?.label;
  if (!live || live.owner || agent.session.id!==agent.id || label!==labelFor(agent.id) || agent.session.header?.parentSession!==live.parent.id)
    throw new Error('No matching live skill task; cannot resume or retry a skill worker');
  checkChildRoute(agent,live.options);
  live.checkLive();
  live.owner=agent;
  return live;
}

export async function runSkillDelegation(args,exec,deps) {
  const contract = skillContract(args), parent = exec.agent;
  if (!exec.toolSet || !parent?.id || parent.session?.id!==parent.id || isSubagent(parent)) throw new Error('Skill delegation requires a live root step');
  const signal = AbortSignal.any([exec.signal,AbortSignal.timeout(600000)]);
  const names = ['skill',...contract.allowedTools], options = deps.pin(contract);
  const authorized = new Map(names.map(n=>[n,deps.admitted(n)]));
  for (const [name,def] of authorized) if (!def) throw new Error('Native tool not admitted by parent: '+name);
  const {cwd,skillDefinition} = await deps.lookup(contract.skill,signal);
  const fingerprint = skillFingerprint(skillDefinition);
  if (!isAbsolute(cwd) || !fingerprint || skillDefinition?.name!==contract.skill) throw new Error('No matching model-invocable skill definition');
  const standing = deps.granted(contract,skillDefinition,cwd) === true;
  if (!standing) {
    const reason = 'Allow this worker to independently execute one installed skill task? '+JSON.stringify({contract,cwd,provider:options.provider,model:options.model,skillProvider:skillDefinition.provider,resourceBase:skillDefinition.resourceBase,fingerprint})+
      (contract.allowedTools.includes('bash')?' Bash grants general foreground shell access under host policy, not a command, path or network allowlist.':'');
    const outcome = await deps.approve({agent:parent,toolName:parentTool,callId:exec.callId,reason,signal});
    if (outcome!=='allowed-once') throw new Error('No matching standing grant and native skill approval '+(outcome??'unavailable')+'; no child started. Skill fingerprint: '+fingerprint);
  }
  const childId=randomUUID(), calls=[];
  let loaded=false, totalCalls=0;
  const live={parent,parentToolSet:exec.toolSet,options,contract,skillDefinition,cwd,signal,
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
      report=await runActivation(deps.subagents,{childId,label:labelFor(childId),cwd,parent,signal,agentOptions:options,
        prompt:[{type:'text',text:'Load the assigned skill using the native skill tool first. Execute the task independently using only its approved tools. Return evidence and uncertainties; never repeat an uncertain side effect. Task JSON: '+JSON.stringify(contract).replaceAll('/','\\u002f')}]});
    } catch(error) { failure=String(error?.message??error).slice(0,1024); }
    // A settled tool call is not proof of an external job outcome. Never infer
    // success from worker prose or discard observed effects on worker failure.
    return JSON.stringify({childId,skill:contract.skill,provider:options.provider,model:options.model,skillLoaded:loaded,
      state:failure?'worker-failed':loaded?'worker-completed':'skill-not-loaded',calls,totalCalls,
      ...(failure?{error:failure}:{}),workerReport:report?.slice(0,10000)??'',retry:false});
  } finally { pending.delete(childId); }
}

export async function applySkillParent(ctx,role) {
  const [{defineTool},{scopeOf},{isModelInvocable}] = await Promise.all(['dsh-tools','dsh-scope','dsh-skill'].map(n=>hostImport(ctx,'@deepseek-ai/'+n)));
  ctx.effect(()=>ctx.tools.register(defineTool({name:parentTool,parameters,output,
    description:'Specify one installed skill, goal, acceptance and explicit native tools (skill loading implicit). Await an independently executing pinned worker; do not duplicate or retry submissions. Requires standing operator grant or native approval. Bash authorizes general foreground shell under host policy.',
    async execute(args,exec) {
      const parent=exec.agent;
      return runSkillDelegation(args,exec,{subagents:ctx.subagents,
        pin(contract) {
          const current=resolveRole(role.config,ctx), configured=loadConfig(ctx).roles['skill-executor'], opts=current.stock.agentOptions;
          if (!current.enabled || !configured?.model || !configured.provider || !opts?.provider || !opts.model ||
              !['skill',...contract.allowedTools].every(n=>current.toolFilter?.allow?.includes(n) && !current.toolFilter?.deny?.includes(n))) throw new Error('Skill executor requires an enabled explicit provider/model pin and permitted native tools');
          authorizeRolePin(parent,opts);
          if (ctx.subagents.getProvider('spawn')?.capabilities?.agentOptions!==true) throw new Error('Host cannot pin skill worker model');
          return opts;
        },
        admitted(name) {const scope=scopeOf(parent.ctx);return scope && ctx.tools.executable(name,scope,exec.toolSet);},
        async lookup(skill,signal) {
          const cwd=await ctx.workingDirectory.ensure(parent,signal);
          const def=await ctx.skills.get(skill,{cwd,signal,scope:parent});
          if (!def || !isModelInvocable(def)) throw new Error('Unknown or non-model-invocable skill: '+skill);
          return {cwd,skillDefinition:structuredClone(def)};
        },
        granted:(contract,def,cwd)=>approvedProfileGrant(ctx,contract,def,cwd),
        approve:req=>parent.ctx.get('approval')?.request(req),
      });
    }}),{when:({agent})=>!!agent?.session && !isSubagent(agent) && resolveRole(role.config,ctx).enabled}),'bounded installed-skill delegation');
}
