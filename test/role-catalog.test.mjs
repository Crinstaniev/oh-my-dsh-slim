import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = readFileSync(new URL('../npm-package/client/client.js',import.meta.url),'utf8');
let reader;
runInNewContext(source,{window:{__ModuleLoader__:{load: spec=>{ reader = spec.factory(()=>({})).modelCatalogReader; }}},setTimeout,clearTimeout});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const ok=groups=>({ok:true,value:{groups,failures:[]}});

test('refresh ignores late replies and cleans up event subscriptions',async()=>{
  const calls=[], seen=[], events=new Map();
  const api={session:{modelCatalog:()=>new Promise(r=>calls.push(r))},$on:(name,fn)=>{events.set(name,fn);return ()=>events.delete(name);}};
  const view=reader(api,x=>seen.push(x)); const dispose=view.mount();
  const second=view.refresh(); calls[1](ok([{id:'fresh',models:[]}])); await second;
  calls[0](ok([{id:'old',models:[]}])); await flush();
  assert.equal(seen.at(-1).groups[0].id,'fresh');
  const next = new Promise(resolve=>{api.session.modelCatalog=()=>{resolve();return ok([{id:'updated',models:[]}]);};});
  events.get('llm/models-updated')(); await next; await flush(); assert.equal(seen.at(-1).groups[0].id,'updated');
  api.session.modelCatalog=()=>new Promise(r=>calls.push(r)); const last=view.refresh(); dispose(); const n=seen.length;
  calls.at(-1)(ok([])); await last; assert.equal(seen.length,n); assert.equal(events.size,0);
});

test('handles unavailable RPC and total discovery failure separately from empty catalog',async()=>{
  for(const [remote, state, failures] of [[{},'error',0],[{session:{modelCatalog:()=>ok([])}},'ready',0],[{session:{modelCatalog:()=>({ok:true,value:{groups:[],failures:[{id:'p',message:'do-not-display'}]}})}},'error',1]]) {
    let value;const stop=reader(remote,x=>value=x).mount();await flush();stop();assert.equal(value.status,state);assert.equal(value.failures.length,failures);assert.ok(!JSON.stringify(value).includes('do-not-display'));
  }
});

const catalog = join(process.env.DSH_HOST_REFERENCE_DIR ?? '', '@deepseek-ai/dsh-api-session-controller/lib/types/catalog.js');
test('installed host catalog exposes healthy providers even when another adapter fails', {skip:!existsSync(catalog)}, async()=>{
  const {buildModelCatalog}=await import(pathToFileURL(catalog));
  const llm={listProviders:()=>[{id:'p1',name:'First'},{id:'p2',name:'Second'},{id:'offline',name:'Third'}],
    listModels:async id=>{if(id==='offline')throw Error('do-not-display'); return [{id:'shared',name:'Shared'}];},
    resolveModelInfo:async id=>({reasoning:{efforts:[{id:id==='p1'?'medium':'xhigh',name:'test'}]}})};
  const remote={session:{modelCatalog:async()=>({ok:true,value:await buildModelCatalog({llm},{provider:'p1',model:'shared'})})}};
  let value;const dispose=reader(remote,x=>value=x).mount();await flush();dispose();
  assert.equal(value.groups.length,2);assert.equal(value.groups[1].models[0].reasoning.efforts[0].id,'xhigh');assert.equal(value.failures[0],'offline');assert.equal(value.status,'ready');
});
