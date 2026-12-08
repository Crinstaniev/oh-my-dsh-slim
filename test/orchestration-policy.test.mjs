import test from 'node:test';
import assert from 'node:assert/strict';
import { routingPolicy } from '../npm-package/preset/orchestration-policy.js';
const config = {roles:{fixer:{enabled:true}},routing:{enabled:true,mode:'Balanced',profiles:{a:{provider:'p',model:'cheap',tier:'Economy'},b:{provider:'p',model:'strong',tier:'Frontier'}},roles:{fixer:{defaultCategory:'standard',allowedCategories:['standard','deep']}}}};
test('adapt to the active parent model, not the scheme name',()=>{
  assert.match(routingPolicy(config,{provider:'p',model:'cheap'}),/You are the Economy supervisor/);
  assert.match(routingPolicy(config,{provider:'p',model:'strong'}),/You are the Frontier planner/);
  assert.match(routingPolicy(config,{}),/uncertain or intermediate/);
  assert.match(routingPolicy(config,{}),/fixer: standard\/deep/);
  assert.equal(routingPolicy({}), '');
});
