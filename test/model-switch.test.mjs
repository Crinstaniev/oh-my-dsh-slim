import test from 'node:test';
import assert from 'node:assert/strict';
import { bindProfileContext } from '../npm-package/preset/config.js';
import { liveRoleDefaults, resolveRole } from '../npm-package/preset/roles.js';
import { apply } from '../npm-package/preset/subagent-roles.js';

const BASE = 'deepseek-official';
const PRO = 'deepseek-v4-pro';
const QWEN = 'openrouter/qwen3-coder';

function harness({ profiles, info, agents }) {
  const handlers = [];
  const warnings = [];
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    get: (key) => {
      if (key === 'omdsProfiles') return { read: (id) => profiles[id] };
      if (key === 'agents') return agents;
      if (key === 'llm') {
        return {
          resolveModelInfo: async (provider, model) => {
            const hit = info?.[provider + '/' + model];
            if (hit === undefined) throw new Error('unknown model');
            return hit;
          },
        };
      }
      return undefined;
    },
    effect: (factory) => factory(),
    on: (event, handler) => { handlers.push(handler); return () => {}; },
  };
  return { ctx, handlers, warnings };
}

function child(roleId, parentId) {
  return {
    session: {
      header: {
        origin: 'subagent',
        delegationDepth: 1,
        ...(parentId === undefined ? {} : { parentSession: parentId }),
      },
      ownEvents: () => [{ type: 'subagent/descriptor', data: { persona: 'Internal role id: oh-my-dsh-slim-role:' + roleId + '.' } }],
    },
  };
}

/** A live delegating agent: the child's "follow the session" source. */
function parentAgent(config) {
  return { session: { requestHeader: () => ({ config }) } };
}

async function run({ profiles, info, roleId = 'oracle', agent, resolved, parent, parentId = 'parent-session' }) {
  const agents = parent === undefined && parentId === undefined
    ? undefined
    : { get: (id) => (id === parentId ? parentAgent(parent) : undefined) };
  const { ctx, handlers, warnings } = harness({ profiles, info, agents });
  apply(ctx, { profileId: 'p' });
  assert.equal(handlers.length, 1);
  const result = await handlers[0]({ agent: agent ?? child(roleId, parent === undefined ? undefined : parentId) }, async () => resolved);
  return { result, warnings };
}

const profile = (oracle) => ({ p: { roles: { oracle } } });

test('an unchanged role route leaves the request untouched', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1, maxTokens: 128000 };
  const { result } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'none', temperature: 0.1 }),
    resolved,
  });
  assert.deepEqual(result, resolved);
});

test('a followed session level change applies without a route change', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1, maxTokens: 48000 };
  const { result } = await run({
    profiles: profile({ effort: 'none', temperature: 0.1 }),
    resolved,
    parent: { provider: BASE, model: PRO, reasoningEffort: 'high', maxTokens: 131072 },
  });
  assert.equal(result.provider, BASE, 'the route is unchanged');
  assert.equal(result.reasoningEffort, 'high', 'the level follows the session');
  assert.equal(result.maxTokens, 131072, 'the cap follows the session');
});

test('a followed role drops a level the session no longer sends', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'high', temperature: 0.1, maxTokens: 48000 };
  const { result } = await run({
    profiles: profile({ effort: 'none', temperature: 0.1 }),
    resolved,
    parent: { provider: BASE, model: PRO },
  });
  assert.equal('reasoningEffort' in result, false, 'no stale level survives');
  assert.equal('maxTokens' in result, false, 'no stale cap survives');
});

test('a followed role keeps its resolved route when the parent is gone', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'high', temperature: 0.1, maxTokens: 48000 };
  const { result } = await run({
    profiles: profile({ effort: 'none', temperature: 0.1 }),
    resolved,
    parentId: 'missing-parent',
  });
  assert.deepEqual(result, resolved, 'an unreadable parent falls back to the existing route');
});

test('a pinned route on another model does not inherit the session cap', async () => {
  // The host copies the parent's maxTokens into the child unconditionally. A
  // pinned route must not wear a cap that belongs to the session's model: the
  // target model has its own limit, so no cap is sent and its default applies.
  const resolved = { provider: 'openrouter', model: 'qwen3-coder', reasoningEffort: 'max', temperature: 0.1, maxTokens: 384000 };
  const { result } = await run({
    profiles: profile({ provider: 'openrouter', model: 'qwen3-coder', effort: 'none', temperature: 0.1 }),
    info: { [QWEN]: { reasoning: { efforts: [{ id: 'high' }] } } },
    resolved,
    parent: { provider: BASE, model: PRO, reasoningEffort: 'max', maxTokens: 384000 },
  });
  assert.equal(result.provider, 'openrouter');
  assert.equal('maxTokens' in result, false, 'the target model decides, not the session');
});

test('a pinned route on the session model keeps the session cap', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1, maxTokens: 384000 };
  const { result } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'none', temperature: 0.1 }),
    resolved,
    parent: { provider: BASE, model: PRO, reasoningEffort: 'max', maxTokens: 384000 },
  });
  assert.deepEqual(result, resolved, 'the cap belongs to the same model, so nothing changes');
});

test('a pinned route applies its own cap and clamps it to the target model', async () => {
  const resolved = { provider: 'openrouter', model: 'qwen3-coder', reasoningEffort: 'max', temperature: 0.1, maxTokens: 384000 };
  const { result } = await run({
    profiles: profile({ provider: 'openrouter', model: 'qwen3-coder', effort: 'none', temperature: 0.1, maxTokens: 64000 }),
    info: { [QWEN]: { reasoning: { efforts: [{ id: 'high' }] }, defaultMaxTokens: 32000 } },
    resolved,
    parent: { provider: BASE, model: PRO, reasoningEffort: 'max', maxTokens: 384000 },
  });
  assert.equal(result.maxTokens, 32000, 'the role cap is applied and clamped to the model default');
});

test('a pinned role cap larger than the model default is clamped on the first request', async () => {
  // Nothing reroutes on the first request of a session, so the clamp cannot
  // ride the reroute branch: a stored 128k on a 32k model must still be lowered.
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1, maxTokens: 128000 };
  const { result } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'none', temperature: 0.1, maxTokens: 128000 }),
    info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'high' }] }, defaultMaxTokens: 32000 } },
    resolved,
  });
  assert.equal(result.maxTokens, 32000, 'the model default caps an oversized role budget');
});

test('a pinned cap survives when the model metadata is unavailable', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1, maxTokens: 128000 };
  const { result } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'none', temperature: 0.1, maxTokens: 128000 }),
    info: {},
    resolved,
  });
  assert.deepEqual(result, resolved, 'a failed lookup keeps the saved cap');
});

test('a role with no route keeps the session route and applies only its own knobs', async () => {
  // Issue #11: this is the shipped default — no provider/model means the child
  // follows the session's main model, while the role's effort/temperature still
  // apply. The saved effort is checked against the SESSION route's metadata.
  const resolved = { provider: 'session-provider', model: 'session-model', reasoningEffort: 'high', temperature: 0.1, maxTokens: 64000 };
  const { result, warnings } = await run({
    profiles: profile({ effort: 'low', temperature: 0.2 }),
    info: { 'session-provider/session-model': { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } },
    resolved,
  });
  assert.equal(result.provider, 'session-provider', 'the inherited route is untouched');
  assert.equal(result.model, 'session-model', 'the inherited model is untouched');
  assert.equal(result.reasoningEffort, 'low', 'the role effort still applies');
  assert.equal(result.temperature, 0.2, 'the role temperature still applies');
  assert.equal(result.maxTokens, 64000, 'maxTokens is left to the session route');
  assert.deepEqual(warnings, []);
});

test('half a configured route never reroutes the child', async () => {
  // A model without its provider (or the reverse) cannot describe a target;
  // pairing it with the session's other half would cross providers.
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1 };
  for (const half of [{ model: 'orphan-model' }, { provider: 'orphan-provider' }]) {
    const { result } = await run({
      profiles: profile({ ...half, effort: 'none' }),
      info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'max' }] } } },
      resolved,
    });
    assert.equal(result.provider, BASE, JSON.stringify(half) + ': provider stays the session route');
    assert.equal(result.model, PRO, JSON.stringify(half) + ': model stays the session route');
  }
});

test('an unsupported role effort falls back to the session effort, not the model default', async () => {
  // The issue-#11 scenario: the role follows the main model and keeps its own
  // effort (oracle = max). A new session runs a main model without "max" — the
  // request must land on the session's own level, which that model does declare.
  const resolved = { provider: 'session-p', model: 'session-m', reasoningEffort: 'high', temperature: 0.1, maxTokens: 64000 };
  const { result, warnings } = await run({
    profiles: profile({ provider: 'session-p', model: 'session-m', effort: 'max', temperature: 0.1 }),
    info: { 'session-p/session-m': { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } },
    resolved,
  });
  assert.equal(result.reasoningEffort, 'high', 'the session level survives instead of an arbitrary model default');
  assert.match(warnings.join('\n'), /using the session effort "high"/);
});

test('a session effort the model cannot take still degrades to the model default', async () => {
  const resolved = { provider: 'session-p', model: 'session-m', reasoningEffort: 'max', temperature: 0.1 };
  const { result, warnings } = await run({
    profiles: profile({ provider: 'session-p', model: 'session-m', effort: 'xhigh', temperature: 0.1 }),
    info: { 'session-p/session-m': { reasoning: { efforts: [{ id: 'low' }] } } },
    resolved,
  });
  assert.equal('reasoningEffort' in result, false, 'both levels are undeclared, so the model default runs');
  assert.match(warnings.join('\n'), /using the model default/);
});

test('the orchestrator request keeps its own model and only gets a temperature floor', async () => {
  const { result } = await run({
    profiles: profile({ provider: 'openrouter', model: 'qwen3-coder', effort: 'max' }),
    agent: { session: { header: {} } },
    resolved: { temperature: undefined, reasoningEffort: 'max' },
  });
  assert.deepEqual(result, { temperature: 0.1, reasoningEffort: 'max' });
});

test('an unidentified child keeps the historical fallback and no route override', async () => {
  const { result } = await run({
    profiles: profile({ provider: 'openrouter', model: 'qwen3-coder', effort: 'max' }),
    roleId: 'not-a-role',
    resolved: { temperature: undefined, reasoningEffort: undefined },
  });
  assert.deepEqual(result, { temperature: 0.1, reasoningEffort: 'high' });
});

test('an unchanged route whose model does not offer the saved effort degrades instead of failing', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1, maxTokens: 128000 };
  const { result, warnings } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'max', temperature: 0.1 }),
    info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } } },
    resolved,
  });
  assert.equal('reasoningEffort' in result, false);
  assert.equal(result.maxTokens, 128000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /effort "max" is not offered by "deepseek-official\/deepseek-v4-pro"; using the model default/);
});

test('a model with no effort control drops a saved level on an unchanged route', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'high', temperature: 0.1 };
  const { result, warnings } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'high', temperature: 0.1 }),
    info: { [BASE + '/' + PRO]: { provider: BASE, id: PRO, name: 'pro' } },
    resolved,
  });
  assert.equal('reasoningEffort' in result, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /The model declares no reasoning efforts/);
});

test('a supported level is kept on an unchanged route', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1 };
  const { result, warnings } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'max', temperature: 0.1 }),
    info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'max' }, { id: 'high' }] } } },
    resolved,
  });
  assert.deepEqual(result, resolved);
  assert.equal(warnings.length, 0);
});

test('an unchanged route with unavailable metadata keeps the saved effort', async () => {
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1 };
  const { result, warnings } = await run({
    profiles: profile({ provider: BASE, model: PRO, effort: 'max', temperature: 0.1 }),
    info: {},
    resolved,
  });
  assert.deepEqual(result, resolved);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /metadata is unavailable; keeping the current route/);
});

const profileFor = (roleId, config) => ({ p: { roles: { [roleId]: config } } });

test('a saved effort change applies on an unchanged route', async () => {
  const { result } = await run({
    profiles: profileFor('designer', { provider: BASE, model: PRO, effort: 'low', temperature: 0.1 }),
    info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } },
    resolved: { provider: BASE, model: PRO, reasoningEffort: 'high', temperature: 0.1 },
    roleId: 'designer',
  });
  assert.equal(result.reasoningEffort, 'low');
});

test('an unsupported saved effort keeps the inherited level when the model declares it', async () => {
  // Issue #11: "follow the model" should land on what the session itself runs
  // with, not an arbitrary model default. The inherited level is only kept
  // after the target model's declaration confirms it.
  const { result, warnings } = await run({
    profiles: profileFor('designer', { provider: BASE, model: PRO, effort: 'max', temperature: 0.1 }),
    info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } },
    resolved: { provider: BASE, model: PRO, reasoningEffort: 'low', temperature: 0.1 },
    roleId: 'designer',
  });
  assert.equal(result.reasoningEffort, 'low', 'the inherited level is kept instead of the model default');
  assert.match(warnings.join('\n'), /using the session effort "low"/);
});

test('an unsupported saved effort drops the inherited level when that is undeclared too', async () => {
  const { result, warnings } = await run({
    profiles: profileFor('designer', { provider: BASE, model: PRO, effort: 'max', temperature: 0.1 }),
    info: { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'medium' }] } } },
    resolved: { provider: BASE, model: PRO, reasoningEffort: 'high', temperature: 0.1 },
    roleId: 'designer',
  });
  assert.equal('reasoningEffort' in result, false, 'the model default is used, not a stale level');
  assert.match(warnings.join('\n'), /using the model default/);
});

test('an unsupported effort warns once per role, route and level', async () => {
  const profiles = profileFor('librarian', { provider: BASE, model: PRO, effort: 'max', temperature: 0.1 });
  const info = { [BASE + '/' + PRO]: { reasoning: { efforts: [{ id: 'low' }] } } };
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'max', temperature: 0.1 };
  const first = await run({ profiles, info, resolved, roleId: 'librarian' });
  assert.equal(first.warnings.length, 1);
  const second = await run({ profiles, info, resolved, roleId: 'librarian' });
  assert.equal(second.warnings.length, 0, 'the same fallback is not reported twice');
});
for (const roleId of ['fixer', 'explorer']) {
  test(roleId + ': reject a stale or missing prepared route; never send on a fallback', async () => {
    for (const resolved of [{ provider: BASE, model: PRO }, {}]) {
      await assert.rejects(run({ profiles: profileFor(roleId, { provider: 'openrouter', model: 'qwen3-coder' }),
        roleId, resolved, info: { [QWEN]: {} } }), /fresh.*delegation/);
    }
  });
}

test('existing inherited child never borrows a different live parent route or its controls', async () => {
  const resolved = { provider: BASE, model: PRO, maxTokens: 16000, reasoningEffort: 'max', temperature: 0.1 };
  const { result } = await run({ profiles: profile({ effort: 'none' }), resolved,
    parent: { provider: 'openrouter', model: 'qwen3-coder', maxTokens: 1000, reasoningEffort: 'low' }, info: { [QWEN]: {} } });
  assert.deepEqual(result, resolved);
});

test('live role defaults are isolated per invocation and do not expose the disabled selector', async () => {
  const pin = { provider: 'baidu-oneapi', model: 'DeepSeek-V4.1-Flash' };
  const neon = { provider: pin.provider, model: 'Gemini 4 Neon' };
  const profiles = { p: { roles: { fixer: { ...pin } } } };
  const ctx = { get(key) {
    if (key === 'omdsProfiles') return { read: id => profiles[id] };
    if (key === 'subagents') return { getProvider: () => ({ capabilities: { agentOptions: true } }) };
    if (key === 'llm') return { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }] } }) };
  } };
  bindProfileContext(ctx, 'p');
  const live = liveRoleDefaults(resolveRole({ definition: { roleId: 'fixer' }, provider: 'spawn' }, ctx), ctx);
  let policy = [];
  const exec = { agent: { model: { select() {} }, options: neon, session: {
    snapshotEvents: from => { assert.equal(from, 0); return policy; }, requestHeader: () => ({ config: neon }),
  } } };
  let calls = 0;
  const tool = { parameters: {}, async execute(args) {
    calls++; assert.deepEqual(args, {}); await Promise.resolve(); return live.stock.agentOptions;
  } };
  await assert.rejects(live.execute(tool, {}, exec), /not allowed/);
  policy = [{ type: 'subagent/model-selection-policy', data: { allowedModels: [neon] } },
    { type: 'subagent/model-selection-policy', data: { allowedModels: [pin] } }];
  await assert.rejects(live.execute(tool, {}, exec), /not allowed/);
  policy.shift();
  await assert.rejects(live.execute(tool, pin, exec), /disabled/);
  assert.equal(calls, 0);
  const pinned = live.execute(tool, {}, exec);
  profiles.p.roles.fixer = { effort: 'none' };
  const inherit = live.execute(tool, {}, exec);
  profiles.p.roles.fixer = { effort: 'high' };
  const effort = live.execute(tool, {}, exec);
  profiles.p.roles.fixer = { effort: 'unavailable' };
  assert.deepEqual(await Promise.all([pinned, inherit, effort, live.execute(tool, {}, exec)]),
    [pin, undefined, { reasoningEffort: 'high' }, undefined]);
  profiles.p.roles.fixer = { ...pin };
  assert.deepEqual(await live.execute(tool, {}, exec), pin);
});

test('modern child preserves prepared effort on continuation after a settings edit', async () => {
  const agent = { ...child('oracle'), model: { select() { assert.fail('too late to select'); } } };
  const resolved = { provider: BASE, model: PRO, reasoningEffort: 'low' };
  const { result } = await run({ profiles: profile({ provider: BASE, model: PRO, effort: 'high', temperature: 0.4 }), agent, resolved });
  assert.deepEqual(result, { ...resolved, temperature: 0.4 });
});
