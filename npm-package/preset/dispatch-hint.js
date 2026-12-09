// Ordinary preset parent decision point; never steer the agent or start a turn.
import { isSubagent, ROLE_TABLE } from './roles.js';
import { TASK_ROLE_IDS } from './role-ids.js';

export const name = 'omds-dispatch-hint';
export const inject = ['systemPrompt', 'tools'];
const delegation = new Set(['subagent', 'subagent_fork', 'slim_run_plan', ...Object.values(ROLE_TABLE).map(row => row.toolName)]);
const local = TASK_ROLE_IDS.map(id => ROLE_TABLE[id].toolName);
const fresh = () => ({ calls: 0, relay: 0, delegated: false, long: false, jobs: new Set(), starts: new Map(), step: 0, shown: null });

function countCall(state, name) {
  if (delegation.has(name)) state.delegated = true;
  else if (name === 'relay_onboard') { state.relay++; state.calls++; }
  else if (name !== 'run_code') state.calls++; // transport is not another lane of work
}

export function apply(ctx) {
  // Enroll only sessions observed in THIS preset's scoped assembly. No global
  // event can enroll a foreign parent or child. Retain no arguments or outputs.
  const sessions = new WeakMap();
  ctx.on('session/event', (session, {type, data, time}) => {
    const s = sessions.get(session);
    if (!s) return;
    if (type === 'turn/end' || type === 'turn/start') { sessions.delete(session); return; }
    if (type === 'step/end') { s.step++; return; }
    if (s.delegated || (s.shown !== null && s.step !== s.shown)) return;
    switch (type) {
      case 'tool/call':
        countCall(s, data.name);
        s.starts.set(data.callId, time);
        break;
      case 'tool/result':
        if (time - s.starts.get(data.message.toolCallId) >= 30_000) s.long = true;
        s.starts.delete(data.message.toolCallId);
        break;
      case 'tool/ptc-dispatch': countCall(s, data.name); break;
      case 'job/registered': if (data.owner === session.id) s.jobs.add(data.jobId); break;
      case 'job/settled': s.jobs.delete(data.jobId); break;
    }
  }, { global: true });
  const parent = c => c?.agent?.session && c.scope && c.toolSet && !isSubagent(c.agent);
  const visible = (c, tool) => Boolean(ctx.tools.get(tool, c.scope, c.toolSet));
  const hasRelay = c => visible(c, 'subagent_fixer') && visible(c, 'relay_onboard');
  const remotePolicy = relay => relay
    ? 'For a delegated remote operation, pass one bounded relayTask to subagent_fixer; the native relay tool retains approval.'
    : 'If policy requires a relay operation but the existing fixer task path or native relay tool is unavailable, report the gap; do not take over or substitute a local worker.';
  ctx.systemPrompt.section({ name: 'slim-dispatch-policy', order: 117.4, interpolate: false, text(c) {
    if (!parent(c)) return '';
    return 'Handle simple tasks directly. Before starting remote or long-running work, separate the remote operation from independent local investigation, implementation or review. ' + remotePolicy(hasRelay(c))
      + (visible(c,'skill') && local.some(name => visible(c,name)) ? ' For an authorized, well-specified Skill workflow, use the appropriate existing role with one structured skillTask containing the Skill, goal, acceptance and least necessary tools; let that worker load the instructions and own the workflow.' : '');
  } });
  ctx.systemPrompt.section({ name: 'slim-dispatch-hint', order: 117.5, interpolate: false, text(context) {
    const agent = context?.agent;
    if (!parent(context)) return '';
    const session = agent.session;
    if (!sessions.has(session)) sessions.set(session, fresh());
    const s = sessions.get(session);
    if (s.delegated || (s.shown !== null && s.step !== s.shown)) return '';
    const busy = s.long || s.jobs.size > 0;
    if (!busy && s.calls < 3 && s.relay < 2) return '';
    const lanes = local.filter(name => visible(context, name));
    const relay = hasRelay(context);
    if (!relay && lanes.length === 0) return '';
    s.shown = s.step; // repeat assembly for this same step must be idempotent
    const cause = busy ? 'A long or background job' : s.relay >= 2 ? 'Repeated relay calls' : 'Several tool calls';
    const remote = remotePolicy(relay);
    const parallel = lanes.length ? 'Independent local work can go to ' + lanes.join(', ') + '.' : 'No independent local specialist lane is available.';
    return 'Slim dispatch check: ' + cause + ' without delegation. ' + remote + ' ' + parallel + ' Continue directly if the remaining work is simple or dependent.';
  } });
}
