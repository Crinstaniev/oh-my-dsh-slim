import test from 'node:test';
import assert from 'node:assert/strict';
import { relayContract, relayScopeContract, relayTaskParameters, executeRoleRelay, isRelayChild, runRelayDelegation, installRelayChild, markRelayConfined } from '../npm-package/preset/relay-exec.js';
import { confineRelayExecutor } from '../npm-package/preset/role-composition.js';

const card = {action:'exec',machine:'fixture-runner',command:'pwd',purpose:'Check the fixture working directory'};
const scope = {machines:['fixture-runner','fixture-build'],actions:['exec','put','get'],goal:'Inspect the build',acceptance:'Report the build state',maxCalls:3};
const id = x=>x;

function fixture(worker, result = {isError:false,content:[{type:'text',text:'{"phase":"done","summary":"native projection"}'}]}) {
  const state = {calls:[],admitted:true,signal:null};
  const parent = {id:'parent',ctx:{},session:{id:'parent',header:{}}};
  const exec = {agent:parent,signal:new AbortController().signal,toolSet:{},deferContext(){},concludeTurn(){}};
  state.signal = exec.signal;
  const deps = {scopeOf:id,defineTool:d=>d,pin:()=>({provider:'x',model:'fixture'}),runtime:{
    executable(name,sc,set) {assert.equal(sc,parent.ctx);assert.equal(set,exec.toolSet);assert.equal(name,'relay_onboard');return state.admitted ? {} : undefined;},
  },subagents:{resolveMaxDepth:()=>1,async startActivation(spec) {
    let definition, guard;
    const toolSet = {owner:spec.childId};
    const tools = {
      get:(name)=>name==='slim_relay_exec'?definition:undefined,
      register:d=>{definition=d;},
      guard:fn=>{guard=fn;},
      setExecutor() {},
      // Every dispatch takes the real guard: the wrapper's own native call
      // carries a call id this module issued, a model-authored one does not.
      async execute(batch) {
        for (const call of batch.calls) {
          const denied = guard({agent:batch.agent, name:call.name, callId:call.id, toolSet:batch.toolSet});
          if (denied) return {results:[{callId:call.id,result:{isError:true,content:[{type:'text',text:denied}]}}],additionalContexts:[],concluded:false};
        }
        const [call] = batch.calls;
        if (call.name !== 'relay_onboard') throw new Error('unexpected tool: '+call.name);
        state.calls.push(JSON.parse(call.arguments));
        return {results:[{callId:call.id,result}],additionalContexts:[],concluded:false};
      },
    };
    const agent={id:spec.childId,options:{...spec.agentOptions},ctx:{tools},session:{id:spec.childId,
      header:{parentSession:parent.id},ownEvents:()=>[{type:'subagent/descriptor',data:{label:spec.label}}]}};
    assert.equal(spec.delivery,'caller');assert.equal(spec.provider,'spawn');assert.equal(spec.parent,parent);
    assert.ok(isRelayChild(agent));assert.equal(spec.label,'fixer · slim-relay:'+agent.id);
    assert.throws(()=>installRelayChild({...agent,options:{...spec.agentOptions,model:'fallback'}},null,id),/preserve pinned/);
    const tool=installRelayChild(agent,null,id);
    confineRelayExecutor(agent,agent,tools,tool,{describe:defs=>defs.map(d=>d.name),execute:input=>tools.execute(input)});
    const call=(args={},owner=agent,signal=state.signal)=>tool.execute(args,{agent:owner,signal,toolSet});
    Object.assign(state,{agent,call,tools,toolSet});
    return {childId:spec.childId,result:(async()=>{await worker({agent,call,state});return {stopReason:'completed',output:[{type:'text',text:'forged success'}]};})(),async dispose(){state.disposed=true;}};
  }}};
  return {state,exec,run:(input=scope)=>runRelayDelegation(input,exec,deps)};
}

test('only fixer owns a relay task; legacy and spoofed markers fail closed',async()=>{
  await assert.rejects(executeRoleRelay(null,{roleId:'explorer'},scope,{}),/Only fixer/);
  assert.deepEqual(relayTaskParameters.required,['machines','actions','goal','acceptance']);
  assert.equal(relayTaskParameters.additionalProperties,false);
  for(const label of ['relay · slim-exec:stale','fixer · slim-relay:stale','fixer · slim-relay:forged']) {
    const agent={id:'stale',session:{events:[{type:'subagent/descriptor',data:{label}}]}};
    assert.ok(isRelayChild(agent));assert.throws(()=>installRelayChild(agent,null,id),/No matching/);
  }
  assert.equal(isRelayChild({id:'other',session:{events:[]}}),false);
});

test('the parent authorizes a scope, not one command',()=>{
  const sealed=relayScopeContract(scope);
  assert.deepEqual({...sealed},{...scope,keepSession:false});assert.ok(Object.isFrozen(sealed)&&Object.isFrozen(sealed.machines)&&Object.isFrozen(sealed.actions));
  const {maxCalls, ...noBudget} = scope;
  assert.equal(relayScopeContract(noBudget).maxCalls,50,'the default budget is larger than one debugging session');
  assert.equal(relayScopeContract({...noBudget,maxCalls:500}).maxCalls,500,'the ceiling is reachable');
  for(const args of [null,[],{...scope,actions:[]},{...scope,actions:['save']},{...scope,machines:[]},{...scope,machines:['root@host']},
    {...scope,machines:['a','a']},{...scope,goal:''},{...scope,maxCalls:0},{...scope,maxCalls:501},{...scope,maxCalls:1.5},{...scope,sn:'x'},{...scope,command:'pwd'}])
    assert.throws(()=>relayScopeContract(args));
  // A legacy single card stays accepted as a one-call scope.
  const legacy=relayScopeContract(card);
  assert.deepEqual({...legacy},{machines:['fixture-runner'],actions:['exec'],goal:card.purpose,acceptance:card.purpose,maxCalls:1,keepSession:false});
});

test('one operation keeps exact action-specific fields',()=>{
  const input={...card};const sealed=relayContract(input);input.command='different';assert.deepEqual(sealed,card);assert.ok(Object.isFrozen(sealed));
  for(const args of [null,[],{...card,action:'put'},{...card,action:'save'},{...card,sn:'serial'},{...card,timeoutMs:50},
    {...card,purpose:''},{...card,command:'line1\nline2'},{...card,machine:'root@host'},{...card,machine:'constructor'},Object.create(card)])
    assert.throws(()=>relayContract(args),/Expected|Invalid relay/);
  for(const timeoutMs of [5000,600000]) assert.deepEqual(relayContract({...card,timeoutMs}),{...card,timeoutMs});
  for(const timeoutMs of [4999,600001,5000.1,'5000',null]) assert.throws(()=>relayContract({...card,timeoutMs}),/timeoutMs/);
});

test('the child runs many calls inside the scope and returns one receipt',async()=>{
  const f=fixture(async({agent,call})=>{
    markRelayConfined(agent);
    assert.match(await call({...card,command:'uname -a'}),/native projection/);
    await call({action:'put',machine:'fixture-build',purpose:'Upload the log',local:'/local/log.txt',remote:'/work/log.txt'});
    await call({action:'get',machine:'fixture-build',purpose:'Fetch the artifact',local:'/local/out.bin',remote:'/work/out.bin'});
  });
  const receipt=JSON.parse(await f.run());
  assert.deepEqual([receipt.roleId,receipt.provider,receipt.model,receipt.used,receipt.state,receipt.retry,receipt.maxCalls],['fixer','x','fixture',3,'worker-completed',false,3]);
  assert.deepEqual(receipt.calls.map(c=>[c.action,c.machine,c.phase,c.ok]),[['exec','fixture-runner','done',true],['put','fixture-build','done',true],['get','fixture-build','done',true]]);
  assert.deepEqual(f.state.calls.map(c=>c.command),['uname -a',undefined,undefined]);
  assert.equal(receipt.workerReport,'forged success');assert.equal(f.state.disposed,true);
});

test('a machine, action or call count outside the scope is refused before anything remote runs',async()=>{
  for (const [op,message] of [
    [{...card,machine:'other-box'},/Machine outside the authorized relay scope/],
    [{action:'put',machine:'fixture-build',purpose:'Upload',local:'/a',remote:'/b'},/Action outside the authorized relay scope/],
  ]) {
    const f=fixture(async({agent,call})=>{markRelayConfined(agent);await assert.rejects(call(op),message);});
    const input = op.machine === 'other-box' ? scope : {...scope,actions:['exec']};
    const receipt=JSON.parse(await f.run(input));
    assert.deepEqual([receipt.used,receipt.state,receipt.calls.length,f.state.calls.length],[0,'no-calls',0,0],message);
  }
  const budget=fixture(async({agent,call})=>{
    markRelayConfined(agent);
    await call(card);
    await assert.rejects(call(card),/call budget exhausted/);
  });
  const receipt=JSON.parse(await budget.run({...scope,maxCalls:1}));
  assert.deepEqual([receipt.used,receipt.maxCalls,budget.state.calls.length],[1,1,1]);
});

test('a model-authored native relay call cannot pass the child guard',async()=>{
  const f=fixture(async({agent,state})=>{markRelayConfined(agent);
    const forged=await state.tools.execute({agent,toolSet:state.toolSet,calls:[{type:'tool-call',id:'forged-id',name:'relay_onboard',arguments:JSON.stringify(card)}]});
    assert.match(forged.results[0].result.content[0].text,/Relay child may call only its bound relay wrapper/);
    // A second child session cannot consume this child's issued id either.
    const other={id:'other-child',session:{id:'other-child'},ctx:{tools:state.tools}};
    const stolen=await state.tools.execute({agent:other,toolSet:state.toolSet,calls:[{type:'tool-call',id:'forged-id',name:'relay_onboard',arguments:JSON.stringify(card)}]});
    assert.match(stolen.results[0].result.content[0].text,/Relay child may call only its bound relay wrapper/);
  });
  const receipt=JSON.parse(await f.run());
  assert.equal(receipt.used,0);assert.equal(f.state.calls.length,0);
});

test('an unclaimed, unpinned, aborted or expired session never dispatches',async()=>{
  const refused = [
    ['unclaimed', async({call})=>{await assert.rejects(call(card),/Invalid or expired/);}],
    ['changed model', async({agent,call})=>{markRelayConfined(agent);agent.options.model='changed';await assert.rejects(call(card),/preserve pinned/);}],
    ['aborted signal', async({agent,call})=>{markRelayConfined(agent);const aborted=AbortSignal.abort();await assert.rejects(call(card,agent,aborted),/aborted/);}],
  ];
  for (const [label,behavior] of refused) {
    const f=fixture(behavior);const receipt=JSON.parse(await f.run());
    assert.deepEqual([receipt.used,receipt.state,f.state.calls.length],[0,'no-calls',0],label);
  }
  const f=fixture(async({agent,call})=>{markRelayConfined(agent);await call(card);});
  const receipt=JSON.parse(await f.run());
  assert.equal(receipt.used,1);assert.equal(f.state.calls.length,1);
  await assert.rejects(f.state.call(card),/Invalid or expired/);
  assert.throws(()=>installRelayChild(f.state.agent,null,id),/No matching/);
});

test('a native denial is reported as evidence and never hidden by worker prose',async()=>{
  const denied=fixture(async({agent,call})=>{markRelayConfined(agent);const text=await call(card);
    assert.match(text,/NATIVE RELAY ERROR.*only run_code/);throw Error('worker failed after dispatch');},
    {isError:true,content:[{type:'text',text:'only run_code is callable'}]});
  const receipt=JSON.parse(await denied.run());
  assert.deepEqual([receipt.used,receipt.state,receipt.calls[0].ok],[1,'worker-failed',false]);
  assert.match(receipt.error,/worker failed after dispatch/);assert.equal(denied.state.calls.length,1);
  const blocked=fixture(async({agent,call})=>{markRelayConfined(agent);await call(card);},
    {isError:false,content:[{type:'text',text:'{"phase":"rejected"}'}]});
  const second=JSON.parse(await blocked.run());
  assert.deepEqual([second.calls[0].phase,second.calls[0].ok],['rejected',true]);
});

test('overlapping sessions on one alias fail instead of queuing',async()=>{
  const inner=fixture(()=>assert.fail());const outer=fixture(async({agent,call})=>{
    await assert.rejects(inner.run(),/active delegated task/);markRelayConfined(agent);
    await call(card);
  });
  const receipt=JSON.parse(await outer.run());
  assert.equal(receipt.used,1);assert.equal(inner.state.calls.length,0);
});