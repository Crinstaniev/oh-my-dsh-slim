import test from 'node:test';
import assert from 'node:assert/strict';
import { withRoleTasks } from '../npm-package/preset/roles.js';
import { resumeRoleRelay, statusRoleRelay, revokeRoleRelay, extendRoleRelay, runRelayDelegation, installRelayChild, markRelayConfined } from '../npm-package/preset/relay-exec.js';
import { confineRelayExecutor } from '../npm-package/preset/role-composition.js';

test('the parent drives a kept session through the fixer tool', async () => {
  const id = x => x;
  const state = { calls: [], sent: [], disposed: 0 };
  const parent = { id: 'parent', ctx: {}, session: { id: 'parent', header: {} } };
  const exec = { agent: parent, signal: new AbortController().signal, toolSet: {}, deferContext() {}, concludeTurn() {} };
  const ctx = { subagents: {
    resolveMaxDepth: () => 1,
    getProvider: () => ({ capabilities: { agentOptions: true } }),
    async startActivation(spec) {
      let definition, guard;
      const toolSet = { owner: spec.childId };
      const tools = {
        get: n => n === 'slim_relay_exec' ? definition : undefined,
        register: d => { definition = d; }, guard: fn => { guard = fn; }, setExecutor() {},
        async execute(batch) {
          for (const c of batch.calls) {
            const denied = guard({ agent: batch.agent, name: c.name, callId: c.id, toolSet: batch.toolSet });
            if (denied) return { results: [{ callId: c.id, result: { isError: true, content: [{ type: 'text', text: denied }] } }], additionalContexts: [] };
          }
          state.calls.push(JSON.parse(batch.calls[0].arguments));
          return { results: [{ callId: batch.calls[0].id, result: { isError: false, content: [{ type: 'text', text: '{"phase":"done"}' }] } }], additionalContexts: [] };
        },
      };
      const agent = { id: spec.childId, options: { ...spec.agentOptions }, ctx: { tools },
        session: { id: spec.childId, header: { parentSession: parent.id }, ownEvents: () => [{ type: 'subagent/descriptor', data: { label: spec.label } }] } };
      const tool = installRelayChild(agent, null, id);
      confineRelayExecutor(agent, agent, tools, tool, { describe: d => d.map(x => x.name), execute: i => tools.execute(i) });
      markRelayConfined(agent);
      agent.whenIdle = async () => {};
      Object.assign(state, { agent, tool, toolSet });
      return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }), async dispose() { state.disposed++; } };
    },
    agents: { get: (id) => id === state.agent?.id ? state.agent : undefined },
    async sendMessage(sender, targetId, content) { state.sent.push(targetId); return 'm' + state.sent.length; },
  } };
  const role = { roleId: 'fixer', config: { definition: { roleId: 'fixer' } }, stock: { agentOptions: { provider: 'x', model: 'fixture' } } };
  const stock = { description: 'Normal.', parameters: { type: 'object', required: ['prompt', 'description'], properties: { prompt: { type: 'string' }, description: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }, execute: () => 'ordinary' };
  const handlers = {
    skillTask: () => 'skill',
    relayTask: (task, e) => runRelayDelegation(task, e, { runtime: { executable: () => ({}) }, scopeOf: id, defineTool: d => d, subagents: ctx.subagents, pin: () => ({ provider: 'x', model: 'fixture' }) }),
    relayResume: (task, e) => resumeRoleRelay(ctx, role, task, e),
    relayStatus: (task) => statusRoleRelay(ctx, role, task),
    relayRevoke: (task, e) => revokeRoleRelay(ctx, role, task, e),
    relayExtend: (task, e) => extendRoleRelay(ctx, role, task, e),
  };
  const tool = withRoleTasks(stock, 'fixer', handlers);
  for (const key of ['relayTask', 'relayResume', 'relayStatus', 'relayRevoke', 'relayExtend']) assert.ok(tool.parameters.properties[key], 'exposes ' + key);

  const created = JSON.parse(await tool.execute({ relayTask: { machines: ['box'], actions: ['exec'], goal: 'g', acceptance: 'a', maxCalls: 2, keepSession: true } }, exec));
  assert.deepEqual([created.keepSession, created.disposed, created.used, created.remaining], [true, false, 0, 2]);

  const status = JSON.parse(await tool.execute({ relayStatus: { childId: created.childId } }, exec));
  assert.deepEqual([status.machines, status.actions, status.remaining], [['box'], ['exec'], 2]);

  await state.tool.execute({ action: 'exec', machine: 'box', purpose: 'p', command: 'pwd' }, { agent: state.agent, signal: exec.signal, toolSet: state.toolSet });
  const resumed = JSON.parse(await tool.execute({ relayResume: { childId: created.childId, goal: 'next', acceptance: 'ok' } }, exec));
  assert.deepEqual([resumed.childId, resumed.used, resumed.remaining, resumed.sent], [created.childId, 1, 1, 1]);
  assert.deepEqual(state.sent, [created.childId]);

  // The parent raises this session's total, then the same session keeps going.
  const extended = JSON.parse(await tool.execute({ relayExtend: { childId: created.childId, maxCalls: 6 } }, exec));
  assert.deepEqual([extended.maxCalls, extended.used, extended.remaining, extended.extensions], [6, 1, 5, 1]);
  const afterExtend = JSON.parse(await tool.execute({ relayStatus: { childId: created.childId } }, exec));
  assert.deepEqual([afterExtend.maxCalls, afterExtend.remaining], [6, 5]);

  const revoked = JSON.parse(await tool.execute({ relayRevoke: { childId: created.childId } }, exec));
  assert.deepEqual([revoked.revoked, revoked.used], [true, 1]);
  // Status and revoke are synchronous; a resume returns a promise.
  assert.throws(() => tool.execute({ relayStatus: { childId: created.childId } }, exec), /No live relay session/);
  await assert.rejects(tool.execute({ relayResume: { childId: created.childId, goal: 'g', acceptance: 'a' } }, exec), /No live relay session/);
  assert.throws(() => tool.execute({ relayExtend: { childId: created.childId, maxCalls: 9 } }, exec), /No live relay session/);
  assert.equal(state.disposed, 0, 'revoke never disposes a session the host owns');
});
