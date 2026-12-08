// Ordinary children get their route before activation. The request hook may
// adjust controls on that prepared route, but must never change its identity.

import { loadConfig, bindProfileContext, ROLE_IDS } from './config.js';
import { isSubagent, roleIdForAgent } from './roles.js';
import { routedBinding, boundRequest } from './routed-binding.js';
import { hostImport } from './bridge.js';

/** Cordis plugin name. */
export const name = 'omds-subagent-roles';
/** `llm` is optional on purpose: without it the row still applies temperature
 * and keeps each role's configured effort, it just cannot verify the effort
 * against the model's declared list before the host does. */
export const inject = ['llm', 'loader'];

/** The orchestrator's own temperature, applied when the host resolved none. */
const ORCHESTRATOR_TEMPERATURE = 0.1;


/** Effort fallbacks already reported, so a live model switch warns once per
 * (role, route, effort) instead of on every child request. */
const effortWarnings = new Set();

/** Unavailable-route warnings already reported, one per (role, route). */
const routeWarnings = new Set();

function text(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The configured facts for one role, or undefined for the orchestrator or an
 * unknown role.
 * @param agent - a live agent from the agent/request payload.
 */
function roleFacts(ctx, agent) {
  const roleId = roleIdForAgent(agent);
  if (!ROLE_IDS.includes(roleId)) return undefined;
  const config = loadConfig(ctx);
  return { roleId, configured: config.roles[roleId], source: config.source };
}

/**
 * Report a configured effort the target model does not offer, once per
 * (role, route, effort, fallback).
 *
 * This is a degradation, not a failure: the request runs on the session's own
 * effort when that model declares it, and on the model default otherwise,
 * instead of being rejected at dispatch. It fires for configuration the card
 * could not gate — an inherited route whose session model changed, an old
 * profile saved before the model-scoped dropdown existed, a hand-edited
 * document, or a model whose declaration changed — so the warning is the only
 * trace outside the settings card.
 */
function warnEffortFallback(ctx, facts, target, effort, declared, fallback) {
  const key = facts.roleId + '|' + target.provider + '|' + target.model + '|' + effort + '|' + (fallback ?? '');
  if (effortWarnings.has(key)) return;
  effortWarnings.add(key);
  ctx.logger?.warn?.(
    'oh-my-dsh-slim: role "' + facts.roleId + '" effort "' + effort + '" is not offered by "' +
    target.provider + '/' + target.model + '"; ' +
    (fallback === undefined
      ? 'using the model default.'
      : 'using the session effort "' + fallback + '".') +
    (declared.length > 0 ? ' Declared: ' + declared.join(', ') + '.' : ' The model declares no reasoning efforts.'),
  );
}

/**
 * The route the delegating session is running right now, or undefined.
 *
 * A child session persists its `parentSession` in the header, and the parent
 * agent keeps its latest request header — the same source the host reads when
 * it resolves a child at spawn (`parentAgentOptionsForDelegation`). Re-reading
 * it per request is what makes "follow the session model" survive a main-model
 * switch: only copy controls when the parent still uses the prepared route.
 */
function parentRoute(ctx, agent) {
  const parentId = agent?.session?.header?.parentSession;
  if (!text(parentId)) return undefined;
  let agents;
  try { agents = ctx.get('agents'); } catch { return undefined; }
  try {
    const parent = typeof agents?.get === 'function' ? agents.get(parentId) : undefined;
    const config = parent?.session?.requestHeader?.()?.config;
    if (!text(config?.provider) || !text(config?.model)) return undefined;
    return config;
  } catch {
    // A disposed or half-torn-down parent must not break the child's request:
    // falling back to the resolved route is the pre-existing behaviour.
    return undefined;
  }
}

/** Model metadata for the route a role is configured to use. Metadata lookup is
 * advisory (as upstream): a transient or unknown failure must not break a
 * request that could still run on the route the host already resolved, so the
 * failure is reported and the caller keeps the current route. */
async function resolveRoute(ctx, target, facts, silent = false) {
  // A fixture without a resolved provider/model has nothing to look up; the
  // caller keeps the route it already has instead of issuing a dead request.
  if (!text(target?.provider) || !text(target?.model)) return undefined;
  let llm;
  try { llm = ctx.get('llm'); } catch { return undefined; }
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return undefined;
  try {
    return await llm.resolveModelInfo(target.provider, target.model, undefined);
  } catch (error) {
    const key = facts.roleId + '|' + target.provider + '|' + target.model;
    if (!silent && !routeWarnings.has(key)) {
      routeWarnings.add(key);
      ctx.logger?.warn?.(
        'oh-my-dsh-slim: role "' + facts.roleId + '": metadata is unavailable; keeping the current route (' +
        target.provider + '/' + target.model + ').' +
        (text(error?.message) ? ' (' + error.message + ')' : ''),
      );
    }
    return undefined;
  }
}

/** The effort ids a model declares, or undefined when it declares none. */
function declaredEfforts(info) {
  const efforts = info?.reasoning?.efforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
  return efforts.map((entry) => String(entry?.id));
}

async function requestConfig(ctx, payload, resolved) {
  const child = isSubagent(payload?.agent);
  if (!child) {
    if (resolved?.temperature === undefined) return { ...resolved, temperature: ORCHESTRATOR_TEMPERATURE };
    return undefined;
  }
  const binding = routedBinding(payload.agent);
  if (binding) return boundRequest(binding, resolved);
  const facts = roleFacts(ctx, payload.agent);
  const configured = facts?.configured;
  // Modern DSH freezes effort along with the pair when preparing a step.
  const fixedSelection = typeof payload.agent.model?.select === 'function';
  if (configured === undefined) {
    const patch = {};
    if (!fixedSelection && resolved?.reasoningEffort === undefined) patch.reasoningEffort = 'high';
    if (resolved?.temperature === undefined) patch.temperature = 0.1;
    return Object.keys(patch).length === 0 ? undefined : { ...resolved, ...patch };
  }

  const following = !(text(configured.provider) && text(configured.model));
  if (!following && (configured.provider !== resolved?.provider || configured.model !== resolved?.model)) {
    throw new Error('oh-my-dsh-slim: role "' + facts.roleId + '" requires ' + configured.provider + '/' +
      configured.model + '; the child prepared ' + resolved?.provider + '/' + resolved?.model + '. Start a fresh role delegation.');
  }
  const parent = parentRoute(ctx, payload.agent);
  const onSessionRoute = parent !== undefined && resolved?.provider === parent.provider && resolved?.model === parent.model;
  const effort = configured.effort;
  const effortRequested = !fixedSelection && text(effort) && effort !== 'none';
  const roleCap = !following && typeof configured.maxTokens === 'number' ? configured.maxTokens : undefined;
  const effortInfo = effortRequested || roleCap !== undefined ? await resolveRoute(ctx, resolved, facts, !effortRequested) : undefined;
  const patch = {};
  let dropEffort = false;
  let dropMaxTokens = !following && parent !== undefined && !onSessionRoute && roleCap === undefined && resolved?.maxTokens !== undefined;
  if (roleCap !== undefined) {
    const cap = Math.min(roleCap, effortInfo?.defaultMaxTokens ?? roleCap);
    if (cap !== resolved?.maxTokens) patch.maxTokens = cap;
  }

  if (effortRequested) {
    // `effortInfo === undefined` means the lookup failed: keep the saved level
    // and let the legacy host judge it. Metadata without declared efforts means the model has no effort
    // control, so no explicit level is supported.
    const declared = declaredEfforts(effortInfo);
    const supported = effortInfo === undefined ? undefined : (declared ?? []).includes(effort);
    if (supported === false) {
      // The saved level belongs to a model this route replaced, or it was
      // written outside the card (an old profile, a hand-edited document, a
      // model whose declaration changed). Prefer the level the child inherited
      // from the session: on an inherited route that is the main model's own
      // effort, so "follow the model" lands on what the session actually runs
      // with instead of an arbitrary model default. A pinned route (where the
      // inherited value IS the unsupported saved level) or a level the session
      // model also cannot use falls back to the model default. Either way the
      // request stays runnable; the card remains the visible fix point.
      const inherited = resolved?.reasoningEffort;
      const fallback = text(inherited) && inherited !== effort && (declared ?? []).includes(inherited)
        ? inherited
        : undefined;
      if (fallback === undefined) dropEffort = true;
      warnEffortFallback(ctx, facts, resolved, effort, declared ?? [], fallback);
    } else if (effort !== resolved?.reasoningEffort) {
      patch.reasoningEffort = effort;
    }
  } else if (!fixedSelection && following && onSessionRoute) {
    // No role level: inherit the session's level verbatim. The parent header
    // is what the main model actually sends, so the value is supported by
    // construction — unlike the spawn snapshot, which can belong to a model
    // the session has since replaced.
    if (text(parent.reasoningEffort)) {
      if (parent.reasoningEffort !== resolved?.reasoningEffort) patch.reasoningEffort = parent.reasoningEffort;
    } else if (resolved?.reasoningEffort !== undefined) {
      dropEffort = true;
    }
  }

  // The output cap follows the same rule: a followed session carries the
  // session's own cap (valid for the model that owns it), while a pinned route
  // keeps the role budget clamped to the target model above.
  if (following && onSessionRoute) {
    if (typeof parent.maxTokens === 'number') {
      if (parent.maxTokens !== resolved?.maxTokens) patch.maxTokens = parent.maxTokens;
    } else if (resolved?.maxTokens !== undefined) {
      dropMaxTokens = true;
    }
  }

  if (configured.temperature !== undefined && configured.temperature !== resolved?.temperature) {
    patch.temperature = configured.temperature;
  }

  if (Object.keys(patch).length === 0 && !dropEffort && !dropMaxTokens) return undefined;
  const next = { ...resolved, ...patch };
  if (dropEffort) delete next.reasoningEffort;
  if (dropMaxTokens) delete next.maxTokens;
  return next;
}

/** Apply the row: one standing listener for every role in this preset. */
export function apply(ctx, config = {}) {
  bindProfileContext(ctx, config.profileId);
  const scopeModule = ctx.loader !== undefined ? hostImport(ctx, '@deepseek-ai/dsh-scope') : undefined;
  ctx.effect(() => ctx.on('agent/request', async (payload, next) => {
    if (scopeModule) {
      const scope = await scopeModule;
      const owner = scope.scopeOf(ctx);
      if (owner === undefined || !payload?.agent?.ctx || !scope.scopeChainOf(scope.scopeOf(payload.agent.ctx)).includes(owner)) return next();
    }
    const resolved = await next();
    const nextConfig = await requestConfig(ctx, payload, resolved);
    return nextConfig === undefined ? resolved : nextConfig;
  }, { global: true }), 'omds-subagent-roles: agent/request');
}
