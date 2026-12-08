// An activation owns its route. Labels identify a routed child on cold resume,
// but never grant permissions: only this process's reservation authorizes it.
const active = new Map();
const marker = ' · slim-plan:';
export function reserveBinding(childId, parentId, role, route, writes) {
  const binding = { parentId, role, route, writes, composed: false };
  active.set(childId, binding);
  return { label: role + marker + childId, release: () => active.delete(childId), binding };
}
export function routedBinding(agent) {
  const live = active.get(agent?.id);
  const session = agent?.session;
  const events = session?.ownEvents?.() ?? session?.snapshotEvents?.(session.inheritedEventCount ?? 0) ?? session?.events ?? [];
  const label = events.find(e => e.type === 'subagent/descriptor')?.data?.label;
  if (!live && !(typeof label === 'string' && label.includes(marker))) return;
  if (!live || session?.header?.parentSession !== live.parentId || label !== live.role + marker + agent.id)
    throw new Error('Routed child has no matching live activation; start a new plan task');
  return live;
}
export function routedFilter(binding, base) {
  const ceiling = ['read','glob','grep', ...(binding.role === 'observer' ? ['read_image'] : []),
    ...(binding.role === 'librarian' ? ['web_search','web_fetch'] : []),
    ...(binding.writes ? ['write','edit','bash'] : [])];
  return { allow: ceiling.filter(tool => (!base?.allow || base.allow.includes(tool)) && !base?.deny?.includes(tool)) };
}
export function boundRequest(binding, resolved) {
  if (!binding.composed) throw new Error('Routed permissions were not installed');
  const {provider, model, effort, temperature, maxTokens} = binding.route;
  if (resolved?.provider !== provider || resolved?.model !== model) throw new Error('Routed child model mismatch');
  const next = { ...resolved };
  for (const [key,value] of Object.entries({reasoningEffort:effort, temperature, maxTokens})) {
    if (value === undefined) delete next[key]; else next[key] = value;
  }
  return next;
}
