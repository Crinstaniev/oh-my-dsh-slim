// Pure policy: configuration is not a source of provider authorization. The
// runtime supplies a fresh, already-authorized catalog at each dispatch.
import { ROLE_IDS } from './role-ids.js';

export const TIERS = Object.freeze(['Economy', 'Balanced', 'Frontier']);

function requireValue(condition, path, message) {
  if (!condition) throw new TypeError('routing.' + path + ': ' + message);
}
function object(value, path, fields) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), path, 'expected an object');
  if (fields) for (const key of Object.keys(value)) requireValue(fields.includes(key), path + '.' + key, 'unknown field');
}
function entries(map, path) {
  object(map, path);
  const rows = Object.entries(map);
  requireValue(rows.length > 0, path, 'must not be empty');
  for (const [id] of rows) requireValue(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) && !(id in Object.prototype), path, 'invalid identifier: ' + id);
  return rows;
}
function reference(value, path, map) {
  requireValue(typeof value === 'string' && Object.hasOwn(map, value), path, 'unknown reference: ' + value);
}
function references(array, path, map) {
  requireValue(Array.isArray(array) && new Set(array).size === array.length, path, 'expected an array of distinct identifiers');
  for (const value of array) reference(value, path, map);
}
function routeProfile(p, path) {
  object(p, path, ['provider', 'model', 'effort', 'tier', 'temperature', 'maxTokens', 'prices', 'tps', 'concurrency']);
  for (const field of ['provider', 'model']) {
    const id = p[field];
    requireValue(typeof id === 'string' && id.length > 0 && id.length <= 256 && !/\s|[\x00-\x1f\x7f]/.test(id), path + '.' + field, 'expected exact provider/model identifier');
  }
  requireValue(TIERS.includes(p.tier), path + '.tier', 'unknown tier');
  if (p.effort !== undefined) requireValue(typeof p.effort === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(p.effort), path + '.effort', 'invalid effort identifier');
  if (p.temperature !== undefined) requireValue(Number.isFinite(p.temperature) && p.temperature >= 0 && p.temperature <= 2, path + '.temperature', 'expected number between 0 and 2');
  for (const field of ['maxTokens', 'concurrency']) if (p[field] !== undefined) requireValue(Number.isSafeInteger(p[field]) && p[field] > 0, path + '.' + field, 'expected positive integer');
  if (p.tps !== undefined) requireValue(Number.isFinite(p.tps) && p.tps > 0, path + '.tps', 'expected positive tokens per second');
  if (p.prices !== undefined) {
    object(p.prices, path + '.prices', ['input', 'output', 'cacheRead', 'cacheWrite']);
    for (const field of ['cacheRead','cacheWrite']) if (p.prices[field] !== undefined) requireValue(Number.isFinite(p.prices[field]) && p.prices[field] >= 0, path + '.prices.' + field, 'expected nonnegative cache price per million tokens');
    for (const field of ['input', 'output']) requireValue(Number.isFinite(p.prices[field]) && p.prices[field] >= 0, path + '.prices.' + field, 'expected nonnegative price per million tokens');
  }
}

/** Validate references even in a staged, disabled policy. Absence preserves legacy behavior. */
export function validateRouting(routing) {
  if (routing === undefined) return;
  object(routing, 'config', ['enabled', 'mode', 'profiles', 'categories', 'roles', 'maxConcurrency']);
  if (routing.maxConcurrency !== undefined) requireValue(Number.isInteger(routing.maxConcurrency) && routing.maxConcurrency >= 1 && routing.maxConcurrency <= 8, 'maxConcurrency', 'expected integer between 1 and 8');
  requireValue(typeof routing.enabled === 'boolean', 'enabled', 'expected boolean');
  if (!routing.enabled && Object.keys(routing).length === 1) return;
  requireValue(TIERS.includes(routing.mode), 'mode', 'unknown policy mode');
  for (const [id, profile] of entries(routing.profiles, 'profiles')) routeProfile(profile, 'profiles.' + id);
  for (const [id, category] of entries(routing.categories, 'categories')) {
    const path = 'categories.' + id;
    object(category, path, [...TIERS, 'fallback', 'prefer']);
    if (category.prefer !== undefined) requireValue(['cost', 'speed'].includes(category.prefer), path + '.prefer', 'expected cost or speed');
    for (const tier of TIERS) reference(category[tier], path + '.' + tier, routing.profiles);
    if (category.fallback !== undefined) references(category.fallback, path + '.fallback', routing.profiles);
  }
  for (const [id, role] of entries(routing.roles, 'roles')) {
    const path = 'roles.' + id;
    requireValue(!['relay','skill-executor'].includes(id), path, id + ' requires its dedicated parent-authorized tool');
    requireValue(ROLE_IDS.includes(id) && id !== 'observer', path, 'unknown or force-disabled role');
    object(role, path, ['defaultCategory', 'allowedCategories']);
    references(role.allowedCategories, path + '.allowedCategories', routing.categories);
    requireValue(role.allowedCategories.includes(role.defaultCategory), path + '.defaultCategory', 'must be one of the allowed categories');
  }
}

/** Resolve a validated routing document against caller-authorized rows.
 * tier selects a category's mode mapping; minTier constrains the actual profile
 * tier (including fallback). Never infer a provider from a model name.
 */
export function resolveRoute(routing, { role, category, tier = routing?.mode, minTier = 'Economy', available } = {}) {
  const fail = reason => ({ ok: false, reason });
  if (routing?.enabled !== true) return fail('routing-disabled');
  if (['relay','skill-executor'].includes(role) || typeof role !== 'string' || !Object.hasOwn(routing.roles, role)) return fail('unknown-role');
  if (!TIERS.includes(tier) || !TIERS.includes(minTier)) return fail('unknown-tier');
  const policy = routing.roles[role];
  if (category === undefined) category = policy.defaultCategory;
  if (!policy.allowedCategories.includes(category)) return fail('category-not-allowed');
  if (!Array.isArray(available) || !available.length) return fail('no-authorized-models');
  const targets = routing.categories[category];
  const primary = targets[tier];
  const candidates = [...new Set([primary, ...(targets.fallback ?? [])])];
  // Preference is opt-in and never widens the set of authorized models or
  // outranks the primary's capability tier. Ties preserve declared ordering.
  const score = id => {
    const p = routing.profiles[id];
    if (targets.prefer === 'speed') return p.tps === undefined ? Infinity : -p.tps;
    // Unit workload: equal counts of input and output tokens; not a bill estimate.
    return p.prices === undefined ? Infinity : p.prices.input + p.prices.output;
  };
  if (targets.prefer) {
    const sameTier = id => routing.profiles[id].tier === routing.profiles[primary].tier;
    candidates.sort((a, b) => {
      const aPeer = sameTier(a), bPeer = sameTier(b);
      if (aPeer !== bPeer) return aPeer ? -1 : 1;
      if (!aPeer || score(a) === score(b)) return 0;
      return score(a) < score(b) ? -1 : 1;
    });
  }
  for (const profileId of candidates) {
    const route = routing.profiles[profileId];
    if (TIERS.indexOf(route.tier) < TIERS.indexOf(minTier)) continue;
    if (available.some(m => m?.provider === route.provider && m.model === route.model &&
        (route.effort === undefined || (Array.isArray(m.efforts) && m.efforts.includes(route.effort))))) {
      const reason = profileId === primary ? 'primary'
        : candidates.indexOf(profileId) < candidates.indexOf(primary) ? 'prefer-' + targets.prefer : 'explicit-fallback';
      return { ok: true, profileId, route, tier: route.tier, category, reason };
    }
  }
  return fail('configured-routes-unavailable');
}

/** Decide the next task's policy tier. Negative evidence wins over bounded/verified signals. */
export function decideTier(routing, { tier = routing?.mode, failures = 0, failureKind, ambiguous, highRisk, reviewFailed, bounded, verified } = {}) {
  requireValue(TIERS.includes(tier), 'tier', 'unknown tier');
  requireValue(Number.isSafeInteger(failures) && failures >= 0, 'failures', 'expected nonnegative integer');
  if (failureKind !== undefined && failureKind !== 'capability') return { tier, reason: 'non-capability-failure' };
  if (highRisk === true) return { tier: 'Frontier', reason: 'high-risk' };
  if (failureKind === 'capability') {
    if (failures >= 2) return { tier: 'Frontier', reason: 'repeated-failure' };
    if (reviewFailed === true || failures > 0) return { tier: 'Frontier', reason: reviewFailed === true ? 'review-failed' : 'failed-attempt' };
  }
  if (failures > 0 || reviewFailed === true || ambiguous === true) return { tier, reason: 'insufficient-evidence' };
  if (bounded === true && verified === true) return { tier: 'Economy', reason: 'bounded-verified' };
  return { tier, reason: 'unchanged' };
}
