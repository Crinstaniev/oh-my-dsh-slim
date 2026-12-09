// role-composition.js — apply a role's persona and tool surface to its child.
//
// DSH 0.2.1 removed `persona`/`toolFilter` from the subagent tool config and
// rejected both outright: a child's composition is a preset now, and the tool
// may only name one. This module replays the two calls the host itself used to
// make for us (0.2.0 `applyChildComposition`, 0.2.1 `applyChildOverrides`), on
// the child's own scope, at `agent/created`:
//
//   agent.ctx.systemPrompt.section({ name: 'deployment:persona-prefix',
//                                     order: getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') })
//   agent.ctx.tools.restrict(filter)
//
// Identity comes from `subagent/descriptor.label` (written inside the host's
// setup(), before `agent/created`). The role tool wrapper prefixes the label
// with "<roleId> · ", so the same read works for a live child and for a cold
// resume after a restart. A 0.6.3-created child carries the persona marker
// instead; roleIdFromEvents() keeps that as a fallback.
//
// Failure policy (review G2): a missing/duplicate persona section is cosmetic
// and fails open; a failed `restrict` is a permission boundary and fails
// closed — the host's creation announcement rejects, so the delegation fails
// instead of leaving an unconstrained oracle/explorer running.

import { claimSkillChild, isSkillChild } from './skill-exec.js';
import { installRelayChild, isRelayChild, markRelayConfined, consumeInternalRelayCall, RELAY_NATIVE_TOOL } from './relay-exec.js';
import { TASK_ROLE_IDS } from './role-ids.js';
import { routedBinding, routedFilter } from './routed-binding.js';
import { hostImport } from './bridge.js';
import { loadConfig, bindProfileContext } from './config.js';
import { ROLE_PERSONAS } from './preset.js';
import {
  ROLE_TABLE, TASK_ONLY_TOOLS, composeRolePersona, effectiveRoleFilter, fitFilterToKnown, isSubagent, roleIdForAgent,
} from './roles.js';

export const name = 'omds-role-composition';
export const inject = ['loader'];

/** Roles whose composition has already been installed on this exact agent. */
const applied = new WeakSet();

/**
 * The section/tool-filter a role's child should receive, derived from the same
 * user configuration `resolveRole()` uses. Kept as a thin wrapper around
 * `effectiveRoleFilter` so both paths can never disagree on the boundary.
 * @param roleId - the role id whose child is being composed.
 * @param roleConfig - one role entry from the merged configuration.
 * @param definition - the row's `definition` block, when available.
 * @returns a tool filter, or undefined when the role is unrestricted.
 */
export function roleFilter(roleId, roleConfig = {}, definition = {}) {
  return effectiveRoleFilter(roleId, roleConfig, definition);
}

/**
 * Install a role composition on one child. Exported for the smoke harness.
 * @param agent - the child agent (a non-subagent is ignored).
 * @param ctx - a context in the preset composition (for configuration/logging).
 * @param scopeOf - the host's scope helper.
 * @returns 'ok', 'skipped', or throws when `restrict` is unavailable/fails.
 */
export async function composeChild(agent, ctx, scopeOf) {
  if (!isSubagent(agent) || applied.has(agent)) return 'skipped';
  const roleId = roleIdForAgent(agent);
  // Check reservations/markers BEFORE the roster. Old labels and a live
  // reservation with a missing/altered label must not fall through as an
  // unknown or ordinary child and inherit the parent's tools.
  const skill = isSkillChild(agent), relay = isRelayChild(agent);
  if (!skill && !relay && !ROLE_TABLE[roleId]) return 'skipped';
  if (skill && relay) throw new Error('Ambiguous bounded role task');
  const preset = loadConfig(ctx);
  const roleConfig = preset.roles[roleId] ?? {};
  // `enabled` gates whether the delegation TOOL is mounted, not what an
  // already-mounted tool may create. A session that still holds a tool from an
  // older generation (the user disabled the role mid-session) must not produce
  // an unconstrained child: skipping here was a fail-open permission hole.

  const section = composeRolePersona(roleId, ROLE_PERSONAS[roleId], roleConfig.personaAppend, undefined);
  try {
    agent.ctx.systemPrompt.section({
      name: 'deployment:persona-prefix',
      order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      // The composed persona is literal text (user personaAppend included);
      // interpolating it would make an unknown {{var}} abort the child turn on
      // a strict-interpolation host.
      interpolate: false,
      text: section,
    });
  } catch (error) {
    // Cosmetic: the child keeps the inherited prompt but stays functional.
    ctx.logger?.warn?.('oh-my-dsh-slim: role "%s": persona section failed: %s', roleId, String(error?.message ?? error));
  }

  if (skill) {
    const binding = claimSkillChild(agent);
    if (roleId !== binding.roleId) throw new Error('Bound skill role mismatch');
    const { installSkillChild } = await import('./skill-child.js');
    await installSkillChild(agent, ctx, scopeOf, binding);
    applied.add(agent);
    return 'ok';
  }
  if (relay) {
    const definition = installRelayChild(agent, ctx, scopeOf);
    if (roleId !== 'fixer') throw new Error('Bound relay role mismatch');
    const { NativeToolExecutor } = await hostImport(ctx, '@deepseek-ai/dsh-tool-executor-native');
    const tools = agent.ctx.get('tools');
    // The child needs the native relay tool resolvable so its wrapper can dispatch
    // through it. The model still cannot reach it: the guard below admits one
    // native call only for a call id this module issued and consumed.
    tools.restrict({ allow: [RELAY_NATIVE_TOOL] }); // own-scope tools (including the wrapper) are exempt
    confineRelayExecutor(agent, scopeOf(agent.ctx), tools, definition, new NativeToolExecutor(agent.ctx));
    markRelayConfined(agent);
    applied.add(agent);
    return 'ok';
  }
  const binding = routedBinding(agent);
  const base = roleFilter(roleId, roleConfig);
  const filter = binding ? routedFilter(binding, base) : base;
  if (filter === undefined) { applied.add(agent); return 'ok'; }
  const tools = agent.ctx.get?.('tools') ?? agent.ctx.tools;
  const known = tools?.view?.(scopeOf(agent.ctx))?.restrictableNames;
  // No catch: this is the role's permission boundary. A host that cannot
  // enforce it must fail the delegation, not run the child unconstrained.
  tools.restrict(fitFilterToKnown(filter, known));
  if (TASK_ROLE_IDS.includes(roleId)) {
    // Own-scope registrations bypass restrict(). Even a late native relay
    // or skill tool may not turn a plain role prompt into a bounded task.
    if (typeof tools.guard === 'function') tools.guard(exec => TASK_ONLY_TOOLS.includes(exec.name) ? 'Ordinary role cannot execute a bounded task tool' : undefined);
    else if (TASK_ONLY_TOOLS.some(n=>tools.get?.(n,scopeOf(agent.ctx)))) throw new Error('Host cannot guard scoped bounded task tools');
  }
  applied.add(agent);
  if (binding) { binding.composed = true; binding.session = agent.session; }
  return 'ok';
}

/** Local registrations bypass restrict(), and inherited PTC permits general JS.
 * Select native dispatch on this child only. Guard even unadvertised calls and
 * a late scope-local replacement of the tool bearing the granted name. */
export function confineRelayExecutor(agent, scope, tools, definition, native) {
  if (!scope || definition?.name !== 'slim_relay_exec' || tools.get(definition.name, scope) !== definition) {
    throw new Error('Missing scoped relay wrapper; refusing unconstrained child');
  }
  // The model may name only the wrapper. The wrapper itself dispatches one
  // native relay call per operation, identified by a call id this module issued
  // and consumed here: a model-authored native call cannot pass the guard.
  tools.guard(exec => {
    if (exec.agent !== agent) return 'Relay child may call only its bound relay wrapper';
    if (exec.name === definition.name && tools.get(exec.name, scope, exec.toolSet) === definition) return undefined;
    if (exec.name === RELAY_NATIVE_TOOL && consumeInternalRelayCall(exec.callId, agent.session?.id)) return undefined;
    return 'Relay child may call only its bound relay wrapper';
  });
  tools.setExecutor({
    describe: visible => native.describe(visible.filter(tool => tool === definition)),
    execute: input => native.execute(input),
  });
}

/** Cordis entry point: one listener per preset composition. */
export async function apply(ctx, config = {}) {
  bindProfileContext(ctx, config.profileId);
  const scope = await hostImport(ctx, '@deepseek-ai/dsh-scope');
  // Return the promise: the host announces `agent/created` through a serial
  // dispatch, and a rejected restrict must reject that announcement so the
  // delegation fails (fail closed). Only the persona section fails open, and
  // that catch lives inside composeChild().
  const owner = scope.scopeOf(ctx);
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
    if (owner !== undefined && !scope.scopeChainOf(scope.scopeOf(agent.ctx)).includes(owner)) return;
    return composeChild(agent, ctx, scope.scopeOf);
  }),
    'oh-my-dsh-slim: role composition');
}
