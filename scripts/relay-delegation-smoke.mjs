// Real runtime and isolated, synthetic adapters. Never connect to a remote machine.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function runRelaySmoke(ctx,registry,scopeOf,LlmAdapter) {
  const parentRoute={provider:'smoke-local',model:'Gemini 4 Neon'}, worker={provider:'smoke-local',model:'DeepSeek-V4.1-Flash'};
  const seen=new Set(), toolsByChild=[], received=[], gates=[];
  class Worker extends LlmAdapter {
    async listModels(){return [parentRoute,worker].map(({provider,model:id})=>({provider,id,name:id}));}
    async *stream({sessionId, model, tools}) {
      assert.equal(model,worker.model); toolsByChild.push(tools.map(t=>t.name));
      if (!seen.has(sessionId)) {
        seen.add(sessionId); const id=randomUUID(), name='slim_relay_exec';
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:'{}'};
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:'{}'}};
        yield {type:'finish',reason:{kind:'tool-calls'}};
      } else {
        const text='WORKER_TEXT_IS_NOT_A_RECEIPT'; yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'}};
      }
    }
  }
  let handle,toolSet, deny=false;
  const dispose=[ctx.get('llm').registerAdapter([worker.provider],new Worker()),ctx.get('tools').register({name:'relay_onboard',description:'Local fixture, no networking',parameters:Object.fromEntries(['action','machine','command','purpose','local','remote'].map(k=>[k,{type:'string'}])),output:{schema:{type:'object',properties:{phase:{type:'string'},summary:{type:'string'}}},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},async execute(args,exec){received.push({owner:exec.agent.id,args});return {phase:args.action==='get'?'blocked':'done',summary:'NATIVE_TEST_RECEIPT'};}}),ctx.on('tools/pre-execute',(exec,next)=>{if(exec.name==='relay_onboard'){gates.push(exec.agent.id);if(deny)return {kind:'deny',reason:'MOCK_GATE_DENY'};}return next();})];
  try {
    handle=await ctx.get('agents').create({sessionId:'offline-relay-parent',agentOptions:parentRoute,meta:{cwd:process.cwd(),agentPreset:'oh-my-dsh-slim'},setup:async a=>{await registry.mount(a,'oh-my-dsh-slim');}});
    const agent=handle.agent,tools=agent.ctx.get('tools'),signal=AbortSignal.timeout(25000);
    agent.session.append('subagent/model-selection-policy',{allowedModels:[worker]});
    toolSet=await tools.resolve({agent,signal,modelSelection:parentRoute});
    const args={action:'exec',machine:'fixture',command:'fixture-status',purpose:'Read synthetic status'};
    const invoke=async(card=args)=> (await tools.execute({calls:[{type:'tool-call',id:randomUUID(),name:'subagent_fixer',arguments:JSON.stringify(card.action === 'exec' ? {prompt:'',description:'',name:'',cwd:'',skillTask:{skill:'',goal:'',acceptance:'',allowedTools:[]},relayTask:{...card,local:'',remote:''}} : {relayTask:card})}],agent,toolSet,signal})).results[0].result;
    const first=await invoke(); assert.match(JSON.stringify(first),/NATIVE_TEST_RECEIPT/); assert.deepEqual(received,[{owner:agent.id,args}]);
    deny=true;const second=await invoke();assert.doesNotMatch(JSON.stringify(second),/NATIVE_TEST_RECEIPT/); assert.equal(received.length,1);assert.deepEqual(gates,[agent.id,agent.id]);
    deny=false;
    for(const action of ['put','get']) {
      const card={action,machine:'fixture',local:'/local/fixture.txt',remote:'/remote/fixture.txt',purpose:'Check transfer boundaries'};
      const result=await invoke(card);
      assert.match(JSON.stringify(result),action==='get'?/blocked/:/NATIVE_TEST_RECEIPT/);assert.deepEqual(received.at(-1),{owner:agent.id,args:card});
    }
    assert.equal(received.length,3); assert.deepEqual(gates,Array(4).fill(agent.id));
    assert.equal(seen.size,4);assert.ok(toolsByChild.every(v=>v.length===1&&v[0]==='slim_relay_exec'));
    console.log('ISOLATED_RELAY_PASS: pinned Fixer relayTask workers; exact exec/put/get under parent native gate, rejection and blocked transfer preserved; no network');
  } finally {toolSet?.dispose();await handle?.dispose();for(const fn of dispose.reverse())fn();}
}
