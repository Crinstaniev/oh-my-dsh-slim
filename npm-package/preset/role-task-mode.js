// Some providers fill every optional argument. Only the complete, inert Skill
// placeholder is absent. Partial cards, unknown keys and meaningful values
// remain subject to the normal one-mode and contract checks.
function emptySkillCard(card) {
  return card != null && typeof card === 'object' && Reflect.ownKeys(card).length === 4 &&
    ['skill','goal','acceptance'].every(key => Object.hasOwn(card,key) && card[key] === '') &&
    Object.hasOwn(card,'allowedTools') && Array.isArray(card.allowedTools) && card.allowedTools.length === 0;
}

export function roleTaskKind(args) {
  if (args && Object.hasOwn(args,'skillTask') && !emptySkillCard(args.skillTask)) return 'skillTask';
  if (args && Object.hasOwn(args,'relayTask')) return 'relayTask';
}

export function normalizeRoleCall(args, properties) {
  if (!args || typeof args !== 'object') return args;
  const result = {...args};
  if (emptySkillCard(result.skillTask)) delete result.skillTask;
  if (!roleTaskKind(result)) return result;
  for (const key of ['prompt','description','name','cwd']) {
    if (Object.hasOwn(properties,key) && result[key] === '') delete result[key];
  }
  const relay = result.relayTask;
  if (relay?.action === 'exec' && (relay.local === '' || relay.remote === '')) {
    result.relayTask = {...relay};
    for (const key of ['local','remote']) if (relay[key] === '') delete result.relayTask[key];
  }
  return result;
}
// Kept relay sessions: one scope, several turns, revocable by the parent.
export function relaySessionKind(args) {
  if (!args || typeof args !== 'object') return undefined;
  if (Object.hasOwn(args,'relayResume')) return 'relayResume';
  if (Object.hasOwn(args,'relayStatus')) return 'relayStatus';
  if (Object.hasOwn(args,'relayExtend')) return 'relayExtend';
  if (Object.hasOwn(args,'relayRevoke')) return 'relayRevoke';
}
