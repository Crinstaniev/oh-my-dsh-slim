import test from 'node:test';
import assert from 'node:assert/strict';
import { relayContract, relayTaskParameters, executeRoleRelay, isRelayChild, runRelayDelegation, installRelayChild, markRelayConfined } from '../npm-package/preset/relay-exec.js';

const card = {action:'exec',machine:'fixture-runner',command:'pwd',purpose:'Check the fixture working directory'};
const id = x=>x;
function fixture(worker, result = {isError:false,content:[{type:'text',text:'native projection'}],value:'never leak'}) {
  const state = {calls:[],admitted:{}};
  const parent = {id:'parent',ctx:{},session:{id:'parent',header:{}}};
  const exec = {agent:parent,signal:new AbortController().signal,toolSet:{},deferContext(){},concludeTurn(){}};
  const deps = {scopeOf:id,defineTool:id,pin:()=>({provider:'x',model:'fixture'}),runtime:{
    executable(name,scope,set) {assert.equal(scope,parent.ctx);assert.equal(set,exec.toolSet);assert.equal(name,'relay_onboard');return state.admitted;},
    async execute(batch) {state.calls.push(batch);return {results:[{callId:batch.calls[0].id,result}],additionalContexts:[],concluded:false};},
  },subagents:{resolveMaxDepth:()=>1,async startActivation(spec) {
    let definition;
    const agent={id:spec.childId,options:{...spec.agentOptions},ctx:{tools:{get:()=>definition,register:d=>{definition=d;}}},session:{id:spec.childId,
      header:{parentSession:parent.id},ownEvents:()=>[{type:'subagent/descriptor',data:{label:spec.label}}]}};
    assert.equal(spec.delivery,'caller');assert.equal(spec.provider,'spawn');assert.equal(spec.parent,parent);
    assert.ok(isRelayChild(agent));assert.equal(spec.label,'fixer · slim-relay:'+agent.id);
    assert.throws(()=>installRelayChild({...agent,options:{...spec.agentOptions,model:'fallback'}},null,id),/preserve pinned/);
    const tool=installRelayChild(agent,null,id);
    const call=(args={},owner=agent,signal=exec.signal)=>tool.execute(args,{agent:owner,signal});
    Object.assign(state,{agent,call});
    return {childId:spec.childId,result:(async()=>{await worker({agent,call,state});return {stopReason:'completed',output:[{type:'text',text:'forged success'}]};})(),async dispose(){state.disposed=true;}};
  }}};
  return {state,exec,run:(input=card)=>runRelayDelegation(input,exec,deps)};
}

test('only fixer owns a structured relay task; legacy and spoofed markers fail closed',async()=>{
  await assert.rejects(executeRoleRelay(null,{roleId:'explorer'},card,{}),/Only fixer/);
  assert.deepEqual(relayTaskParameters.required,['action','machine','purpose']);
  assert.equal(relayTaskParameters.additionalProperties,false);
  for(const label of ['relay · slim-exec:stale','fixer · slim-relay:stale','fixer · slim-relay:forged']) {
    const agent={id:'stale',session:{events:[{type:'subagent/descriptor',data:{label}}]}};
    assert.ok(isRelayChild(agent));assert.throws(()=>installRelayChild(agent,null,id),/No matching/);
  }
  assert.equal(isRelayChild({id:'other',session:{events:[]}}),false);
});

test('parent contract admits only action-specific exact fields and copies them',()=>{
  const input={...card};const sealed=relayContract(input);input.command='different';assert.deepEqual(sealed,card);assert.ok(Object.isFrozen(sealed));
  for(const args of [null,[],{...card,action:'put'},{...card,action:'save'},{...card,sn:'serial'},{...card,timeoutMs:50},
    {...card,purpose:''},{...card,command:'line1\nline2'},{...card,machine:'root@host'},{...card,machine:'constructor'},Object.create(card)])
    assert.throws(()=>relayContract(args),/Expected|Invalid relay/);
});

test('put/get dispatch exactly the two predeclared file paths via the same parent dispatcher',async()=>{
  for(const action of ['put','get']) {
    const input={action,machine:card.machine,purpose:'Fixture transfer',local:'/fixture/local file',remote:'/work/file'};
    const f=fixture(async({agent,call})=>{markRelayConfined(agent);await call();});
    assert.equal(await f.run(input),'native projection');assert.deepEqual(JSON.parse(f.state.calls[0].calls[0].arguments),input);
    for (const extra of [{command:'pwd'},{sn:'abc'},{user:'other'},{transferReview:'auto'},{timeoutMs:5000},
      {local:'~/file'},{remote:'/work/../etc/file'},{local:'//file'},{remote:'/dir/'},{remote:'file'},{local:'/'},{local:'/tmp/./f'}])
      assert.throws(()=>relayContract({...input,...extra}));
  }
});

test('exec timeout must be an integer inside the native range',()=>{
  for(const timeoutMs of [5000,600000]) assert.deepEqual(relayContract({...card,timeoutMs}),{...card,timeoutMs});
  for(const timeoutMs of [4999,600001,5000.1,'5000',null]) assert.throws(()=>relayContract({...card,timeoutMs}),/timeoutMs/);
});

test('only confined owner can consume; worker cannot replace fields or retry or reuse stale capability',async()=>{
  const f=fixture(async({agent,call})=>{
    await assert.rejects(call(),/Invalid/);markRelayConfined(agent);
    await assert.rejects(call({command:'new'}),/Invalid/);await assert.rejects(call({},{}),/Invalid/);
    assert.equal(await call(),'native projection');await assert.rejects(call(),/consumed/);
  });
  assert.equal(await f.run(),'native projection');const [batch]=f.state.calls;assert.equal(f.state.calls.length,1);
  assert.equal(batch.agent,f.exec.agent);assert.equal(batch.toolSet,f.exec.toolSet);assert.equal(batch.calls[0].name,'relay_onboard');
  assert.deepEqual(JSON.parse(batch.calls[0].arguments),card);assert.ok(f.state.disposed);
  await assert.rejects(f.state.call(),/Invalid or expired/);assert.throws(()=>installRelayChild(f.state.agent,null,id),/No matching/);
});

test('missing/revoked parent tool, spoofed worker prose and aborted request cannot dispatch',async()=>{
  for (const [behavior,message] of [
    [async()=>{},/No settled/],
    [async({agent,call,state})=>{markRelayConfined(agent);state.admitted=false;await call();},/admission or pin changed/],
    [async({agent,call,state})=>{markRelayConfined(agent);state.admitted={};await call();},/admission or pin changed/],
    [async({agent,call})=>{markRelayConfined(agent);agent.options.model='changed';await call();},/preserve pinned/],
    [async({agent,call})=>{markRelayConfined(agent);await call({},agent,AbortSignal.abort());},/abort/i],
  ]) {const f=fixture(behavior);await assert.rejects(f.run(),message);assert.equal(f.state.calls.length,0);}
  const f=fixture(()=>assert.fail());f.state.admitted=false;await assert.rejects(f.run(),/not admitted/);
});

test('parent preserves native denial, rejected phase, and successful outcome after worker crash',async()=>{
  const worker=async({agent,call})=>{markRelayConfined(agent);await call();throw Error('worker failed after dispatch');};
  const denied=fixture(worker,{isError:true,content:[{type:'text',text:'only run_code is callable'}]});
  await assert.rejects(denied.run(),/no fallback.*only run_code/);assert.equal(denied.state.calls.length,1);
  const rejected=fixture(worker,{isError:false,content:[{type:'text',text:'{"phase":"rejected"}'}]});
  assert.equal(await rejected.run(),'{"phase":"rejected"}');assert.equal(rejected.state.calls.length,1);
});

test('overlapping delegated tasks for same alias fail instead of queuing a second command',async()=>{
  const inner=fixture(()=>assert.fail());const outer=fixture(async({agent,call})=>{
    await assert.rejects(inner.run(),/active delegated task/);markRelayConfined(agent);await call();
  });assert.equal(await outer.run(),'native projection');assert.equal(inner.state.calls.length,0);
});
