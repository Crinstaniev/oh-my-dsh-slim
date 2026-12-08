// Plan-local scheduling only. Scopes are declarations, NOT a sandbox. The host
// adapter owns authorization, child isolation, route limits and cancellation.
import { decideTier, TIERS } from './routing.js';

const MAX_TASKS = 32;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function strings(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || !value.every(nonempty)) {
    throw new Error('Invalid ' + name + ': expected a bounded array of strings');
  }
  return [...new Set(value)];
}

// A prefix names a file or directory. Reject ambiguous globs and traversal
// rather than silently interpreting them as narrower scopes than intended.
function scope(path) {
  if (/^(?:\/|[A-Za-z]:)|[\\*?\[\]{}\x00-\x1f]/.test(path) || path.split('/').includes('..')) {
    throw new Error('Invalid workspace-relative scope: ' + path);
  }
  return path.split('/').filter(part => part && part !== '.').join('/') || '.';
}

function plan(input) {
  if (!Array.isArray(input) || !input.length || input.length > MAX_TASKS) throw new Error('Expected 1..32 tasks');
  const tasks = input.map(raw => {
    if (!raw || !nonempty(raw.id) || !ID.test(raw.id)) throw new Error('Invalid task id');
    for (const key of ['role', 'goal', 'acceptance']) {
      if (!nonempty(raw[key])) throw new Error(raw.id + ': missing ' + key);
    }
    for (const key of ['validation', 'category']) {
      if (raw[key] !== undefined && !nonempty(raw[key])) throw new Error(raw.id + ': invalid ' + key);
    }
    if (raw.tier !== undefined && !TIERS.includes(raw.tier)) throw new Error(raw.id + ': invalid tier');
    if (raw.bounded !== undefined && typeof raw.bounded !== 'boolean') throw new Error(raw.id + ': invalid bounded flag');
    const risk = raw.risk === undefined ? 'medium' : raw.risk;
    if (!['low', 'medium', 'high'].includes(risk)) throw new Error(raw.id + ': invalid risk');
    const writeScope = strings(raw.writeScope, 'writeScope').map(scope);
    if (['fixer', 'designer'].includes(raw.role) && !writeScope.length) throw new Error(raw.id + ': writer requires writeScope');
    return { ...raw, risk, writeScope, readScope: strings(raw.readScope, 'readScope').map(scope),
      dependencies: strings(raw.dependencies, 'dependencies'), contextRefs: strings(raw.contextRefs, 'contextRefs') };
  });
  const byId = new Map(tasks.map(t => [t.id, t]));
  if (byId.size !== tasks.length) throw new Error('Duplicate task id');
  const done = new Set(), active = new Set();
  function visit(id) {
    if (done.has(id)) return;
    if (active.has(id)) throw new Error('Cyclic dependency: ' + id);
    if (!byId.has(id)) throw new Error('Unknown dependency: ' + id);
    active.add(id);
    byId.get(id).dependencies.forEach(visit);
    active.delete(id);
    done.add(id);
  }
  tasks.forEach(t => visit(t.id));
  return tasks;
}

function covers(a, b) {
  // Conservative on case-sensitive hosts; avoids races on case-folded volumes.
  a = a.normalize('NFC').toLowerCase();
  b = b.normalize('NFC').toLowerCase();
  return a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}
function conflicts(a, b) {
  function touches(t) {
    return t.readScope.length || t.writeScope.length ? [...t.readScope, ...t.writeScope] : ['.'];
  }
  return a.writeScope.some(w => touches(b).some(p => covers(w, p))) ||
    b.writeScope.some(w => touches(a).some(p => covers(w, p)));
}

// run must resolve only after the child settles, not at dispatch. It returns
// terminal result text. verify is a separate authority, never worker testimony.
async function perform(initial, adapter, prior, signal, retryCapability) {
  let task = initial, previousResult, retryReason, tierReason;
  // No initial preference is inferred here. Only qualified transitions override
  // the adapter's configured mode; resolveRoute still controls admissible routes.
  function transition(evidence) {
    const choice = decideTier(undefined, { tier: task.tier ?? 'Balanced', ...evidence });
    tierReason = choice.reason;
    task = { ...task, tier: choice.tier };
  }
  const { id } = initial;
  const dependencies = Object.fromEntries(initial.dependencies.map(key => [key, prior.get(key).result]));
  const cancelled = () => ({ id, status: 'cancelled', reason: 'Plan cancelled' });
  if (task.bounded === true && !task.tier && task.risk === 'low' && task.dependencies.length &&
      task.dependencies.every(key => prior.get(key).verified)) transition({ bounded: true, verified: true });
  for (let attempt = 1; ; attempt++) {
    const context = { signal, dependencies, attempt, previousResult, retryReason, tierReason };
    let result;
    try {
      if (signal?.aborted) return cancelled();
      const verify = task.risk === 'high' || task.writeScope.length > 0 || nonempty(task.validation) || attempt > 1;
      if (verify && typeof adapter.verify !== 'function') throw new Error('Independent verification unavailable');
      result = await adapter.run(task, context);
      if (signal?.aborted) return cancelled();
      if (!nonempty(result)) throw new Error('Missing terminal result');
      if (verify && await adapter.verify(task, result, context) !== true) throw new Error('Acceptance not verified');
      if (signal?.aborted) return cancelled();
      return { id, status: 'completed', result, verified: verify, attempts: attempt };
    } catch (error) {
      if (signal?.aborted) return cancelled();
      const reason = error instanceof Error ? error.message : 'Task failed';
      // No replay for ambiguous failures or possible writes. Only a trusted
      // adapter may attest a capability failure and a replay-safe child.
      let safeToReplay = false;
      if (attempt === 1 && retryCapability === true && task.tier !== 'Frontier' && !task.writeScope.length &&
          error?.failureKind === 'capability') {
        // A failed capability lookup denies replay without abandoning siblings.
        try { safeToReplay = adapter.canRetry?.(task) === true; } catch { /* denied */ }
      }
      if (safeToReplay) {
        previousResult = result;
        retryReason = reason;
        transition({ failureKind: 'capability', failures: 1 });
        continue;
      }
      return { id, status: 'failed', reason, attempts: attempt };
    }
  }
}

/** Execute independent compatible tasks together; report in submission order.
 * onBatch receives one array per settled wave (including skipped tasks), not
 * one parent wake per child. The host may instead consume just the final report.
 */
export async function executeBatch(input, adapter, { signal, maxConcurrency = 2, onBatch, retryCapability = false } = {}) {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 8) throw new Error('Expected concurrency 1..8');
  if (typeof adapter?.run !== 'function') throw new Error('Missing executor');
  const tasks = plan(input), settled = new Map();
  // Prefer tasks that unblock longer dependency chains. This is a unit-work
  // heuristic, not an estimate of the measured critical path. Stable ties
  // preserve submission order. The graph was validated above (<=32 nodes).
  const depths = new Map();
  function remaining(id) {
    if (!depths.has(id)) depths.set(id, 1 + Math.max(0, ...tasks.filter(t => t.dependencies.includes(id)).map(t => remaining(t.id))));
    return depths.get(id);
  }
  const priority = [...tasks].sort((a,b) => remaining(b.id) - remaining(a.id));
  let batches = 0;
  while (settled.size < tasks.length) {
    const wave = [], skipped = [];
    for (const t of priority) {
      if (settled.has(t.id)) continue;
      const blocker = t.dependencies.find(id => settled.has(id) && settled.get(id).status !== 'completed');
      if (signal?.aborted) skipped.push({ id: t.id, status: 'cancelled', reason: 'Plan cancelled' });
      else if (blocker) skipped.push({ id: t.id, status: 'blocked', reason: 'Dependency did not complete: ' + blocker });
      else if (wave.length < maxConcurrency && t.dependencies.every(id => settled.has(id)) && !wave.some(other => conflicts(other, t))) wave.push(t);
    }
    const batch = [...skipped, ...await Promise.all(wave.map(t => perform(t, adapter, settled, signal, retryCapability)))];
    for (const row of batch) settled.set(row.id, Object.freeze(row));
    batches++;
    await onBatch?.(batch);
  }
  return { tasks: tasks.map(t => settled.get(t.id)), batches };
}
