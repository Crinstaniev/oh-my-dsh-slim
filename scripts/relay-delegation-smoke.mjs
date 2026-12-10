// Real runtime and isolated, synthetic adapters. Never connect to a remote machine.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function runRelaySmoke(ctx,registry,scopeOf,LlmAdapter) {
  const parentRoute={provider:'smoke-local',model:'Gemini 4 Neon'}, worker={provider:'smoke-local',model:'DeepSeek-V4.1-Flash'};
  const steps=new Map(), toolsByChild=[], received=[], gates=[];
  // A kept session stops one operation short in its first turn and spends that
  // operation on the parent's follow-up; followUp marks that later turn.
  let keptSession=false, followUp=false;
  // One child, three remote operations decided by the child itself.
  const plan=[
    {action:'exec',machine:'fixture',command:'fixture-status',purpose:'Read synthetic status'},
    {action:'put',machine:'fixture',local:'/local/fixture.txt',remote:'/remote/fixture.txt',purpose:'Upload the fixture'},
    {action:'get',machine:'fixture',local:'/local/out.txt',remote:'/remote/out.txt',purpose:'Fetch the fixture'},
    {action:'exec',machine:'fixture',command:'fixture-final',purpose:'Confirm the follow-up turn'},
  ];
  class Worker extends LlmAdapter {
    async listModels(){return [parentRoute,worker].map(({provider,model:id})=>({provider,id,name:id}));}
    async *stream({sessionId, model, tools}) {
      assert.equal(model,worker.model); toolsByChild.push(tools.map(t=>t.name));
      const n=steps.get(sessionId) ?? 0; steps.set(sessionId,n+1);
      const limit = keptSession && !followUp ? plan.length - 1 : plan.length;
      if (n < limit) {
        const id=randomUUID(), name='slim_relay_exec';
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:JSON.stringify(plan[n])};
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:JSON.stringify(plan[n])}};
        yield {type:'finish',reason:{kind:'tool-calls'}};
      } else {
        const text='WORKER_TEXT_IS_NOT_A_RECEIPT'; yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'}};
      }
    }
  }
  let handle,toolSet, deny=false;
  const dispose=[ctx.get('llm').registerAdapter([worker.provider],new Worker()),ctx.get('tools').register({name:'relay_onboard',description:'Local fixture, no networking',parameters:Object.fromEntries(['action','machine','command','purpose','local','remote','timeoutMs'].map(k=>[k,k==='timeoutMs'?{type:'number'}:{type:'string'}])),output:{schema:{type:'object',properties:{phase:{type:'string'},summary:{type:'string'}}},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},async execute(args,exec){received.push({owner:exec.agent.id,args});return {phase:args.action==='get'?'blocked':'done',summary:'NATIVE_TEST_RECEIPT'};}}),ctx.on('tools/pre-execute',(exec,next)=>{if(exec.name==='relay_onboard'){gates.push(exec.agent.id);if(deny)return {kind:'deny',reason:'MOCK_GATE_DENY'};}return next();})];
  try {
    handle=await ctx.get('agents').create({sessionId:'offline-relay-parent',agentOptions:parentRoute,meta:{cwd:process.cwd(),agentPreset:'oh-my-dsh-slim'},setup:async a=>{await registry.mount(a,'oh-my-dsh-slim');}});
    const agent=handle.agent,tools=agent.ctx.get('tools'),signal=AbortSignal.timeout(25000);
    agent.session.append('subagent/model-selection-policy',{allowedModels:[worker]});
    toolSet=await tools.resolve({agent,signal,modelSelection:parentRoute});
    const scope={machines:['fixture'],actions:['exec','put','get'],goal:'Run the synthetic fixture',acceptance:'All three operations settled',maxCalls:3};
    const invoke=async card=> (await tools.execute({calls:[{type:'tool-call',id:randomUUID(),name:'subagent_fixer',arguments:JSON.stringify(card)}],agent,toolSet,signal})).results[0].result;
    const receiptOf=async card=>JSON.parse(JSON.parse(JSON.stringify(await invoke(card))).content[0].text);
    const first=await receiptOf({relayTask:scope});
    assert.deepEqual([first.roleId,first.model,first.used,first.maxCalls,first.state,first.retry],['fixer',worker.model,3,3,'worker-completed',false],JSON.stringify(first.error));
    assert.deepEqual(received.map(r=>r.args),plan.slice(0,3),'the first turn runs the first three operations');
    assert.ok(received.every(r=>r.owner!==agent.id),'the child runs its own native relay calls, not the parent step');
    assert.equal(new Set(received.map(r=>r.owner)).size,1,'one child session owns every call');
    assert.ok(toolsByChild.every(v=>v.includes('slim_relay_exec')),'the child sees its own relay wrapper');
    // A denied native gate is evidence for the child, never a silent success.
    deny=true;
    const denied=await receiptOf({relayTask:{...scope,maxCalls:1}});
    assert.deepEqual([denied.used,denied.calls.length,denied.calls[0].ok,denied.state],[1,1,false,'worker-completed']);
    assert.equal(gates.length,4);assert.notEqual(gates[3],agent.id);assert.equal(received.length,3);
    deny=false;
    // A machine outside the scope never reaches the native tool.
    const before=received.length;
    const outside=await receiptOf({relayTask:{...scope,machines:['other-box'],maxCalls:1}});
    assert.equal(outside.used,0);assert.equal(received.length,before);
    // A kept session spends its whole budget in the first turn, so the parent has
    // to raise it before a follow-up can run.
    steps.clear(); keptSession=true;
    const kept=await receiptOf({relayTask:{...scope,maxCalls:3,keepSession:true}});
    assert.deepEqual([kept.keepSession,kept.disposed,kept.used,kept.remaining],[true,false,3,0]);
    const spent=await receiptOf({relayStatus:{childId:kept.childId}});
    assert.deepEqual([spent.machines,spent.actions,spent.maxCalls,spent.used,spent.remaining,spent.exhausted],[['fixture'],['exec','put','get'],3,3,0,true]);
    // An exhausted session cannot be resumed; the receipt says to extend it.
    const refusal=await invoke({relayResume:{childId:kept.childId,goal:'Run the last step',acceptance:'All settled'}});
    assert.match(JSON.stringify(refusal),/budget exhausted.*relayExtend/);
    assert.equal(received.length,6,'an exhausted session dispatches nothing');
    const raised=await receiptOf({relayExtend:{childId:kept.childId,maxCalls:4}});
    assert.deepEqual([raised.maxCalls,raised.used,raised.remaining,raised.extensions],[4,3,1,1]);
    // Now the follow-up runs that one extra operation in the same session.
    const beforeResume=received.length;
    followUp=true;
    // The restored child resumes its own step counter from the turn it left.
    steps.set(kept.childId, plan.length - 1);
    const resumed=await receiptOf({relayResume:{childId:kept.childId,goal:'Run the last step',acceptance:'All settled'}});
    assert.deepEqual([resumed.childId,resumed.sent],[kept.childId,1]);
    assert.equal(received.length,beforeResume+1,'the follow-up ran one more native call');
    assert.deepEqual(received.at(-1).args,{action:'exec',machine:'fixture',command:'fixture-final',purpose:'Confirm the follow-up turn'});
    const afterResume=await receiptOf({relayStatus:{childId:kept.childId}});
    assert.deepEqual([afterResume.used,afterResume.remaining,afterResume.exhausted],[4,0,true]);
    const revoked=await receiptOf({relayRevoke:{childId:kept.childId}});
    assert.deepEqual([revoked.revoked,revoked.used],[true,4]);
    console.log('ISOLATED_RELAY_PASS: one pinned Fixer child ran three scoped exec/put/get calls in its own session; an exhausted kept session refused a resume, was extended by the parent, then ran its follow-up turn; native gate denial and out-of-scope machine preserved; no network');
  } finally {toolSet?.dispose();await handle?.dispose();for(const fn of dispose.reverse())fn();}
}