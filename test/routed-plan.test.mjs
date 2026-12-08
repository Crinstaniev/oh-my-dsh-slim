import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply, authorizedModels, runActivation, compactHandoff } from '../npm-package/preset/routed-plan.js';
import { reserveBinding, routedBinding, routedFilter, boundRequest } from '../npm-package/preset/routed-binding.js';

const route={provider:'p',model:'small',tier:'Economy'}, big={...route,model:'large',tier:'Frontier'};
const routing={enabled:true,mode:'Economy',profiles:{quick:route,deep:big},categories:{work:{Economy:'quick',Balanced:'quick',Frontier:'deep'}},roles:Object.fromEntries(['fixer','explorer','oracle'].map(r=>[r,{allowedCategories:['work'],defaultCategory:'work'}]))};
function fixture(t,{executable=true,depth=1,verdict='PASS'}={}) {
  const dir=mkdtempSync(join(tmpdir(),'slim-test-')), path=join(dir,'cfg.json');
  writeFileSync(path,JSON.stringify({routing}));const prev=process.env.OH_MY_DSH_SLIM_CONFIG;process.env.OH_MY_DSH_SLIM_CONFIG=path;
  t.after(()=>{if(prev===undefined)delete process.env.OH_MY_DSH_SLIM_CONFIG;else process.env.OH_MY_DSH_SLIM_CONFIG=prev;rmSync(dir,{recursive:true});});
  const events=[{type:'subagent/model-selection-policy',data:{allowedModels:[route,big]}}];
  const session={id:'root',header:{},ownEvents:()=>events};const parent={id:'root',ctx:{},session};
  const signal=new AbortController().signal, toolSet={}, seen=[];let tool,when,disposed=0;
  const llm={resolveModelInfo:async(p,m)=>({id:m}),resolveCallConfig:async()=>({})};
  const ctx={effect:fn=>fn(),loader:{config:{baseUrl:'file:///fixture/'},internal:{import:async name=>({
    defineTool:x=>x,scopeOf:a=>a,parentAgentOptionsForDelegation:()=>route,
    appendPluginRecord:(s,type,data)=>events.push({type,data,ignorable:true})})}},
    systemPrompt:{section(){}},tools:{register:(def,opts)=>{tool=def;when=opts.when;},executable:(name,scope,set)=>{assert.equal(set,toolSet);return executable;}},
    get:n=>n==='llm'?llm:undefined,subagents:{resolveMaxDepth:()=>depth,async startActivation(spec){
      assert.equal(spec.delivery,'caller'); assert.equal(spec.maxDepth,1);assert.equal(spec.parent,parent);seen.push(spec);
      const child={id:spec.childId,session:{header:{parentSession:'root'},ownEvents:()=>[{type:'subagent/descriptor',data:{label:spec.label}}]}};
      const b=routedBinding(child);b.composed=true;b.session=child.session;
      assert.equal(boundRequest(b,spec.agentOptions).model,spec.agentOptions.model);
      return {childId:spec.childId,dispose:async()=>{disposed++;},result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:b.role==='oracle'?verdict:'done'}]})};
    }}};
  return {ctx,parent,seen,events,signal,toolSet,run:async(tasks,more={})=>JSON.parse(await tool.execute({tasks,...more},{agent:parent,signal,toolSet})),get tool(){return tool},get disposed(){return disposed},get when(){return when}};
}
const task={id:'edit',goal:'Change alpha',writeScope:['alpha'],role:'fixer',risk:'high',acceptance:'alpha matches'};
test('high-risk worker and independent reviewer use exact Frontier route and caller delivery',async t=>{
  const f=fixture(t);await apply(f.ctx);const report=await f.run([task]);assert.equal(report.tasks[0].verified,true);assert.equal(f.disposed,2);
  assert.deepEqual(f.seen.map(s=>s.agentOptions.model),['large','large']);assert.notEqual(report.tasks[0].childSessionId,report.tasks[0].verifierSessionId);
  const child={session:{header:{origin:'subagent'}}};assert.equal(f.when({agent:child}),false);
  await assert.rejects(f.tool.execute({tasks:[task]},{agent:child,signal:f.signal}),/root session/);
});
for (const [name,opts,reason] of [['excluded role',{executable:false},/Role unavailable/],['depth disabled',{depth:0},/depth/]])test(name+' cannot start children',async t=>{
  const f=fixture(t,opts);await apply(f.ctx);const report=await f.run([task]);assert.match(report.tasks[0].reason,reason);assert.equal(f.seen.length,0);
});
test('retry requires independently confirmed capability failure and reserves Frontier for second attempt',async t=>{
  const f=fixture(t,{verdict:'FAIL_CAPABILITY: contradiction in file A'});await apply(f.ctx);
  const report=await f.run([{...task,role:'explorer',risk:'low',writeScope:[],validation:'Check independent evidence'}],{retryCapability:true});
  assert.deepEqual(f.seen.map(s=>s.agentOptions.model),['small','small','large','large']);assert.equal(report.tasks[0].status,'failed');assert.equal(report.tasks[0].attempts,2);
});
test('one active plan per calling agent, released after settlement',async t=>{
  const f=fixture(t);await apply(f.ctx);
  const first=f.run([task]);await assert.rejects(f.run([task]),/already running/);await first;
  assert.equal((await f.run([task])).tasks[0].status,'completed');
});
test('forged routed label cannot restore authority, and binding strips inherited options',()=>{
  const h=reserveBinding('id','parent','explorer',route,false);const child={id:'id',session:{header:{parentSession:'parent'},ownEvents:()=>[{type:'subagent/descriptor',data:{label:h.label}}]}};
  const b=routedBinding(child);assert.throws(()=>boundRequest(b,route),/permissions/);b.composed=true;assert.throws(()=>boundRequest(b,big),/mismatch/);
  assert.deepEqual(boundRequest(b,{provider:'p',model:'small',reasoningEffort:'huge',maxTokens:100}),{provider:'p',model:'small'});
  assert.deepEqual(routedFilter(b,{deny:['grep']}),{allow:['read','glob']});h.release();assert.throws(()=>routedBinding(child),/no matching live/);
});
test('abort after publication awaits exact activation disposal',async()=>{
  let ready,finish;const started=new Promise(r=>ready=r), result=new Promise(r=>finish=r);const ac=new AbortController();let disposed=0;
  const running=runActivation({resolveMaxDepth:()=>3,async startActivation(){ready();return {childId:'child',result,async dispose(){disposed++;finish({stopReason:'cancelled'});}};}},{signal:ac.signal,childId:'child'});
  await started;ac.abort();await assert.rejects(running,/abort/i);assert.equal(disposed,1);
});
test('catalog only probes allowed pairs, absent policy limits to parent route',async()=>{
  const asked=[];const a=await authorizedModels({session:{ownEvents:()=>[]}},routing,{resolveModelInfo:async(p,m)=>{asked.push(m);return{id:m}}},()=>big,new AbortController().signal);
  assert.deepEqual(asked,['large']);assert.equal(a[0].model,'large');assert.match(compactHandoff('x'.repeat(5000),'child'),/full child result: child/);
});
