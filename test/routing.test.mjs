import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { validateConfigDocument, loadConfig } from '../npm-package/preset/config.js';
import { buildConfigSchema } from '../npm-package/lib/config-settings.js';
import { TIERS, decideTier, validateRouting, resolveRoute } from '../npm-package/preset/routing.js';
const url = new URL('../npm-package/preset/examples/routing.json', import.meta.url);
const policy = () => JSON.parse(readFileSync(url)).routing;
const run = (routing, args) => resolveRoute(routing, { role: 'fixer', ...args });

test('example is opt-in, loads through the file channel, and exposes frozen routes', t => {
  const old = process.env.OH_MY_DSH_SLIM_CONFIG;
  t.after(() => { if (old === undefined) delete process.env.OH_MY_DSH_SLIM_CONFIG; else process.env.OH_MY_DSH_SLIM_CONFIG = old; });
  process.env.OH_MY_DSH_SLIM_CONFIG = fileURLToPath(url);
  assert.deepEqual(loadConfig().routing, policy());
  assert.ok(Object.isFrozen(loadConfig().routing.profiles.astra));
  for (const mode of TIERS) validateConfigDocument({ routing: { ...policy(), mode } });
  validateRouting({ enabled: false });
  validateRouting(undefined);
});

test('schema rejects invalid types, metadata, unknown keys and broken references', () => {
  for (const [path, value] of [
    ['enabled', 1], ['mode','Auto'], ['maxConcurrency',9], ['profiles.flash.prices',{input:0,output:1,cacheRead:-1}], ['profiles', []], ['profiles.flash.model',''],
    ['profiles.flash.provider','provider id'], ['profiles.flash.tier','flash'],
    ['profiles.flash.effort',' '], ['profiles.flash.maxTokens', 1.25], ['profiles.flash.tps',0],
    ['profiles.flash.prices',{input:0}], ['profiles.flash.prices',{input:-1,output:0}],
    ['profiles.flash.concurrency',0], ['profiles.flash.temperature',Infinity], ['profiles.flash.key','secret'],
    ['categories.quick.Economy','toString'], ['categories.quick.fallback',['missing']],
    ['categories.quick.fallback',['astra','astra']], ['roles.fixer.defaultCategory','visual'],
    ['roles.fixer.allowedCategories',['missing']], ['roles.typo',{}], ['categories.constructor',{}],
  ]) {
    const routing = policy(); const keys = path.split('.'); const key = keys.pop();
    keys.reduce((p, k) => p[k], routing)[key] = value;
    assert.throws(() => validateConfigDocument({routing}), /routing[.]/, path);
  }
  const p = policy(); Object.assign(p.profiles.flash, {prices:{input:0,output:1},tps:100.5,concurrency:1,temperature:0,maxTokens:2048});
  assert.doesNotThrow(() => validateRouting(p));
});

test('relay cannot be authorized through an ordinary routed plan', () => {
  const p = policy(); p.roles.relay = p.roles.fixer;
  assert.throws(() => validateRouting(p), /relay requires its dedicated parent-authorized tool/);
  assert.equal(run(p, {role: 'relay', available: Object.values(p.profiles)}).reason, 'unknown-role');
});

test('role/category bounds precede discovery; exact efforts, ordered explicit fallback only', () => {
  const p = policy(), {flash,astra,opus,neon} = p.profiles;
  assert.deepEqual(run(undefined, {}), {ok:false,reason:'routing-disabled'});
  assert.equal(run(p,{ role:'__proto__' }).reason,'unknown-role');
  assert.equal(run(p,{ tier:'bogus' }).reason,'unknown-tier');
  assert.equal(run(p,{ category:'visual' }).reason,'category-not-allowed');
  assert.equal(run(p,{}).reason,'no-authorized-models');
  assert.equal(run(p,{available:[{provider:flash.provider,model:astra.model}]}).reason,'configured-routes-unavailable');
  assert.equal(run(p,{available:[flash]}).profileId,'flash'); // configured fallback, not silent effort removal
  const result = run(p,{available:[{...flash,efforts:['high']}]});
  assert.deepEqual(result,{ok:true,route:p.profiles['flash-high'],profileId:'flash-high',category:'standard',tier:'Economy',reason:'primary'});
  assert.equal(run(p,{category:'quick',available:[neon]}).ok,false);
  p.categories.deep.fallback=['neon','opus'];
  assert.equal(run(p,{category:'deep',available:[opus,neon]}).profileId,'neon');
  assert.equal(run(p,{category:'deep',available:[neon,astra]}).reason,'primary');
});

test('cost and speed rank only configured peers in the same capability tier', () => {
  const p = policy(), {astra,opus,flash} = p.profiles;
  p.categories.deep.fallback = ['flash','opus'];
  flash.tps = 1000; astra.tps = 10; opus.tps = 20;
  astra.prices = {input:2,output:2}; opus.prices = {input:3,output:1};
  const pick = () => run(p,{category:'deep',available:[flash,astra,opus]});
  p.categories.deep.prefer = 'speed';
  assert.deepEqual([pick().profileId,pick().reason], ['opus','prefer-speed']);
  p.categories.deep.prefer = 'cost';
  assert.equal(pick().profileId,'astra'); // same price: preserve primary
  delete astra.prices;
  assert.deepEqual([pick().profileId,pick().reason], ['opus','prefer-cost']);
  assert.equal(run(p,{category:'deep',minTier:'Frontier',available:[flash]}).ok,false);
  assert.equal(run(p,{category:'deep',available:[flash]}).profileId,'flash'); // explicit last resort only
});

test('capability evidence changes tiers, environmental failure does not', () => {
  const p=policy();
  for (const [signals,tier,reason] of [
    [{},'Balanced','unchanged'], [{failureKind:'capability',failures:2},'Frontier','repeated-failure'], [{failures:2},'Balanced','insufficient-evidence'],
    [{tier:'Economy',ambiguous:true},'Economy','insufficient-evidence'], [{tier:'Economy',failureKind:'capability',failures:1},'Frontier','failed-attempt'],
    [{tier:'Economy',highRisk:true,bounded:true,verified:true},'Frontier','high-risk'],
    [{tier:'Frontier',failureKind:'capability',reviewFailed:true},'Frontier','review-failed'],
    [{bounded:true,verified:false},'Balanced','unchanged'], [{bounded:true,verified:true},'Economy','bounded-verified'],
    [{tier:'Frontier',bounded:true,verified:true},'Economy','bounded-verified'],
    ...['context','environment','spec','unknown'].map(failureKind=>[{failureKind,failures:2},'Balanced','non-capability-failure']),
  ]) assert.deepEqual(decideTier(p,signals),{tier,reason});
  assert.throws(()=>decideTier(p,{failures:-1}),/routing.failures/);
});

const hostSchema = process.env.DSH_HOST_REFERENCE_DIR && join(process.env.DSH_HOST_REFERENCE_DIR,'@deepseek-ai/schemastery/lib/index.mjs');
test('real host schema preserves absent, disabled and opted-in routing', {skip:!hostSchema || !existsSync(hostSchema)}, async()=>{
  const {default:z}=await import(pathToFileURL(hostSchema));
  const schema=buildConfigSchema(z);
  for(const routing of [undefined,{enabled:false},policy()]) {
    const parsed=schema({routing}).routing.get();
    assert.deepEqual(parsed,routing);
    validateRouting(parsed);
  }
});
