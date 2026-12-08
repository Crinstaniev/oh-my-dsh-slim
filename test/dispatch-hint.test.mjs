import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../npm-package/preset/dispatch-hint.js';
import { plugins } from '../npm-package/preset/preset.js';

function fixture(names = ['subagent_explorer']) {
  let listener;
  const sections = new Map(), scope = Symbol('parent'), toolSet = new Set(names);
  const parent = {session:{id:'P', header:{}}};
  apply({ systemPrompt:{section:s=>sections.set(s.name,s)}, tools:{get:(name, s, set)=>{
    assert.equal(s, scope); assert.equal(set, toolSet); return set.has(name) ? {} : undefined;
  }}, on:(event,fn)=>{assert.equal(event,'session/event'); listener=fn;} });
  const render = (name,agent=parent)=>sections.get(name).text({agent,scope,toolSet});
  const hint = a=>render('slim-dispatch-hint',a), policy = a=>render('slim-dispatch-policy',a);
  const event = (type,data={},time=0,session=parent.session)=>listener(session,{type,data,time});
  hint();
  return {hint,policy,event,parent,call:(name,inner=false)=>event(inner?'tool/ptc-dispatch':'tool/call',{name,callId:'c',arguments:'SECRET'})};
}

test('ordinary preset mounts advice without routed plans; no forced dispatch on simple work',()=>{
  assert.ok(plugins.some(row=>row.id==='dispatch-hint' && !row.disabled));
  const f=fixture(); assert.match(f.policy(),/Handle simple tasks directly/); assert.match(f.policy(),/Before starting remote/);
  f.call('read'); f.call('glob'); assert.equal(f.hint(),'');
  f.call('grep'); const h=f.hint(); assert.match(h,/Several tool calls/); assert.match(h,/Continue directly/);
  assert.match(h,/subagent_explorer/); assert.match(h,/do not take over/); assert.doesNotMatch(h,/SECRET|subagent_relay|subagent_fixer/);
  assert.equal(f.hint(),h); // idempotent assembly/retry within step
  f.event('step/end'); f.call('read'); assert.equal(f.hint(),'');
  f.event('turn/end'); assert.equal(f.hint(),''); f.call('read'); f.call('read'); assert.equal(f.hint(),''); f.call('read'); assert.equal(f.hint(),h);
});

test('PTC transport not double-counted; repeated relay calls suggest only admitted lanes',()=>{
  const f=fixture(['subagent_relay','relay_onboard','subagent_oracle']);
  f.call('run_code'); f.call('relay_onboard',true); f.call('run_code'); assert.equal(f.hint(),'');
  f.call('relay_onboard',true); assert.match(f.hint(),/Repeated relay calls.*subagent_relay.*Independent local work.*subagent_oracle/);
  const missingNative=fixture(['subagent_relay','subagent_fixer']);
  assert.doesNotMatch(missingNative.policy(),/subagent_relay/);
  missingNative.call('relay_onboard'); missingNative.call('relay_onboard');
  assert.match(missingNative.hint(),/report it unavailable.*subagent_fixer/);
  const empty=fixture([]); for(let i=0;i<4;i++)empty.call('read'); assert.equal(empty.hint(),'');
});

test('no nudge after native or nested delegation, including a dispatch late in the same batch',()=>{
  for (const inner of [true,false]) for(const role of ['subagent_fixer','subagent_relay','slim_run_plan']) {
    const f=fixture(); for(let i=0;i<4;i++)f.call('read'); f.call(role,inner); assert.equal(f.hint(),'');
  }
});

test('child, diagnostic and unenrolled sessions never contribute state',()=>{
  const f=fixture(), child={session:{id:'C',header:{origin:'subagent'}}};
  for(const a of [child,{session:{header:{delegationDepth:1}}},{},null]) {assert.equal(f.policy(a),''); assert.equal(f.hint(a),'');}
  const foreign={id:'other',header:{}};
  for (const s of [foreign,child.session]) for(let i=0;i<4;i++)f.event('tool/call',{name:'read'},0,s);
  assert.equal(f.hint({session:foreign}),''); assert.equal(f.hint(),'');
});

test('skill workflow policy names only a callable skill lane',()=>{
  assert.match(fixture(['skill','subagent_skill_executor']).policy(), /worker load the instructions/);
  assert.doesNotMatch(fixture(['subagent_skill_executor']).policy(), /subagent_skill_executor/);
});

test('long calls and live owned jobs trigger; settled or unrelated jobs do not',()=>{
  const f=fixture(); f.event('tool/call',{callId:'c',name:'bash'},500); f.event('tool/result',{message:{toolCallId:'c'}},30500);
  assert.match(f.hint(),/long or background job/);
  const g=fixture(); g.event('job/registered',{owner:'foreign',jobId:'X'}); assert.equal(g.hint(),'');
  g.event('job/registered',{owner:'P',jobId:'fast'}); g.event('job/settled',{jobId:'fast'}); assert.equal(g.hint(),'');
  g.event('job/registered',{owner:'P',jobId:'PRIVATE'}); assert.match(g.hint(),/long or background job/); assert.doesNotMatch(g.hint(),/PRIVATE/);
});
