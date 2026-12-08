import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Offline adapter; only the host creates tool, step and turn events. Assert on
// the adapter's actual request messages, not just the registered section text.
export async function runNudgeSmoke(ctx, registry, _scopeOf, LlmAdapter) {
  const requireHost = createRequire(process.argv[1]);
  const { createUserMessage } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-llm')).href);
  const provider = 'offline-nudge', model = 'fixture', seen = [];
  class Fixture extends LlmAdapter {
    async listModels() { return [{provider, id:model, name:model}]; }
    async *stream(request) {
      seen.push(request.messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes('Slim dispatch check:')));
      if (seen.length <= 4) {
        const ptc = request.tools.some(t => t.name === 'run_code');
        const block = {type:'tool-call', id:'fixture-' + seen.length, name:ptc ? 'run_code' : 'glob',
          arguments: JSON.stringify(ptc ? {code:'console.log(await tools.glob({pattern:"./no-such-fixture"}))', description:'Look for synthetic fixture'} : {pattern:'./no-such-fixture'})};
        yield {type:'block-start', index:0, blockType:'tool-call'};
        yield {type:'tool-call-delta', index:0, id:block.id, name:block.name, argumentsDelta:block.arguments};
        yield {type:'block-end', index:0, block};
        yield {type:'finish', reason:{kind:'tool-calls'}};
      } else {
        yield {type:'block-start', index:0, blockType:'text'};
        yield {type:'text-delta', index:0, text:'done'};
        yield {type:'block-end', index:0, block:{type:'text',text:'done'}};
        yield {type:'finish', reason:{kind:'stop'}};
      }
    }
  }
  const unregister = ctx.get('llm').registerAdapter([provider], new Fixture());
  let handle;
  try {
    const id = 'oh-my-dsh-slim';
    handle = await ctx.get('agents').create({sessionId:'offline-nudge-parent', agentOptions:{provider,model},
      meta:{cwd:process.cwd(),agentPreset:id}, setup:async agentCtx => { await registry.mount(agentCtx,id); }});
    const { agent } = handle;
    agent.send(createUserMessage({source:{kind:'user'}, content:[{type:'text',text:'Run the local fixture.'}]}),'next-turn',true);
    await agent.whenIdle();
    const events = agent.session.ownEvents();
    assert.equal(events.filter(e => e.type === 'turn/start').length, 1);
    assert.equal(events.filter(e => e.type === 'tool/result' && !e.data.message.isError).length, 4, JSON.stringify(events.findLast(e=>e.type==='turn/end')?.data));
    assert.deepEqual(seen, [false,false,false,true,false]);
    console.log('ISOLATED_NUDGE_PASS ' + JSON.stringify({sameTurn:true, hintByModelStep:seen}));
  } finally { await handle?.dispose(); unregister(); }
}
