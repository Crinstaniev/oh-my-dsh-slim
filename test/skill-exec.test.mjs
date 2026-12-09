import test from 'node:test';
import assert from 'node:assert/strict';
import {claimSkillChild,executeRoleSkill,runSkillDelegation,skillContract} from '../npm-package/preset/skill-exec.js';
import {roleFilter} from '../npm-package/preset/role-composition.js';
import {composeChild} from '../npm-package/preset/role-composition.js';
import {withRoleTasks} from '../npm-package/preset/roles.js';
import {bindProfileContext} from '../npm-package/preset/config.js';
import {TASK_ROLE_IDS} from '../npm-package/preset/role-ids.js';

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
  return {state,deps,start:(role='explorer',input=task)=>runSkillDelegation(role,input,exec,deps)};
}

test('bounded task rejects extra fields and authority, copies contract and nested allowlist',()=>{
  const input=structuredClone(task), contract=skillContract(input);
  input.allowedTools.push('bash');assert.deepEqual(contract,task);assert.ok(Object.isFrozen(contract.allowedTools));
  for(const extra of [{skill:'../x'},{allowedTools:['read','read']},{goal:''},{cwd:'/tmp'},{allowedTools:['run_code']},{allowedTools:['subagent']},{allowedTools:['skill']}]) assert.throws(()=>skillContract({...task,...extra}),/Invalid skill task/);
  for (const role of TASK_ROLE_IDS) assert.ok(roleFilter(role,{tools:['skill']}).deny.includes('skill'));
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
  assert.equal(f.state.prompts[0].toolName,'subagent_explorer');assert.equal(out.roleId,'explorer');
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

test('read roles cannot request write-capable tools, and special roles cannot own skill tasks',async()=>{
  for (const role of ['oracle','explorer','librarian']) for (const name of ['bash','edit','write']) {
    const f=fixture();await assert.rejects(f.start(role,{...task,allowedTools:[name]}),/ceiling/);assert.equal(f.state.prompts.length,0);assert.equal(f.state.started,0);
  }
  for (const role of ['observer','council','skill-executor','relay']) await assert.rejects(fixture().start(role),/does not support/);
});

test('skill mode requires explicit enabled role pin and operator tool policy before lookup or approval',async()=>{
  const options={provider:'fixture',model:'flash'}, document={roles:{fixer:{...options}}};
  const ctx={loader:{config:{baseUrl:'file:///fixture'},internal:{import:async name=>name.endsWith('dsh-scope')?{scopeOf:c=>c.scope}:{isModelInvocable:()=>true}}},
    get:name=>({omdsProfiles:{read:()=>document},subagents:{getProvider:()=>({capabilities:{agentOptions:true}})}})[name]};
  bindProfileContext(ctx,'existing-profile');
  const parent={id:'parent',options,session:{id:'parent',header:{},snapshotEvents:()=>[]},ctx:{scope:{},get:()=>{throw Error('unexpected native lookup');}}};
  const exec={agent:parent,toolSet:{},signal:new AbortController().signal};
  for (const [profile,msg] of [[{},/explicit/],[{enabled:false,...options},/enabled/],
    [{...options,deny:['skill']},/denied.*skill/],[{...options,deny:['read']},/denied.*read/],
    [{...options,tools:['read']},/denied.*skill/],[{...options,tools:['skill']},/denied.*read/],
    [{provider:'fixture',model:'unauthorized'},/not allowed/]]) {
    document.roles.fixer=profile;
    await assert.rejects(executeRoleSkill(ctx,{roleId:'fixer',config:{definition:{roleId:'fixer'},provider:'spawn'}},task,exec),msg);
  }
});

test('stock role tools accept exactly one mode and keep the normal result intact',()=>{
  const stock={description:'Normal role.',parameters:{type:'object',required:['prompt','description'],properties:{prompt:{type:'string'},description:{type:'string'}}},
    output:{schema:{type:'object'},render:(a,v)=>[{type:'text',text:v.name}],presentationMeta:(_a,v)=>({name:v.name})},
    isConcurrencySafe:()=>true,execute:a=>({name:a.description})};
  const handlers={skillTask:()=> 'skill receipt',relayTask:()=> 'relay receipt'};
  for (const roleId of TASK_ROLE_IDS) {
    const tool=withRoleTasks(stock,roleId,handlers), args={description:'inspect',prompt:'ordinary'}, v=tool.execute(args);
    assert.throws(()=>tool.execute({description:'missing prompt'}),/Missing ordinary delegation argument: prompt/);
    assert.throws(()=>tool.execute({prompt:'missing label'}),/Missing ordinary delegation argument: description/);
    assert.deepEqual(v,stock.execute(args));assert.deepEqual(tool.output.render(args,v),stock.output.render(args,v));
    assert.deepEqual(tool.output.presentationMeta(args,v),stock.output.presentationMeta(args,v));assert.equal(tool.isConcurrencySafe(args),true);
    const wrapped={skillTask:task}; assert.equal(tool.execute(wrapped),'skill receipt');assert.equal(tool.isConcurrencySafe(wrapped),false);
    assert.equal(tool.output.render(wrapped,'skill receipt')[0].text,'skill receipt');assert.deepEqual(tool.parameters.required,[]);
    assert.deepEqual(tool.parameters.properties.skillTask.properties.allowedTools.items.enum,['read','glob','grep',...(['fixer','designer'].includes(roleId)?['bash','write','edit']:[])]);
    for (const extra of [{description:'x'}, {prompt:'run unrestricted'}, {model:'m'}, {cwd:'/tmp'}, {relayTask:{}}])
      assert.throws(()=>tool.execute({...wrapped,...extra}),/only skillTask/);
    if (roleId==='fixer') {assert.ok(tool.parameters.properties.relayTask);assert.equal(tool.execute({relayTask:{}}),'relay receipt');}
    else {assert.equal(tool.parameters.properties.relayTask,undefined);assert.throws(()=>tool.execute({relayTask:{}}),/not supported/);}
  }
  for (const roleId of ['observer','councillor-alpha','council']) {
    const tool=withRoleTasks(stock,roleId,handlers);assert.equal(tool.parameters,stock.parameters);assert.throws(()=>tool.execute({skillTask:task}),/not supported/);
  }
});

test('fully padded stock and relay arguments select exactly their intended mode',()=>{
  const skillTask={skill:'',goal:'',acceptance:'',allowedTools:[]};
  const stock={parameters:{type:'object',required:['prompt','description'],properties:{prompt:{},description:{},name:{},cwd:{}}},
    output:{schema:{type:'object'},render:(_args,v)=>v},execute:args=>args};
  const handlers={skillTask:()=>assert.fail('unexpected skill'),relayTask:args=>args};
  const ordinary={prompt:'inspect fixture',description:'inspect',name:'test',cwd:'/fixture'};
  const designer=withRoleTasks(stock,'designer',handlers);
  assert.throws(()=>designer.execute({prompt:'',description:'',skillTask}),/Empty skillTask/);
  assert.deepEqual(designer.execute({...ordinary,skillTask}),ordinary);
  assert.deepEqual(designer.output.render({...ordinary,skillTask},ordinary),ordinary);
  const relay={action:'exec',command:'fixture-status',machine:'fixture',purpose:'inspect fixture',timeoutMs:30000};
  const args={prompt:'',description:'',cwd:'',name:'',relayTask:{...relay,local:'',remote:''},skillTask};
  const fixer=withRoleTasks(stock,'fixer',handlers);
  assert.deepEqual(fixer.execute(args),relay);
  for(const extra of [{prompt:'another instruction'},{cwd:'/elsewhere'},{model:''},{timeoutMs:30000},{skillTask:{...skillTask,goal:'real goal'}}])
    assert.throws(()=>fixer.execute({...args,...extra}));
});

test('expired or fabricated skill labels cannot resume as ordinary role children',async()=>{
  for(const roleId of ['fixer','skill-executor']) {
    const agent={id:'x',session:{id:'x',header:{origin:'subagent',parentSession:'p'},ownEvents:()=>[{type:'subagent/descriptor',data:{label:roleId+' · slim-task:x'}}]}};
    await assert.rejects(composeChild(agent,{},()=>agent),/No matching live skill task/);
  }
});
