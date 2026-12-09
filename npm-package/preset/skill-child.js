// No skill-specific executables or SDKs: the installed host loader supplies the
// instructions and each granted operation runs in the CHILD's native pipeline.
import { isDeepStrictEqual } from 'node:util';
import { hostImport } from './bridge.js';
import { SKILL_TOOLS } from './skill-child-policy.js';

const mutating = name => ['bash','write','edit'].includes(name);
const modes = ['read-only','workspace-write','danger-full-access'];
const failure = reason => { throw new Error('Bounded skill task: ' + reason); };
function matches(value, expected) {
  return value?.name === expected.name && value.provider === expected.provider &&
    isDeepStrictEqual(value.resourceBase, expected.resourceBase) && typeof expected.content === 'string' &&
    value.content === expected.content;
}

// The rc.5 native result projects only name, provider, resourceBase and content.
// Resolve the catalog separately to check model eligibility and path/source.
async function verifyCatalog(agent, binding) {
  const def = await agent.ctx.get('skills').get(binding.contract.skill, {scope:agent,cwd:binding.cwd,signal:binding.signal});
  if (def?.invocation?.modelInvocable !== true || !matches(def,binding.skillDefinition) ||
      def.source !== binding.skillDefinition.source || def.path !== binding.skillDefinition.path)
    failure('child skill definition differs from approved catalog');
}

function policy(agent) { return agent.ctx.get('sandboxPolicy').resolve({session:agent.session}); }
function checkPolicy(agent, live) {
  const child = policy(agent), parent = policy(live.parent);
  if (!modes.includes(parent.mode) || !modes.slice(0,2).includes(child.mode) ||
      modes.indexOf(child.mode) > modes.indexOf(parent.mode) || child.workspaceRoot !== live.cwd ||
      parent.workspaceRoot !== live.cwd || child.additionalWritableRoots?.length)
    failure('no matching confined workspace policy');
  for (const name of live.contract.allowedTools.filter(mutating)) {
    const service = name === 'bash' ? agent.ctx.get('shell') : agent.ctx.get('fs');
    if (!modes.includes(service?.sandboxMode)) failure('native ' + name + ' backend does not advertise sandbox enforcement');
  }
}

// Exported for deterministic pipeline tests. The actual plugin obtains live
// only by claiming the one-child reservation, never from model arguments.
export async function configureSkillChild(agent, scope, binding, native, setMode) {
  if (scope !== agent || !binding.signal || !binding.parentToolSet) failure('missing agent-scoped authority');
  binding.checkLive();
  const names = ['skill', ...binding.contract.allowedTools];
  if (names.length !== new Set(names).size || names.slice(1).some(n=>!SKILL_TOOLS.includes(n))) failure('unsupported tool grant');
  const cwd = await agent.ctx.get('workingDirectory').ensure(agent, binding.signal);
  if (!cwd || cwd !== binding.cwd) failure('child workspace differs from task workspace');
  await verifyCatalog(agent,binding);
  const tools = agent.ctx.get('tools'), defs = new Map();
  for (const name of names) {
    const def = tools.get(name, scope);
    if (def?.name !== name || binding.parent.ctx.get('tools').executable(name,binding.parent,binding.parentToolSet) !== def)
      failure('missing identically admitted parent/child tool: ' + name);
    // dsh-tool-bash/fs advertise this field only for a confining backend.
    if (mutating(name) && !def.parameters?.properties?.sandbox_permissions) failure('unconfined native tool: ' + name);
    defs.set(name,def);
  }
  if (names.some(mutating)) {
    const current = policy(agent), parent = policy(binding.parent);
    if (!modes.includes(parent.mode) || !modes.includes(current.mode)) failure('unknown file policy');
    const mode = modes[Math.min(1, modes.indexOf(parent.mode), modes.indexOf(current.mode))];
    if (current.mode !== mode) setMode(agent.session, mode);
    checkPolicy(agent,binding);
  }
  binding.checkLive();
  const restrictable = tools.view(scope).restrictableNames;
  tools.restrict({allow:names.filter(n=>restrictable.has(n))});
  attachBoundary(agent, defs, new WeakRef(binding), native);
}

// The continuable child retains no strong reference to the approval, parent,
// frozen step admission, or skill body once the parent invocation settles.
function attachBoundary(agent, defs, reference, native) {
  const tools = agent.ctx.get('tools');
  let loaded = false, active;
  function live() {
    const b = reference.deref();
    if (!b) failure('expired grant');
    b.checkLive(); b.signal.throwIfAborted();
    if (b.contract.allowedTools.some(mutating)) checkPolicy(agent,b);
    return b;
  }
  tools.guard(exec => {
    try {
      const b = live(), d = defs.get(exec.name), args = exec.arguments;
      if (!active || exec.parent || exec.agent !== agent || !exec.toolSet || active.toolSet !== exec.toolSet ||
          active.calls.get(exec.callId) !== exec.name || active.accepted.has(exec.callId) || !d ||
          tools.executable(exec.name,agent,exec.toolSet) !== d || tools.get(exec.name,agent) !== d ||
          b.parent.ctx.get('tools').executable(exec.name,b.parent,b.parentToolSet) !== d) return 'Tool outside current skill grant';
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key=>!Object.hasOwn(d.parameters.properties,key) ||
           ['sandbox_permissions','justification','run_in_background','workdir'].includes(key))) return 'Unsupported skill tool arguments';
      if (exec.name === 'skill' ? (loaded || active.loading || Object.keys(args).length !== 1 || args.name !== b.contract.skill) : !loaded)
        return 'Load only the assigned skill before other operations';
      if (exec.name === 'bash' && args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 1 || args.timeoutMs > 600000))
        return 'Invalid bash timeout';
      if (exec.name === 'skill') active.loading = true;
      active.accepted.add(exec.callId);
    } catch { return 'Expired or altered skill grant'; }
  });
  tools.setExecutor({
    describe: visible => native.describe(visible.filter(d=>defs.get(d.name) === d && (loaded ? d.name !== 'skill' : d.name === 'skill'))),
    async execute(input) {
      const b = live();
      if (input.agent !== agent || !input.toolSet || active || !input.calls.length || new Set(input.calls.map(c=>c.id)).size !== input.calls.length)
        failure('invalid or concurrent skill batch');
      const signal = AbortSignal.any([input.signal,b.signal]);
      active = {toolSet:input.toolSet, calls:new Map(input.calls.map(c=>[c.id,c.name])), accepted:new Set()};
      try {
        const batch = await native.execute({...input,signal});
        if (batch.results.length !== input.calls.length) failure('uncorrelated native settlement');
        for (const [i,{callId,result}] of batch.results.entries()) {
          const {name,id} = input.calls[i];
          if (callId !== id) failure('uncorrelated native settlement');
          let ok = result.isError === false && active.accepted.has(callId);
          if (name === 'skill' && ok) {
            if (!matches(result.value,b.skillDefinition)) failure('loaded skill does not match approved content');
            await verifyCatalog(agent,b);
            loaded = true;
          }
          if (name === 'bash' && ok) ok = result.value?.kind === 'foreground' && result.value.exitCode === 0 &&
              !result.value.timedOut && !result.value.aborted && !result.value.sandbox?.denied;
          if (defs.has(name)) b.record(name,ok);
        }
        return batch;
      } finally { active = undefined; }
    },
  });
}

export async function installSkillChild(agent,ctx,scopeOf,binding) {
  const [{NativeToolExecutor},{setSandboxMode}] = await Promise.all([
    hostImport(ctx,'@deepseek-ai/dsh-tool-executor-native'), hostImport(ctx,'@deepseek-ai/dsh-sandbox-policy'),
  ]);
  await configureSkillChild(agent,scopeOf(agent.ctx),binding,new NativeToolExecutor(agent.ctx),setSandboxMode);
}
