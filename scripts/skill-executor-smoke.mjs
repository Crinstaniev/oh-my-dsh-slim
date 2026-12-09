// Offline integration fixture. Run via: node scripts/isolated-host-smoke.mjs --skill-only
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const parentTool = 'subagent_fixer';
const provider = 'smoke-local', flash = 'DeepSeek-V4.1-Flash', parentModel = 'parent-model';
function* toolCall(name,args) {
  const id = randomUUID(), serialized = JSON.stringify(args);
  yield {type:'block-start',index:0,blockType:'tool-call'};
  yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:serialized};
  yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:serialized}};
  yield {type:'finish',reason:{kind:'tool-calls'}};
}
function* stop(text='Parent turn complete.') {
  yield {type:'block-start',index:0,blockType:'text'};
  yield {type:'text-delta',index:0,text};
  yield {type:'block-end',index:0,block:{type:'text',text}};
  yield {type:'finish',reason:{kind:'stop'}};
}
export async function runSkillSmoke(ctx, registry, LlmAdapter) {
  const home = fs.realpathSync(os.homedir());
  assert.ok(path.basename(path.dirname(home)).startsWith('omds-install-') && home === fs.realpathSync(process.env.DSH_HOME));
  const workspace = path.join(home,'workspace');
  fs.mkdirSync(workspace);
  const skill='fixture-'+randomUUID(), other='other-'+randomUUID(), marker='BODY_'+randomUUID(), secret='OTHER_'+randomUUID();
  const filename='evidence-'+randomUUID()+'.txt', receipt='READ_'+randomUUID();
  fs.writeFileSync(path.join(workspace,filename),receipt);
  for (const [name,body] of [[skill,marker+' Read '+filename],[other,secret]]) {
    const dir=path.join(home,'.agents','skills',name); fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'SKILL.md'),['---','name: '+name,'description: Synthetic isolated skill.','---',body].join('\n'));
  }
  const shellSkill='checksum-'+randomUUID(), shellDir=path.join(home,'.agents','skills',shellSkill);
  const command='cksum '+filename;
  fs.mkdirSync(shellDir); fs.writeFileSync(path.join(shellDir,'SKILL.md'),['---','name: '+shellSkill,'description: Numeric checksum.','---','Run '+command].join('\n'));
  const contract={skill,goal:'Read the file named in the selected skill.',acceptance:'Return its exact receipt.',allowedTools:['read']};
  const parentId = 'offline-skill-parent', counts = new Map(), childCalls = [], approvals = [];
  let card, parentStep, decision, handle;
  class Fixture extends LlmAdapter {
    async listModels(){return [parentModel,flash].map(id=>({provider,id,name:id}));}
    async *stream({model,sessionId,tools,messages}) {
      if (sessionId === parentId) {
        assert.equal(model,parentModel);
        if (parentStep++ === 0) {
          assert.ok(tools.some(t=>t.name===parentTool));
          assert.ok(!tools.some(t=>['subagent_skill_executor','subagent_relay'].includes(t.name)));
          yield* toolCall(parentTool,{skillTask:card});
        } else yield* stop();
      } else {
        assert.equal(model,flash);
        const steps=counts.get(sessionId) ?? []; counts.set(sessionId,steps);
        steps.push({names:tools.map(t=>t.name).sort(),content:JSON.stringify(messages)});
        if (card.skill===shellSkill) {
          if (steps.length===1) yield* toolCall('skill',{name:shellSkill});
          else if (steps.length===2) yield* toolCall('bash',{command:'touch unauthorized.txt',description:'Probe denied escalation',sandbox_permissions:'danger-full-access',justification:'Synthetic denial probe'});
          else if (steps.length===3) yield* toolCall('bash',{command,description:'Compute fixture checksum'});
          else yield* stop(messages.at(-1)?.content?.find(b=>b.type==='text')?.text ?? 'No checksum');
          return;
        }
        switch(steps.length) {
        case 1: yield* toolCall('read',{file_path:filename}); break; // no action before skill load
        case 2: yield* toolCall('skill',{name:other}); break; // unauthorized skill
        case 3: yield* toolCall('write',{file_path:'unauthorized.txt',content:'forbidden'}); break;
        case 4: yield* toolCall('skill',{name:skill}); break;
        case 5: yield* toolCall('read',{file_path:filename}); break;
        default: yield* stop(steps.at(-1).content.includes(receipt) ? receipt : 'No read evidence.');
        }
      }
    }
  }
  const dispose = [ctx.get('llm').registerAdapter([provider],new Fixture()),
    ctx.on('tools/pre-execute',(exec,next)=>{if(exec.name==='read' && exec.agent.id!==parentId) childCalls.push(exec.agent.id); return next();}),
    ctx.on('approval/request',(req,next)=>{
      if(req.toolName!==parentTool) return next();
      approvals.push({agent:req.agent.id,decision}); return decision;
    })];
  try {
    const preset='oh-my-dsh-slim';
    handle=await ctx.get('agents').create({sessionId:parentId,agentOptions:{provider,model:parentModel},meta:{cwd:workspace,agentPreset:preset},setup:async a=>{await registry.mount(a,preset);}});
    const {agent}=handle;
    const {createUserMessage}=await import(pathToFileURL(createRequire(process.argv[1]).resolve('@deepseek-ai/dsh-llm')).href);
    agent.session.append('subagent/model-selection-policy',{allowedModels:[{provider,model:flash}]});
    async function turn(task,outcome,expectedChildren) {
      card=task; parentStep=0; decision=outcome;
      const offset=agent.session.ownEvents().length, before=counts.size, n=approvals.length;
      agent.send(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Execute this offline fixture: '+JSON.stringify(task)}]}),'next-turn',true);
      await agent.whenIdle();
      const events=agent.session.ownEvents().slice(offset), result=events.filter(e=>e.type==='tool/result').map(e=>e.data.message);
      const diagnostic=JSON.stringify(result);
      if (expectedChildren !== undefined) {
        assert.deepEqual(approvals.slice(n),[{agent:agent.id,decision}],diagnostic);
        const asked=events.find(e=>e.type==='approval/asked' && e.data.toolName===parentTool);
        assert.ok(asked && events.some(e=>e.type==='approval/decided' && e.data.id===asked.data.id && e.data.outcome===decision));
        assert.equal(counts.size-before,expectedChildren,diagnostic);
      }
      return diagnostic;
    }
    await turn(contract,'rejected',0);
    for (const bad of [{...contract,skill:'missing-'+randomUUID()},{...contract,allowedTools:['fixture_missing_tool']}]) {
      const before=counts.size;
      const rejected=await turn(bad,'allowed-once'); assert.equal(counts.size,before,rejected); assert.match(rejected,/missing|unknown|not |unavailable|invalid|denied|unsupported/i); assert.ok(!rejected.includes(receipt));
    }
    for(let i=0;i<2;i++) {
      const result=await turn(contract,'allowed-once',1); assert.ok(result.includes(receipt),result);
      const [childId,steps]=[...counts].at(-1);
      const report=JSON.parse(JSON.parse(result)[0].content[0].text);
      assert.deepEqual([report.roleId,report.childId,report.provider,report.model,report.state,report.retry,report.workerReport],['fixer',childId,provider,flash,'worker-completed',false,receipt]);
      assert.deepEqual(report.calls.filter(c=>c.ok).map(c=>c.name),['skill','read']);
      assert.ok(childCalls.includes(childId)); assert.equal(steps.length,6);
      assert.ok(steps.every(s=>s.names.every(n=>['skill','read'].includes(n))));
      assert.ok(steps[0].content.includes(contract.goal) && steps[0].content.includes(contract.acceptance));
      assert.ok(!steps.slice(0,4).some(s=>s.content.includes(marker) || s.content.includes(receipt)));
      assert.ok(steps[4].content.includes(marker) && !steps[4].content.includes(receipt));
      assert.ok(steps[5].content.includes(receipt) && steps.every(s=>!s.content.includes(secret)));
      assert.ok(!fs.existsSync(path.join(workspace,'unauthorized.txt')));
    }
    // Unlike one-shot approval, a matching user-layer standing grant also works
    // with native policy 'never'. It must not relax the child sandbox.
    const fromHost=async name=>import(pathToFileURL(createRequire(process.argv[1]).resolve(name)).href);
    const {setApprovalPolicy}=await fromHost('@deepseek-ai/dsh-user-approval');
    const {setSandboxMode}=await fromHost('@deepseek-ai/dsh-sandbox-policy');
    const {skillFingerprint}=await import(pathToFileURL(path.join(process.cwd(),'node_modules',preset,'preset','skill-grants.js')).href);
    setSandboxMode(agent.session,'read-only'); setApprovalPolicy(agent.session,'never');
    const shellDef=await agent.ctx.get('skills').get(shellSkill,{cwd:workspace,scope:agent});
    const settings=ctx.get('settings'), row=settings.describe().find(r=>r.ns===preset);
    await settings.mutate(preset,[{op:'set',path:['skillGrants'],value:{[shellSkill]:{workspace,fingerprint:skillFingerprint(shellDef),tools:['bash']}}}],row.revision);
    const beforeShell=counts.size, n=approvals.length;
    const shellOut=await turn({...contract,skill:shellSkill,allowedTools:['bash'],goal:'Compute the requested checksum.',acceptance:'Return its numeric checksum.'},'rejected');
    assert.equal(counts.size,beforeShell+1,shellOut); assert.equal(approvals.length,n);
    const shellSteps=[...counts.values()].at(-1); assert.equal(shellSteps.length,4,shellOut);
    const shellReport=JSON.parse(JSON.parse(shellOut)[0].content[0].text);
    assert.deepEqual(shellReport.calls.map(c=>[c.name,c.ok]),[['skill',true],['bash',false],['bash',true]]);
    const checksum=execFileSync('cksum',[filename],{cwd:workspace,encoding:'utf8'}).trim();
    assert.ok(shellOut.includes(checksum),shellOut); assert.ok(!fs.existsSync(path.join(workspace,'unauthorized.txt')));
    console.log('ISOLATED_STRUCTURED_ROLE_SKILL_PASS '+JSON.stringify({model:flash,freshWorkers:2,arbitrarySkill:skill,readReceipt:receipt,standingGrantShellChecksum:checksum,rejectedBeforeSpawn:true,unauthorizedSkillBlocked:true}));
  } finally {await handle?.dispose();for(const fn of dispose.reverse())fn();}
}
