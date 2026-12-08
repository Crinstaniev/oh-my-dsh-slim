// The companion (not each Session/preset) owns exactly one collection scope.
import { isAbsolute, join } from 'node:path';
import { createUsageSupervisor } from './usage-supervisor.js';

const NS = 'oh-my-dsh-slim';
export function wireUsageCollection(ctx) {
  let inspect = () => ({status:'off'});
  ctx.inject(['settings','configEditor','profileContext'], child => {
    let live = true, pending = false, manager, unavailable = false;
    const inspectHere = () => unavailable ? {status:'error',reason:'storage-unavailable'} : manager?.status() ?? {status:'off'};
    inspect = inspectHere;
    const refresh = async () => {
      if (!live) return;
      let enabled = false;
      try { enabled = child.settings.describe().find(r => r.ns === NS)?.value?.usageCollection === true; }
      catch { /* missing settings must never grant consent */ }
      unavailable = false;
      if (enabled && !manager) {
        const roots = child.configEditor.entries().filter(e => e.options.name === '@deepseek-ai/dsh-session-persistence-jsonl' && e.fiber?.state === 2)
          .map(e => e.fiber.effectiveConfig?.root);
        const profileDir = child.profileContext.dir;
        if (roots.length !== 1 || typeof roots[0] !== 'string' || !isAbsolute(roots[0]) || !profileDir || !isAbsolute(profileDir)) {
          unavailable = true;
          return;
        }
        manager = createUsageSupervisor({sourceDir:roots[0],stateDir:join(profileDir,'omds-usage'),onWarning:() => child.logger?.warn?.('oh-my-dsh-slim: local usage collector unavailable; check the settings card')});
      }
      await manager?.setEnabled(enabled);
    };
    // describe() can itself emit invalidations. Observe the committed value on
    // the next microtask, rather than reading recursively inside the event.
    const schedule = () => {
      if (!live || pending) return;
      pending = true;
      queueMicrotask(() => { pending=false; refresh().catch(() => {unavailable=true; void manager?.setEnabled(false);}); });
    };
    child.on('settings/document-updated', ns => { if (ns === NS) schedule(); });
    child.effect(() => {
      Promise.resolve(child.root?.loader?.await?.()).then(schedule, schedule);
      return async () => { live=false; if (inspect === inspectHere) inspect=() => ({status:'off'}); await manager?.dispose(); };
    });
  });
  return () => inspect();
}
