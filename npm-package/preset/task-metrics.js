// Ledger entries are ignorable parent-session records (not model-visible messages).
// Persist measurements only; never copy model streams, prompts, or tool arguments.
export const RECORD_TYPE = 'plugin:oh-my-dsh-slim/task-ledger-v1';
const phases = ['plan', 'worker', 'e2e'];
const counts = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'];
const count = x => Number.isSafeInteger(x) && x >= 0;
const number = x => Number.isFinite(x) && x >= 0;
const text = x => typeof x === 'string' && x.length > 0;
const elapsed = (a,b) => count(a) && count(b) && b >= a ? b-a : null;

function firstToken(stream) {
  for (const r of stream) {
    if (r.type === 'chunk') {
      const c = r.chunk;
      if ((['text-delta','reasoning-delta'].includes(c?.type) && text(c.text)) ||
          (c?.type === 'tool-call-delta' && (text(c.name) || text(c.argumentsDelta)))) return r.time;
    } else {
      const parts = r.type === 'tool-call-chunks' ? r.args : r.texts;
      let time = r.time0;
      for (let i = 0; i < (parts?.length ?? 0); i++) {
        if (i) time += r.dt?.[i-1];
        if (text(parts[i]) || (r.type === 'tool-call-chunks' && text(r.name))) return time;
      }
    }
  }
  return null;
}

function sample(data, start, end, route) {
  const stream = data.stream ?? [];
  const u = data.usage ?? stream.findLast(r => r.type === 'chunk' && r.chunk?.type === 'usage')?.chunk.usage;
  const source = data.message?.source;
  const call = {provider: source?.provider ?? null, model: source?.model ?? null};
  for (const k of counts) call[k] = count(u?.[k]) ? u[k] : null;
  const {inputTokens:i, outputTokens:o, cacheReadTokens:r, cacheWriteTokens:w} = call;
  const known = i + o + (r ?? 0) + (w ?? 0);
  if (i === null || o === null || !count(known) || counts.some(k => u?.[k] !== undefined && !count(u[k])) ||
      (call.reasoningTokens !== null && call.reasoningTokens > o) ||
      (call.totalTokens !== null && (call.totalTokens < known || (r !== null && w !== null && call.totalTokens !== known)))) {
    for (const k of counts) call[k] = null;
  } else if (call.totalTokens === null && r !== null && w !== null) call.totalTokens = known;
  const first = firstToken(stream);
  call.modelMs = elapsed(start, end);
  call.ttftMs = call.modelMs !== null && first <= end ? elapsed(start, first) : null;
  call.decodeMs = call.ttftMs !== null ? elapsed(first,end) : null;
  // A matching total proves no unaccounted cache tokens. Charge only
  // disjoint counters, using explicit rates for nonzero cached traffic.
  const p = route?.prices;
  const cacheCharge = (n, rate) => !n ? 0 : number(rate) ? n * rate : NaN;
  const estimate = call.totalTokens !== null && call.totalTokens === known &&
    text(call.model) && call.provider === route?.provider && call.model === route?.model && number(p?.input) && number(p?.output)
    ? (i*p.input + o*p.output + cacheCharge(r,p.cacheRead) + cacheCharge(w,p.cacheWrite))/1e6 : null;
  call.estimatedCostUsd = number(estimate) ? estimate : null;
  return call;
}

/** Input must be the task's own events, not a fork's inherited surface or a full parent transcript. */
export function measureTaskEvents(events, route) {
  const calls = [], tools = [], toolStarts = new Map();
  let open = null, complete = true;
  const unknown = () => calls.push(sample({}, null, null, null));
  for (const {type,data,time} of events ?? []) {
    if (type === 'tool/call') toolStarts.set(data.callId,time);
    if (type === 'tool/result') {
      tools.push(elapsed(toolStarts.get(data.callId),time));
      toolStarts.delete(data.callId);
    }
    if (type === 'step/start' || type === 'llm/retry-started') {
      if (open) { unknown(); complete = false; }
      open = {turn:data.turn, step:data.step, time};
    } else if (type === 'assistant/message' || type === 'assistant/attempt') {
      const matched = open && data.turn === open.turn && data.step === open.step;
      if (!matched) complete = false;
      calls.push(sample(data, matched ? open.time : null, time, route));
      open = null;
    } else if (open && ['step/end','llm/retry','turn/end'].includes(type)) {
      unknown(); complete = false; open = null;
    }
  }
  if (open) { unknown(); complete = false; }
  return {calls, toolMs:[...tools,...Array(toolStarts.size).fill(null)], complete: complete && calls.length > 0};
}

function cleanRecord(raw) {
  if (!raw || !phases.includes(raw.phase) || !text(raw.taskId) || !text(raw.status) ||
      !(text(raw.attemptId) || count(raw.attemptId)) || !count(raw.startedAtMs)) throw new TypeError('Invalid task ledger identity, phase, status or start time');
  const row = {taskId:raw.taskId, attemptId:raw.attemptId, phase:raw.phase, status:raw.status, startedAtMs:raw.startedAtMs};
  for (const k of ['parentTaskId','role','category','profileId','provider','model','effort','tier','reason','childSessionId','attemptKind']) if (text(raw[k])) row[k] = raw[k];
  if (count(raw.queuedAtMs)) row.queuedAtMs = raw.queuedAtMs;
  if (typeof raw.accepted === 'boolean') row.accepted = raw.accepted;
  if (raw.endedAtMs != null) {
    if (!count(raw.endedAtMs)) throw new TypeError('Invalid task end time');
    row.endedAtMs = raw.endedAtMs;
  }
  if (raw.measurement != null) {
    const {calls,complete} = raw.measurement;
    if (!Array.isArray(calls) || typeof complete !== 'boolean') throw new TypeError('Invalid task measurement');
    row.measurement = {complete, toolMs:(raw.measurement.toolMs ?? []).map(v=>count(v) ? v : null), calls:calls.map(c => {
      const copy = {};
      for (const k of ['provider','model']) copy[k] = text(c[k]) ? c[k] : null;
      for (const k of [...counts,'modelMs','ttftMs','decodeMs']) copy[k] = count(c[k]) ? c[k] : null;
      copy.estimatedCostUsd = number(c.estimatedCostUsd) ? c.estimatedCostUsd : null;
      return copy;
    })};
  }
  return row;
}

export function appendTaskRecord(session, record, appendPluginRecord) {
  if (!text(session?.id) || typeof appendPluginRecord !== 'function') throw new Error('Task ledger requires host Session plugin records');
  return appendPluginRecord(session, RECORD_TYPE, {ownerSessionId:session.id,...cleanRecord(record)});
}

function latest(records) {
  const rows = new Map();
  for (const row of records) rows.set(JSON.stringify([row.parentTaskId,row.taskId,row.phase,row.attemptId]), row);
  return [...rows.values()];
}

export function readTaskLedger(session) {
  return latest(session.ownEvents().filter(e => e.type === RECORD_TYPE && e.ignorable === true && e.data?.ownerSessionId === session.id).map(e => cleanRecord(e.data)));
}

// 'expected' counts recorded call slots only. A lost task log has an unknown
// number of calls: it suppresses the total, not an invented denominator.
function coverage(values, incomplete) {
  const known = values.filter(number), expected = values.length;
  const sum = known.reduce((a,b)=>a+b,0);
  const subtotal = known.length && Number.isFinite(sum) ? sum : null;
  return {known:known.length, expected, subtotal, total:!incomplete && known.length === expected ? subtotal : null};
}
function distribution(values) {
  const sorted = values.filter(number).sort((a,b)=>a-b);
  const pct = p => sorted[Math.ceil(p*sorted.length)-1] ?? null;
  return {samples:sorted.length,p50:pct(.5),p95:pct(.95)};
}
function summarize(rows) {
  const calls = rows.flatMap(r=>r.measurement?.calls ?? []);
  const unmeasuredAttempts = rows.filter(r=>!r.measurement?.complete).length;
  const observed = k => calls.map(c=>c[k]);
  const tokens = Object.fromEntries(counts.map(k=>[k,coverage(observed(k),unmeasuredAttempts)]));
  const decode = calls.filter(c=>number(c.outputTokens) && c.decodeMs > 0);
  return {taskAttempts:rows.length, observedModelCalls:calls.length, unmeasuredAttempts, tokens,
    activeModelMs:coverage(observed('modelMs'),unmeasuredAttempts), toolMs:distribution(rows.flatMap(r=>r.measurement?.toolMs ?? [])),
    estimatedCostUsd:coverage(observed('estimatedCostUsd'),unmeasuredAttempts), actualCostUsd:null,
    queueMs:distribution(rows.map(r=>elapsed(r.queuedAtMs,r.startedAtMs))),
    taskWallMs:distribution(rows.map(r=>elapsed(r.startedAtMs,r.endedAtMs))), modelMs:distribution(observed('modelMs')),
    ttftMs:distribution(observed('ttftMs')), decodeTps:decode.length ? 1000*decode.reduce((s,c)=>s+c.outputTokens,0)/decode.reduce((s,c)=>s+c.decodeMs,0) : null,
    decodeSamples:decode.length};
}
/** Separate coordinator, worker, and end-to-end windows: do not sum parallel wall times. */
export function aggregateTaskLedger(records) {
  const rows = latest(records.map(cleanRecord));
  const workers = rows.filter(r=>r.phase==='worker');
  const groups = groupWorkers(workers.filter(r=>r.attemptKind!=='review'));
  let reworkAttempts=0, escalations=0, unknownTransitions=0;
  const first=[],last=[], tiers=['Economy','Balanced','Frontier'];
  for (const group of groups.values()) {
    group.sort((a,b)=>a.startedAtMs-b.startedAtMs);
    first.push(group[0]); last.push(group.at(-1)); reworkAttempts += group.length-1;
    for (let i=1;i<group.length;i++) {
      const from=tiers.indexOf(group[i-1].tier),to=tiers.indexOf(group[i].tier);
      if (from<0 || to<0) unknownTransitions++;
      else if (to>from) escalations++;
    }
  }
  const phaseTotals=Object.fromEntries(phases.map(p=>[p,summarize(rows.filter(r=>r.phase===p))]));
  const e2e=rows.filter(r=>r.phase==='e2e'), planIds=new Set(e2e.map(r=>r.taskId));
  const planRows=rows.filter(r=>r.phase==='plan');
  // No attributed planner measurement => no end-to-end cost. Include failed
  // workers in the numerator; never divide their cost away as failed plans.
  const acceptedPlans=outcome(e2e);
  const attributed = e2e.length>0 && e2e.every(r=>count(r.endedAtMs) && planRows.some(p=>(p.parentTaskId ?? p.taskId)===r.taskId)) &&
    planRows.every(r=>planIds.has(r.parentTaskId ?? r.taskId)) && workers.every(r=>planIds.has(r.parentTaskId));
  const modelRows = [...workers,...planRows];
  const estimated = summarize(modelRows).estimatedCostUsd.total;
  const estimatedCostPerAcceptedPlanUsd = attributed && acceptedPlans.unknown===0 && acceptedPlans.accepted>0 && estimated!==null
    ? estimated/acceptedPlans.accepted : null;
  return {phases:phaseTotals, byTier:Object.fromEntries([...tiers,'unknown'].map(t=>[t,summarize(modelRows.filter(r=> (tiers.includes(r.tier) ? r.tier : 'unknown')===t))])),
    workerQuality:{firstPass:outcome(first),final:outcome(last),reworkAttempts,escalations,unknownTransitions}, acceptedPlans, estimatedCostPerAcceptedPlanUsd,
    parallelWorkers:occupancy(workers)};
}

function groupWorkers(rows) {
  const groups=new Map();
  for (const r of rows) {
    const key=JSON.stringify([r.parentTaskId,r.taskId]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(r);
  }
  return groups;
}
function outcome(rows) {
  const accepted=rows.filter(r=>r.accepted===true).length, rejected=rows.filter(r=>r.accepted===false).length;
  const unknown=rows.length-accepted-rejected;
  return {accepted,rejected,unknown,rate:rows.length && !unknown ? accepted/rows.length : null};
}
// Observed worker wall-clock occupancy, not GPU or slot utilization. Gaps
// between disconnected batches do not dilute the within-busy-window mean.
function occupancy(workers) {
  const points=[];
  for (const r of workers) {
    const ms=elapsed(r.startedAtMs,r.endedAtMs);
    if (ms===null) return {peak:null,meanWhileBusy:null};
    if (ms>0) points.push([r.startedAtMs,1],[r.endedAtMs,-1]);
  }
  points.sort((a,b)=>a[0]-b[0] || a[1]-b[1]);
  let peak=0,busy=0,area=0,active=0,prev=0;
  for (const [t,delta] of points) {
    if (active>0) { busy+=t-prev; area+=(t-prev)*active; }
    active+=delta; peak=Math.max(active,peak); prev=t;
  }
  return {peak:workers.length ? peak : null, meanWhileBusy:busy ? area/busy : null};
}
