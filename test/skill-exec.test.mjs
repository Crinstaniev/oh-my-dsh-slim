import test from 'node:test';
import assert from 'node:assert/strict';
import {claimSkillChild,runSkillDelegation,skillContract} from '../npm-package/preset/skill-exec.js';
import {roleFilter} from '../npm-package/preset/role-composition.js';
import {roleSupportsMcp} from '../npm-package/preset/role-mcp.js';

const task={skill:'installed-fixture',goal:'inspect a fixture',acceptance:'report a fixture value',allowedTools:['read']};
function fixture(run=()=>{}) {
  const opts={model:'flash',provider:'fixture'};
  const parent={id:'p',session:{id:'p',header:{}}};
  const exec={agent:parent,callId:'call',toolSet:{},signal:new AbortController().signal};
  const state={tools:{read:{},skill:{}},prompts:[],started:0,grant:false};
  const deps={pin:()=>opts,admitted:n=>state.tools[n],granted:()=>state.grant,
    approve:async req=>{state.prompts.push(req);return 'allowed-once';},lookup:async name=>({cwd:'/fixture',skillDefinition:{name,provider:'fixture',content:'Inspect fixture.'}}),
    subagents:{resolveMaxDepth:()=>1,startActivation:async spec=>{
      state.started++;
      const agent={id:spec.childId,options:opts,session:{id:spec.childId,header:{parentSession:parent.id},ownEvents:()=>[{type:'subagent/descriptor',data:{label:spec.label}}]}};
      state.agent=agent;
      return {childId:spec.childId,result:(async()=>{await run(agent,state,deps);return {stopReason:'completed',output:[{type:'text',text:'worker claim'}]};})(),dispose:async()=>{}};
    }}};
  return {state,deps,start:()=>runSkillDelegation(task,exec,deps)};
}

test('bounded task rejects extra fields and authority, copies contract and nested allowlist',()=>{
  const input=structuredClone(task), contract=skillContract(input);
  input.allowedTools.push('bash');assert.deepEqual(contract,task);assert.ok(Object.isFrozen(contract.allowedTools));
  for(const extra of [{skill:'../x'},{allowedTools:['read','read']},{goal:''},{cwd:'/tmp'},{allowedTools:['run_code']},{allowedTools:['subagent']},{allowedTools:['skill']}]) assert.throws(()=>skillContract({...task,...extra}),/Invalid skill task/);
  assert.deepEqual(roleFilter('skill-executor',{tools:['read','bash','subagent','run_code']}),{allow:['read','bash']});assert.equal(roleSupportsMcp('skill-executor'),false);
});

test('exactly bound owner and evidence survive child failure, cannot reclaim or continue',async()=>{
  let binding;
  const f=fixture((agent)=>{
    assert.throws(()=>claimSkillChild({...agent,session:{...agent.session,header:{parentSession:'wrong'}}}),/No matching/);
    assert.throws(()=>claimSkillChild({...agent,options:{model:'main',provider:'wrong'}}),/preserve pinned/);
    binding=claimSkillChild(agent);binding.checkLive();assert.throws(()=>claimSkillChild(agent),/No matching/);
    binding.record('skill',true);binding.record('read',false);throw Error('worker failed after calls');
  });
  const out=JSON.parse(await f.start());assert.equal(out.state,'worker-failed');assert.equal(out.childId,f.state.agent.id);assert.equal(out.retry,false);
  assert.deepEqual(out.calls,[{name:'skill',ok:true},{name:'read',ok:false}]);assert.equal(out.skillLoaded,true);assert.match(f.state.prompts[0].reason,/installed-fixture/);
  assert.throws(()=>binding.checkLive(),/expired/);assert.throws(()=>claimSkillChild(f.state.agent),/No matching/);
});

test('never starts child on denied/missing approval, missing native admission, unknown skill, or pin refusal',async()=>{
  for(const [mutate,msg] of [[f=>{f.deps.approve=()=>undefined;},/unavailable/],[f=>{f.deps.approve=()=>'rejected';},/rejected/],[f=>{delete f.state.tools.read;},/not admitted/],[f=>{f.deps.lookup=async()=>({cwd:'/x'});},/definition/],[f=>{f.deps.pin=()=>{throw Error('unauthorized model');};},/unauthorized/]]) {
    const f=fixture();mutate(f);await assert.rejects(f.start(),msg);assert.equal(f.state.started,0);
  }
});

test('standing approval is rechecked; parent admission replacement and pin revocation stop guard',async()=>{
  for(const revoke of [(s)=>{s.grant=false;},(s)=>{s.tools.read={};},(_s,deps)=>{deps.pin=()=>({model:'main',provider:'p'}); }]) {
    const f=fixture((agent,s,deps)=>{const b=claimSkillChild(agent);revoke(s,deps);b.checkLive();});f.state.grant=true;
    const out=JSON.parse(await f.start());assert.equal(out.state,'worker-failed');assert.match(out.error,/authorization changed/);assert.equal(f.state.prompts.length,0);
  }
});

test('worker prose cannot claim a successful skill load',async()=>{
  const f=fixture();const out=JSON.parse(await f.start());assert.equal(out.skillLoaded,false);assert.equal(out.state,'skill-not-loaded');assert.deepEqual(out.calls,[]);
});
