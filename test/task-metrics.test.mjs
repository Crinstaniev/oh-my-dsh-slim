import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { RECORD_TYPE, measureTaskEvents, readTaskLedger, appendTaskRecord, aggregateTaskLedger } from '../npm-package/preset/task-metrics.js';

const route = {provider:'example', model:'m', prices:{input:1,output:2}};
const ev = (type,time,extra={}) => ({type,time,data:{turn:1,step:1,...extra}});
const start = ev('step/start',100);
const message = (usage,stream=[]) => ev('assistant/message',200,{message:{source:route},usage,stream});
const usage = {inputTokens:10,outputTokens:6,totalTokens:16,reasoningTokens:4};
const row = {taskId:'extract', parentTaskId:'report', attemptId:'1',phase:'worker',status:'completed',startedAtMs:10,endedAtMs:200};

test('compacted host stream: first token, weighted decode time, disjoint cache and reasoning',()=>{
  const run = {type:'text-chunks',time0:125,dt:[5],texts:['','hello']};
  const m = measureTaskEvents([start,message({...usage,cacheReadTokens:3,cacheWriteTokens:1,totalTokens:20},[run])], route);
  assert.deepEqual(m,{complete:true,toolMs:[],calls:[{provider:'example',model:'m',inputTokens:10,cacheReadTokens:3,cacheWriteTokens:1,outputTokens:6,reasoningTokens:4,totalTokens:20,modelMs:100,ttftMs:30,decodeMs:70,estimatedCostUsd:null}]});
  const {worker} = aggregateTaskLedger([{...row,measurement:m}]).phases;
  assert.equal(worker.tokens.totalTokens.total,20);
  assert.equal(worker.ttftMs.p95,30);
  assert.equal(worker.decodeTps,6000/70);
});

test('only exact uncached priced route is estimated, never presented as actual; zero is known',()=>{
  const measured = (u,r) => measureTaskEvents([start,message(u)],r).calls[0];
  assert.equal(measured(usage,route).estimatedCostUsd,22/1e6);
  const cached = {...usage,cacheReadTokens:5,cacheWriteTokens:2,totalTokens:23};
  assert.equal(measured(cached,{...route,prices:{...route.prices,cacheRead:0.2,cacheWrite:3}}).estimatedCostUsd,29/1e6);
  assert.equal(measured(cached,{...route,prices:{...route.prices,cacheRead:0.2}}).estimatedCostUsd,null);
  assert.equal(measured({...usage,inputTokens:0,outputTokens:0,totalTokens:0,reasoningTokens:0},route).estimatedCostUsd,0);
  assert.equal(measured(usage,{...route,model:'different'}).estimatedCostUsd,null);
  assert.equal(measured({inputTokens:10,outputTokens:6},route).totalTokens,null);
  assert.equal(measured({inputTokens:10,outputTokens:6,cacheReadTokens:1,cacheWriteTokens:2},route).totalTokens,19);
  for (const bad of [{...usage,inputTokens:-1},{...usage,totalTokens:3},{...usage,cacheReadTokens:1},{...usage,reasoningTokens:7}]) assert.equal(measured(bad,route).totalTokens,null);
});

test('retry and incomplete step cannot disappear or count repeated usage samples twice',()=>{
  const failed=ev('assistant/attempt',150,{stream:[1,2].map(x=>({type:'chunk',time:101+x,chunk:{type:'usage',usage:{inputTokens:x,outputTokens:1,totalTokens:x+1}}}))});
  const m=measureTaskEvents([start,failed,ev('llm/retry',155),ev('llm/retry-started',175),message(usage)],route);
  assert.equal(m.calls.length,2);
  assert.equal(m.calls[0].totalTokens,3);
  assert.equal(m.calls[1].modelMs,25);
  assert.equal(m.complete,true);
  const rows=[{...row,measurement:m},{...row,attemptId:'2',measurement:measureTaskEvents([start,ev('step/end',120)])}];
  const {worker}=aggregateTaskLedger(rows).phases;
  assert.deepEqual(worker.tokens.totalTokens,{known:2,expected:3,subtotal:19,total:null});
  assert.equal(worker.unmeasuredAttempts,1);
  assert.equal(worker.actualCostUsd,null);
  assert.equal(measureTaskEvents([start]).complete,false);
  assert.equal(measureTaskEvents([message(usage)]).calls[0].ttftMs,null);
});

test('ledger replay isolates parent, strips raw prompt/stream and deduplicates snapshots by phase and attempt',()=>{
  const events=[],session={id:'parent',ownEvents:()=>events};
  const append=(_,type,data)=>events.push({type,data,ignorable:true});
  for(const status of ['running','completed']) appendTaskRecord(session,{...row,status,prompt:'secret',measurement:measureTaskEvents([start,message(usage)],route)},append);
  appendTaskRecord(session,{...row,phase:'e2e',endedAtMs:500},append);
  events.push({...events[0],data:{...events[0].data,ownerSessionId:'other'}});
  assert.ok(!JSON.stringify(events).includes('secret'));
  const records=readTaskLedger(session), {phases}=aggregateTaskLedger(records);
  assert.equal(records.length,2);
  assert.equal(records[0].status,'completed');
  assert.deepEqual(phases.worker.taskWallMs,{samples:1,p50:190,p95:190});
  assert.equal(phases.e2e.taskWallMs.p95,490);
  assert.equal(phases.plan.taskWallMs.p95,null);
  assert.equal(phases.e2e.tokens.outputTokens.total,null);
  assert.throws(()=>appendTaskRecord(session,row),/requires host/);
  assert.throws(()=>appendTaskRecord(session,{...row,phase:'no'},append),/Invalid task/);
});

test('route rollups separate reviews; outcome denominators, complete cost, tool pairs and overlapping walls',()=>{
  const measurement=measureTaskEvents([start,message(usage),ev('tool/call',215,{callId:'x'}),ev('tool/result',299,{callId:'x'})],route);
  const base={...row,tier:'Economy',measurement,accepted:false};
  const workers=[base,{...base,attemptId:'2',tier:'Frontier',startedAtMs:100,endedAtMs:290,accepted:true}, {...base,taskId:'review',attemptKind:'review',tier:'Frontier',startedAtMs:300,endedAtMs:320}];
  const admin={taskId:row.parentTaskId,attemptId:1,startedAtMs:1,endedAtMs:330,status:'verified',accepted:true};
  const roots=[{...admin,phase:'plan',measurement},{...admin,phase:'e2e'}];
  const report=aggregateTaskLedger([...workers,...roots]);
  assert.deepEqual(report.workerQuality,{firstPass:{accepted:0,rejected:1,unknown:0,rate:0},final:{accepted:1,rejected:0,unknown:0,rate:1},reworkAttempts:1,escalations:1,unknownTransitions:0});
  assert.equal(report.byTier.Frontier.observedModelCalls,2);
  assert.equal(report.byTier.Frontier.activeModelMs.total,200);
  assert.equal(report.byTier.Frontier.tokens.totalTokens.total,32);
  assert.equal(report.byTier.Frontier.toolMs.p95,84);
  assert.equal(report.estimatedCostPerAcceptedPlanUsd,4*22/1e6);
  assert.deepEqual(report.parallelWorkers,{peak:2,meanWhileBusy:400/300});
  const incomplete=aggregateTaskLedger([{...base,accepted:undefined,endedAtMs:undefined},roots[1]]);
  assert.equal(incomplete.estimatedCostPerAcceptedPlanUsd,null);
  assert.equal(incomplete.workerQuality.final.rate,null);
  assert.equal(incomplete.parallelWorkers.peak,null);
});

test('offline v4 report filters inherited records; invalid or truncated file refuses a report',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'omds-report-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'parent.jsonl'),header={type:'session',version:4,id:'parent'};
  const invoke=()=>spawnSync(process.execPath,['npm-package/preset/task-report.mjs',path],{encoding:'utf8'});
  await writeFile(path,[header,...['parent','other'].map(ownerSessionId=>({type:RECORD_TYPE,ignorable:true,data:{...row,ownerSessionId}}))].map(x=>JSON.stringify(x)).join('\n'));
  const ok=invoke(); assert.equal(ok.status,0,ok.stderr);
  assert.equal(JSON.parse(ok.stdout).records.length,1);
  await writeFile(path,JSON.stringify(header)+'\n{');
  const broken=invoke();assert.equal(broken.status,1);assert.match(broken.stderr,/Invalid JSON at line 2/);assert.equal(broken.stdout,'');
});
