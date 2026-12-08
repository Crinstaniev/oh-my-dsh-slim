import test from 'node:test';
import assert from 'node:assert/strict';
import { executeBatch } from '../npm-package/preset/batch-controller.js';

const task = (id, extra) => ({ id, goal: 'Analyze ' + id, role: 'explorer', acceptance: 'Report evidence', ...extra });
const writer = (id, path) => task(id, { role: 'fixer', writeScope: [path] });
const ok = { run: async t => 'result ' + t.id, verify: async () => true };
const deferred = () => { let resolve; const promise = new Promise(r => {resolve = r;}); return { promise, resolve }; };

test('rejects malformed plans in full, even if the first task is ready', async () => {
  let calls = 0;
  for (const [bad, expected] of [
    [task('a'), /Duplicate/], [task('b', { dependencies: ['missing'] }), /Unknown dependency/],
    [task('b', { dependencies: ['b'] }), /Cyclic/], [task('b', { role: 'fixer' }), /requires writeScope/],
    [task('b', { risk: 'typo' }), /invalid risk/], [task('b', { acceptance: '' }), /acceptance/],
    [task('b', { dependencies: 'a' }), /array/], ...['../src', 'src/../lib', '/src', 'src/*', 'C:/tmp', 'src/[ab]'].map(p => [writer('b',p), /scope/]),
  ]) await assert.rejects(executeBatch([task('a'), bad], { run: () => { calls++; } }), expected);
  assert.equal(calls, 0);
  await assert.rejects(executeBatch([],ok), /1\.\.32/);
  await assert.rejects(executeBatch([task('a')],ok,{maxConcurrency:9}), /concurrency/);
});

test('start independent writes together, serialize parent/child paths and readers, batch completions', async () => {
  const gate = deferred(), starts = [], notifications = [];
  const input = [writer('a','./SRC//lib/'), writer('b','src/lib/utils'), writer('c','src/library'), task('d',{readScope:['src/lib']})];
  const result = executeBatch(input, { ...ok, run: async t => {starts.push(t.id); if (t.id==='a') await gate.promise; return t.id;} },
    {maxConcurrency:3, onBatch: rows => notifications.push(rows.map(r=>r.id))});
  await Promise.resolve();
  assert.deepEqual(starts,['a','c']);
  assert.deepEqual(notifications,[]);
  gate.resolve();
  assert.deepEqual((await result).tasks.map(r=>r.id), ['a','b','c','d']);
  assert.deepEqual(notifications,[['a','c'],['b'],['d']]);
});

test('schedule chain heads before standalone work without reordering results', async () => {
  const waves=[];
  const input=[task('free'), task('a'), task('b',{dependencies:['a']}), task('c',{dependencies:['b']})];
  const report=await executeBatch(input, ok, {maxConcurrency:1,onBatch:b=>waves.push(b[0].id)});
  assert.deepEqual(waves,['a','b','free','c']);
  assert.deepEqual(report.tasks.map(t=>t.id),input.map(t=>t.id));
});

test('unscoped reader conservatively conflicts with every writer but not readers', async () => {
  const waves=[];
  await executeBatch([task('a'),writer('b','lib'),task('c')],ok,{onBatch:b=>waves.push(b.map(r=>r.id))});
  assert.deepEqual(waves,[['a','c'],['b']]);
});

test('only accepted results flow to dependents; unrelated branches survive', async () => {
  const checked = [], calls = [];
  const { tasks } = await executeBatch([task('leaf',{dependencies:['join']}), task('join',{dependencies:['read','write']}),task('read'),writer('write','src'),task('good',{dependencies:['read']})], {
    run: (t,ctx) => { calls.push(t.id); if (t.id==='good') assert.deepEqual(ctx.dependencies,{read:'pass from worker'}); return 'pass from worker'; },
    verify: t => {checked.push(t.id); return false;}
  });
  assert.deepEqual(checked,['write']);
  assert.deepEqual(tasks.map(r=>r.status),['blocked','blocked','completed','failed','completed']);
  assert(!calls.includes('join'));
  assert.match(tasks[3].reason,/not verified/);
});

test('absent verifier blocks high-risk work before dispatch; blank terminal text cannot pass', async () => {
  const calls=[];
  const {tasks}=await executeBatch([task('high',{risk:'high'}),task('low',{risk:'low'})],{run:t=>{calls.push(t.id); return ' ';}});
  assert.deepEqual(calls,['low']);
  assert.deepEqual(tasks.map(r=>r.reason),['Independent verification unavailable','Missing terminal result']);
});

test('abort drains in-flight work, skips verifier, stops dispatching new tasks', async () => {
  const abort=new AbortController(), gate=deferred(), calls=[];
  const result=executeBatch([task('slow',{risk:'high'}),task('next')],{run:async (t,{signal})=>{calls.push(t.id); assert.equal(signal,abort.signal); await gate.promise; return 'late';},verify:()=>{calls.push('verify');return true;}},{signal:abort.signal,maxConcurrency:1});
  abort.abort(); gate.resolve();
  assert.deepEqual((await result).tasks.map(r=>r.status),['cancelled','cancelled']);
  assert.deepEqual(calls,['slow']);
});

const capability=()=>Object.assign(new Error('Evidence contradicts acceptance'),{failureKind:'capability'});
test('one authorized capability retry carries handoff; bounded followup returns to Economy', async () => {
  const runs=[];
  const { tasks }=await executeBatch([task('review',{validation:'Check call sites independently',tier:'Economy'}),task('routine',{dependencies:['review'],risk:'low',bounded:true})],{
    canRetry:()=>true,run:(t,ctx)=>{runs.push([t.id,t.tier]);if(ctx.attempt===2){assert.equal(ctx.previousResult,'candidate');assert.match(ctx.retryReason,/Evidence/);}return 'candidate';},
    verify:(t,_r,ctx)=>{if(ctx.attempt===1) throw capability();return true;}
  },{retryCapability:true});
  assert.deepEqual(runs,[['review','Economy'],['review','Frontier'],['routine','Economy']]);
  assert.deepEqual(tasks.map(r=>[r.attempts,r.verified]),[[2,true],[1,false]]);
});

test('never replays a writer or an environment/spec/unknown failure; retry is opt-in and capped', async () => {
  for (const [t,kind,allowed,opt,count] of [[writer('w','x'),'capability',true,true,1],[task('r'),'environment',true,true,1],[task('r'),'spec',true,true,1],[task('r'),'context',true,true,1],[task('r'),'unknown',true,true,1],[task('r'),'capability',false,true,1],[task('r'),'capability',true,false,1],[task('r'),'capability',true,true,2]]) {
    let runs=0;
    const { tasks }=await executeBatch([t],{...ok,canRetry:()=>allowed,run:()=>{runs++;throw Object.assign(new Error('failure'),{failureKind:kind});}},{retryCapability:opt});
    assert.equal(runs,count); assert.equal(tasks[0].status,'failed'); assert.equal(tasks[0].attempts,count);
  }
});
