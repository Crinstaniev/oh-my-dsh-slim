import test from 'node:test';
import assert from 'node:assert/strict';
import {approvedProfileGrant,skillFingerprint} from '../npm-package/preset/skill-grants.js';
const def={name:'future-skill',provider:'filesystem',source:'user',content:'instructions',resourceBase:{kind:'directory',path:'/skills/future-skill'}};
test('grants are exact-scope, instruction-bound, revocable and not inherited',()=>{
 const allow={workspace:'/work',fingerprint:skillFingerprint(def),tools:['read','bash']};
 const row={ns:'oh-my-dsh-slim',value:{skillGrants:{'future-skill':allow}},user:{}};
 const ctx={get:()=>({describe:()=>[row]})};
 const check=(skill=def,allowedTools=['read'],cwd='/work')=>approvedProfileGrant(ctx,{skill:def.name,allowedTools},skill,cwd);
 assert.equal(check(),false);row.user.skillGrants={'future-skill':allow}; assert.equal(check(),true);
 for(const changed of [{content:'v2'},{provider:'remote'},{source:'project'},{resourceBase:{kind:'directory',path:'/other'}}]) assert.equal(check({...def,...changed}),false);
 assert.equal(check(def,['edit']),false);assert.equal(check(def,['read'],'/other'),false);
 delete row.user.skillGrants;assert.equal(check(),false);
});
