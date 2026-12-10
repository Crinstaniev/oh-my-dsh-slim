import test from 'node:test';
import assert from 'node:assert/strict';
import { relayScopeContract, runRelayDelegation, installRelayChild, markRelayConfined, isRelayChild, resumeRelaySession, revokeRelaySession, extendRelaySession, relaySessionState, RELAY_CALL_CAP } from '../npm-package/preset/relay-exec.js';
import { confineRelayExecutor } from '../npm-package/preset/role-composition.js';

const scope = {machines:['fixture-runner'],actions:['exec','put','get'],goal:'Inspect the build',acceptance:'Report the state',maxCalls:3};
const id = x=>x;

function fixture() {
  const state = {calls:[],signal:null,sent:[],disposed:0};
  const parent = {id:'parent',ctx:{},session:{id:'parent',header:{}}};
  const exec = {agent:parent,signal:new AbortController().signal,toolSet:{},deferContext(){},concludeTurn(){}};
  state.signal = exec.signal;
  const deps = {scopeOf:id,defineTool:d=>d,pin:()=>({provider:'x',model:'fixture'}),runtime:{
    executable(name,sc,set) {assert.equal(name,'relay_onboard');return {};},
  },subagents:{resolveMaxDepth:()=>1,
    async startActivation(spec) {
      state.prompt = (spec.prompt ?? []).map(b => b.text ?? '').join('\n');
      let definition, guard;
      const toolSet = {owner:spec.childId};
      const tools = {
        get:(name)=>name==='slim_relay_exec'?definition:undefined,
        register:d=>{definition=d;}, guard:fn=>{guard=fn;}, setExecutor() {},
        async execute(batch) {
          for (const call of batch.calls) {
            const denied = guard({agent:batch.agent,name:call.name,callId:call.id,toolSet:batch.toolSet});
            if (denied) return {results:[{callId:call.id,result:{isError:true,content:[{type:'text',text:denied}]}}],additionalContexts:[],concluded:false};
          }
          state.calls.push(JSON.parse(batch.calls[0].arguments));
          return {results:[{callId:batch.calls[0].id,result:{isError:false,content:[{type:'text',text:'{"phase":"done"}'}]}}],additionalContexts:[],concluded:false};
        },
      };
      const agent={id:spec.childId,options:{...spec.agentOptions},ctx:{tools},session:{id:spec.childId,
        header:{parentSession:parent.id},ownEvents:()=>[{type:'subagent/descriptor',data:{label:spec.label}}]}};
      const tool=installRelayChild(agent,null,id);
      confineRelayExecutor(agent,agent,tools,tool,{describe:defs=>defs.map(d=>d.name),execute:input=>tools.execute(input)});
      const call=(args={},owner=agent,signal=state.signal)=>tool.execute(args,{agent:owner,signal,toolSet});
      agent.whenIdle=async()=>{};
      Object.assign(state,{agent,call,tools,toolSet,label:spec.label});
      return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'forged success'}]}),async dispose(){state.disposed++;}};
    },
    agents:{get:(id)=>id===state.agent?.id?state.agent:undefined},
    async sendMessage(sender,targetId,content,options) {
      assert.equal(sender.id,'parent'); state.sent.push({targetId,text:content.map(b=>b.text).join('\n')}); return 'message-'+state.sent.length;
    },
  }};
  return {state,exec,deps,run:(input=scope)=>runRelayDelegation(input,exec,deps)};
}

test('a continuable session keeps its scope across turns and reports what it may still do',async()=>{
  const f=fixture();
  const first=JSON.parse(await f.run({...scope,keepSession:true}));
  assert.equal(first.keepSession,true);
  assert.equal(first.childId,f.state.agent.id);
  assert.equal(first.disposed,false,'the child session must survive the first turn');
  assert.deepEqual([first.used,first.maxCalls,first.remaining],[0,3,3]);
  assert.ok(isRelayChild(f.state.agent),'a resumed child is still recognized by its label');
  const view=relaySessionState(f.state.agent.id);
  assert.deepEqual([view.machines,view.actions,view.maxCalls,view.used,view.remaining],[['fixture-runner'],['exec','put','get'],3,0,3]);
  assert.equal(f.state.disposed,0);
});

test('a resumed turn may use the scope but never widens it or the total budget',async()=>{
  const f=fixture();
  const first=JSON.parse(await f.run({...scope,keepSession:true}));
  markRelayConfined(f.state.agent);
  assert.match(await f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'}),/done/);
  const resumed=JSON.parse(await resumeRelaySession(f.state.agent.id,{goal:'Continue',acceptance:'Report'},f.exec,f.deps));
  assert.deepEqual([resumed.childId,resumed.used,resumed.maxCalls,resumed.remaining],[first.childId,1,3,2]);
  assert.equal(resumed.sent,1);
  await assert.rejects(f.state.call({action:'exec',machine:'other-box',purpose:'p',command:'pwd'}),/Machine outside the authorized relay scope/);
  await assert.rejects(f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd',timeoutMs:50}),/timeoutMs/);
  assert.equal(f.state.calls.length,1);
});

test('the total budget spans every turn and stops the session',async()=>{
  const f=fixture();
  await f.run({...scope,keepSession:true,maxCalls:1});
  markRelayConfined(f.state.agent);
  await f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'});
  await assert.rejects(f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'}),/call budget exhausted/);
  const view=relaySessionState(f.state.agent.id);
  assert.deepEqual([view.used,view.remaining,view.exhausted],[1,0,true]);
  assert.equal(f.state.calls.length,1);
});

test('revoking ends the session immediately and is irreversible',async()=>{
  const f=fixture();
  const first=JSON.parse(await f.run({...scope,keepSession:true}));
  markRelayConfined(f.state.agent);
  const revoked=revokeRelaySession(first.childId,'parent');
  assert.deepEqual([revoked.revoked,revoked.used],[true,0]);
  assert.equal(relaySessionState(first.childId),undefined);
  await assert.rejects(f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'}),/Invalid or expired/);
  assert.equal(revokeRelaySession(first.childId,'parent').revoked,false);
  await assert.rejects(resumeRelaySession(first.childId,{goal:'g',acceptance:'a'},f.exec,f.deps),/No live relay session/);
  assert.equal(f.state.calls.length,0);
});

test('a follow-up the host cannot resume fails loudly instead of reporting success',async()=>{
  const f=fixture();
  const first=JSON.parse(await f.run({...scope,keepSession:true}));
  // A host whose registry never exposes the restored child: the message lands in
  // an inbox nobody reads, so nothing ran and the receipt must not claim it did.
  f.deps.subagents.agents={get:()=>undefined};
  await assert.rejects(resumeRelaySession(first.childId,{goal:'Continue',acceptance:'Report'},f.exec,f.deps),/did not resume the kept session/);
  assert.equal(f.state.sent.length,1,'the host accepted the message before the check');
  assert.equal(relaySessionState(first.childId).used,0);
});

test('the child prompt states the remote session rules the plugin enforces', async () => {
  const f = fixture();
  await f.run({ ...scope, keepSession: true });
  const prompt = f.state.prompt;
  for (const phrase of ['< /dev/null', 'tail -f', 'docker exec -i', 'top -b -n1', '-c or -e', '2000', 'relay-inbox']) {
    assert.ok(prompt.includes(phrase), 'prompt names ' + phrase);
  }
  assert.ok(prompt.includes('Scope:'), 'the authorized scope still travels with the rules');
  assert.ok(prompt.length < 2600, 'the prompt stays small: ' + prompt.length);
});
test('the parent may raise one kept session budget, upward only and never past the ceiling',async()=>{
  const f=fixture();
  const kept=JSON.parse(await f.run({...scope,keepSession:true}));   // budget 3
  markRelayConfined(f.state.agent);
  for (let i=0;i<3;i++) await f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'});
  await assert.rejects(f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'}),/budget exhausted \(3\)/);
  await assert.rejects(resumeRelaySession(kept.childId,{goal:'g',acceptance:'a'},f.exec,f.deps),/budget exhausted \(3\).*relayExtend/);

  const raised=JSON.parse(extendRelaySession(kept.childId,{maxCalls:5},'parent'));
  assert.deepEqual([raised.maxCalls,raised.used,raised.remaining,raised.extensions],[5,3,2,1]);
  assert.deepEqual([relaySessionState(kept.childId).maxCalls,relaySessionState(kept.childId).exhausted],[5,false]);
  // The same child may now continue: the extension applies to the live session.
  assert.match(await f.state.call({action:'exec',machine:'fixture-runner',purpose:'p',command:'pwd'}),/done/);
  assert.deepEqual([relaySessionState(kept.childId).used,relaySessionState(kept.childId).remaining],[4,1]);

  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:5},'parent'),/raise the total above 5/);
  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:2},'parent'),/raise the total above 5/);
  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:RELAY_CALL_CAP+1},'parent'),/ceiling/);
  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:6.5},'parent'),/integer/);
  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:6,extra:true},'parent'),/integer/);
  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:6},'someone-else'),/not the owning parent/);
  // Machines and actions are never widened by an extension.
  assert.deepEqual([relaySessionState(kept.childId).machines,relaySessionState(kept.childId).actions],[['fixture-runner'],['exec','put','get']]);
  assert.throws(()=>extendRelaySession('missing-child',{maxCalls:6},'parent'),/No live relay session/);
  revokeRelaySession(kept.childId,'parent');
  assert.throws(()=>extendRelaySession(kept.childId,{maxCalls:9},'parent'),/No live relay session/);
});

test('a one-shot scope cannot be extended: there is no session to raise',async()=>{
  const f=fixture();
  const once=JSON.parse(await f.run({...scope,maxCalls:1}));
  assert.throws(()=>extendRelaySession(once.childId,{maxCalls:9},'parent'),/No live relay session/);
});

test('only the owning parent may resume or revoke, and a one-shot scope stays one-shot',async()=>{
  const f=fixture();
  const kept=JSON.parse(await f.run({...scope,keepSession:true}));
  assert.throws(()=>revokeRelaySession(kept.childId,'someone-else'),/not the owning parent/);
  await assert.rejects(resumeRelaySession(kept.childId,{goal:'g',acceptance:'a'},{agent:{id:'other',session:{id:'other'}}},f.deps),/not the owning parent/);
  const g=fixture();
  const once=JSON.parse(await g.run(scope));
  assert.equal(once.keepSession,false);
  assert.equal(once.disposed,true);
  assert.equal(relaySessionState(once.childId),undefined);
});