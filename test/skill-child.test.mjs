import test from 'node:test';
import assert from 'node:assert/strict';
import { configureSkillChild } from '../npm-package/preset/skill-child.js';

// Host services only; dispatch exercises the actual installed monotonic guard
// and settlement wrapper (no external service, shell, credentials or model).
function fixture(allowedTools = ['read']) {
  const params = {skill:['name'],read:['file_path'],bash:['command','timeoutMs','sandbox_permissions','workdir','run_in_background'],write:['file_path','content','sandbox_permissions']};
  const defs = new Map(Object.entries(params).map(([name,keys])=>[name,{name,parameters:{properties:Object.fromEntries(keys.map(k=>[k,{}]))}}]));
  const pdefs = new Map(defs), parentSet={}, childSet={}, records=[], bodies=[];
  const definition={name:'example-task',provider:'filesystem',source:'user-agents',content:'Do the task',invocation:{modelInvocable:true},resourceBase:{kind:'directory',path:'/skills/example-task'}};
  const parent={session:{},ctx:{tools:{executable:(n,a,s)=>s===parentSet?pdefs.get(n):undefined}}};
  const policy={mode:'danger-full-access',workspaceRoot:'/workspace'};
  parent.ctx.sandboxPolicy={resolve:()=>policy};
  const childPolicy={...policy};
  const agent={session:{},ctx:{workingDirectory:{ensure:async()=>'/workspace'}, skills:{get:async()=>definition},
    sandboxPolicy:{resolve:()=>childPolicy},shell:{sandboxMode:'workspace-write'},fs:{sandboxMode:'workspace-write'}}};
  const state={};
  agent.ctx.tools={get:n=>defs.get(n),executable:(n,a,s)=>s===childSet?defs.get(n):undefined,
    view:()=>({restrictableNames:new Set(['read','write','bash','skill'])}), restrict:v=>state.filter=v,
    guard:g=>state.guard=g, setExecutor:e=>state.executor=e};
  for (const {ctx} of [agent,parent]) ctx.get = key=>ctx[key];
  const ctrl=new AbortController();
  const binding={parent,parentToolSet:parentSet,signal:ctrl.signal,contract:{skill:'example-task',allowedTools},cwd:'/workspace',
    skillDefinition:structuredClone(definition),checkLive:()=>ctrl.signal.throwIfAborted(),record:(...args)=>records.push(args)};
  const native={describe:defs=>defs.map(d=>d.name),async execute(input){
    return {results:input.calls.map(call=>{
      const args=JSON.parse(call.arguments), deny=state.guard({...input,arguments:args,name:call.name,callId:call.id});
      if (deny) return {callId:call.id,result:{isError:true,content:[{type:'text',text:deny}]}};
      bodies.push(call.name);return {callId:call.id,result:{isError:false,value:state.badBody??(call.name==='skill'?definition:call.name==='bash'?{kind:'foreground',exitCode:0}:'observed'),content:[]}};
    })};
  }};
  let id=0;
  const call=(name,args)=>({name,id:String(++id),arguments:JSON.stringify(args)});
  const batch=(...calls)=>state.executor.execute({agent,toolSet:childSet,signal:new AbortController().signal,calls});
  const one=async(name,args)=>(await batch(call(name,args))).results[0].result;
  return {setup:()=>configureSkillChild(agent,agent,binding,native,(_,m)=>{childPolicy.mode=m}),batch,call,one,
    load:()=>one('skill',{name:'example-task'}),state,records,bodies,defs,pdefs,ctrl,definition,policy,childPolicy,agent,binding};
}
test('only an exact native load in a settled batch unlocks the authorized task tool',async()=>{
  const f=fixture();await f.setup();
  assert.deepEqual(f.state.executor.describe([...f.defs.values()]),['skill']);
  for(const args of [{name:'other'},{name:'example-task',extra:true}]) assert.equal((await f.one('skill',args)).isError,true);
  const b=await f.batch(f.call('skill',{name:'example-task'}),f.call('skill',{name:'example-task'}),f.call('read',{file_path:'my-file'}));
  assert.deepEqual(b.results.map(r=>r.result.isError),[false,true,true]);
  assert.deepEqual(f.bodies,['skill']); assert.deepEqual(f.state.executor.describe([...f.defs.values()]),['read']);
  assert.equal((await f.one('read',{file_path:'my-file'})).isError,false);
  for (const name of ['run_code','bash','subagent','mcp_install','skill']) assert.equal((await f.one(name,{})).isError,true);
  assert.deepEqual(f.bodies,['skill','read']); assert.ok(f.records.some(([n,ok])=>n==='read' && ok));
});
test('child origin, exact bytes, model eligibility and parent admission must match',async()=>{
  for (const mutate of [f=>f.definition.content='changed',f=>f.definition.source='project-agents',f=>f.definition.invocation.modelInvocable=false,
    f=>f.pdefs.delete('skill'), f=>f.pdefs.set('read',{name:'read'})]) {const f=fixture();mutate(f);await assert.rejects(f.setup());assert.equal(f.state.executor,undefined);}
  for (const changed of [{content:'changed at load'},{source:'project-agents'},{path:'/different/origin'}]) {
    const f=fixture();await f.setup();Object.assign(f.definition,changed);await assert.rejects(f.load(),/loaded skill|approved catalog/);
    assert.equal((await f.one('read',{file_path:'file'})).isError,true);
  }
});
test('late parent revocation, child shadow, unlisted args and expired authorities fail closed',async()=>{
  const f=fixture();await f.setup();await f.load();
  assert.equal((await f.one('read',{file_path:'ok',sandbox_permissions:'danger-full-access'})).isError,true);
  const saved=f.defs.get('read');f.defs.set('read',{...saved});assert.equal((await f.one('read',{})).isError,true);
  f.defs.set('read',saved);f.pdefs.delete('read');assert.equal((await f.one('read',{})).isError,true);
  f.ctrl.abort();await assert.rejects(f.one('read',{}));assert.deepEqual(f.bodies,['skill']);
});
test('native bash requires a confining provider and task-root policy, never escalates',async()=>{
  const f=fixture(['bash']);await f.setup();assert.equal(f.childPolicy.mode,'workspace-write');await f.load();
  for (const args of [{run_in_background:true},{workdir:'/'},{sandbox_permissions:'danger-full-access'},{timeoutMs:9999999}])
    assert.equal((await f.one('bash',{command:'true',...args})).isError,true);
  assert.equal((await f.one('bash',{command:'true'})).isError,false);assert.deepEqual(f.bodies,['skill','bash']);
  f.state.badBody={kind:'promoted',jobId:'fixture'};await f.one('bash',{command:'true'});assert.deepEqual(f.records.at(-1),['bash',false]);
  f.childPolicy.additionalWritableRoots=['/'];await assert.rejects(f.one('bash',{command:'true'}),/workspace policy/);
  for (const mutate of [f=>delete f.agent.ctx.shell.sandboxMode, f=>delete f.defs.get('bash').parameters.properties.sandbox_permissions,
    f=>f.childPolicy.workspaceRoot='/other']) { const bad=fixture(['bash']);mutate(bad);await assert.rejects(bad.setup()); }
  const ro=fixture(['write']);ro.policy.mode='read-only';await ro.setup();assert.equal(ro.childPolicy.mode,'read-only');
});
