"""Local usage reports and explicit user feedback. No host or provider access."""
from contextlib import closing
import math
from pathlib import Path
import sqlite3
import time

if __package__:
    from .collector import APP_ID, VERSION
else:
    from collector import APP_ID, VERSION


OUTCOMES = ('accepted', 'rework', 'rejected')


def _connect(path, mode):
    # URI-escape special characters; neither report nor feedback creates a DB.
    conn = sqlite3.connect(Path(path).absolute().as_uri() + '?mode=' + mode, uri=True)
    try:
        conn.execute('PRAGMA trusted_schema = OFF')
        if (conn.execute('PRAGMA application_id').fetchone()[0] != APP_ID or
                conn.execute('PRAGMA user_version').fetchone()[0] != VERSION):
            raise ValueError('unrecognized sidecar database or schema version')
        conn.row_factory = sqlite3.Row
        return conn
    except BaseException:
        conn.close()
        raise


def _coverage(values):
    known = [value for value in values if value is not None]
    missing = len(values) - len(known)
    subtotal = sum(known) if known else None
    return {'known': len(known), 'unknown': missing, 'knownSum': subtotal,
            'total': None if missing else subtotal}


def _latency(values):
    # Nearest-rank percentiles over observed samples only.
    observed = sorted(v for v in values if v is not None)
    def percentile(p):
        return observed[math.ceil(p * len(observed)) - 1] if observed else None
    return {'known': len(observed), 'unknown': len(values) - len(observed),
            'p50': percentile(.50), 'p95': percentile(.95)}


TOKENS = ('input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
          'reasoning_tokens', 'total_tokens')


def _usage(calls, incomplete=0, priced=False):
    def metric(field):
        result = _coverage([r[field] for r in calls])
        if incomplete:  # Number of lost calls is unknowable.
            result['total'] = None
        return result
    cost = metric('estimated_cost_usd') if priced else _coverage([None] * len(calls))
    return {'calls': len(calls), 'tokens': {k: metric(k) for k in TOKENS},
            'estimatedCostUsd': cost, 'actualCostUsd': None}


def _groups(rows, fields):
    groups = {}
    for row in rows:
        key = tuple(row[f] for f in fields)
        groups.setdefault(key, []).append(row)
    return groups


def _duration(row):
    start, end = row['started_ms'], row['ended_ms']
    return end-start if start is not None and end is not None and end >= start else None


def _verifier(rows):
    return {'pass': sum(r['accepted'] == 1 for r in rows),
            'fail': sum(r['accepted'] == 0 for r in rows),
            'unknown': sum(r['accepted'] is None for r in rows)}


def _human(keys, labels):
    return {v: sum(labels.get(k, 'unlabeled') == v for k in keys)
            for v in (*OUTCOMES, 'unlabeled')}


def _worker_metrics(rows, calls_by_attempt, labels):
    calls = [call for r in rows for call in calls_by_attempt.get((r['attempt_key'],), ())]
    incomplete = sum(not r['complete'] for r in rows)
    decode = [c for c in calls if c['decode_ms'] and c['output_tokens'] is not None]
    queue = [r['started_ms'] - r['queued_ms'] if r['queued_ms'] is not None
             and r['started_ms'] >= r['queued_ms'] else None for r in rows]
    return {**_usage(calls, incomplete, priced=True),
            'queueMs': _latency(queue), 'decodeSamples': len(decode),
            'observedDecodeTokensPerSecond': (1000 * sum(c['output_tokens'] for c in decode) /
                                              sum(c['decode_ms'] for c in decode)) if decode else None,
            'attempts': len(rows), 'unknownFallbackAttempts': sum(r['fallback'] is None for r in rows),
            'incompleteAttempts': incomplete, 'fallbackAttempts': sum(r['fallback'] == 1 for r in rows),
            'attemptWallMs': _latency([_duration(r) for r in rows]),
            'modelMs': _latency([c['model_ms'] for c in calls]),
            'ttftMs': _latency([c['ttft_ms'] for c in calls]),
            'attemptStatus': {k: len(rs) for (k,),rs in _groups(rows, ('status',)).items()},
            'attemptVerifier': _verifier(rows),
            'associatedPlanHumanFeedback': _human({r['plan_key'] for r in rows}, labels)}


def report(db_path, days=30):
    """Snapshot of the rolling UTC window. Direct events and ledger attribution overlap."""
    if type(days) is not int or not 1 <= days <= 3650:
        raise ValueError('days must be an integer in 1..3650')
    end = time.time_ns() // 1_000_000
    window = (end - days * 86_400_000, end)
    with closing(_connect(db_path, 'ro')) as db:
        db.execute('PRAGMA query_only = ON')
        db.execute('BEGIN')
        direct = db.execute('SELECT session_key, provider, model, ' + ', '.join(TOKENS) +
                            ' FROM direct_calls WHERE at_ms BETWEEN ? AND ? ORDER BY provider,model', window).fetchall()
        turns = db.execute('SELECT session_key,started_ms,ended_ms,status FROM turns '
                           'WHERE COALESCE(started_ms,ended_ms) BETWEEN ? AND ?', window).fetchall()
        attempts = db.execute('SELECT attempt_key,plan_key,task_key,phase,kind,category,provider,model,'
                              'started_ms,ended_ms,queued_ms,status,accepted,complete,fallback FROM attempts '
                              'WHERE started_ms BETWEEN ? AND ? ORDER BY started_ms DESC,attempt_key', window).fetchall()
        calls = db.execute('SELECT c.attempt_key,c.model_ms,c.ttft_ms,c.decode_ms,c.estimated_cost_usd,' + ', '.join(TOKENS) +
                           ' FROM routed_calls c JOIN attempts a USING(attempt_key) '
                           'WHERE a.started_ms BETWEEN ? AND ?', window).fetchall()
        labels = dict(db.execute('SELECT plan_key,outcome FROM feedback'))
    active = {r['session_key'] for r in (*direct, *turns)}
    ordinary = {**_usage(direct), 'activeSessions': len(active), 'turns': len(turns),
                'turnWallMs': _latency([_duration(r) for r in turns]),
                'turnStatus': {k: len(rs) for (k,),rs in _groups(turns, ('status',)).items()},
                'byModel': [{'provider': p, 'model': m, **_usage(rs)} for (p,m),rs in
                            _groups(direct, ('provider','model')).items()]}
    by_attempt = _groups(calls, ('attempt_key',))
    plans = [r for r in attempts if r['phase'] == 'e2e']
    recent = [{'planKey': r['plan_key'], 'startedMs': r['started_ms'],
               'humanFeedback': labels.get(r['plan_key']), 'verifierAccepted':
               None if r['accepted'] is None else bool(r['accepted'])} for r in plans[:50]]
    model_attempts = [r for r in attempts if r['phase'] in ('worker','plan')]
    # Count retries only among execution attempts, not verification passes.
    # Window-local: a retry whose original attempt fell outside the window is not counted.
    work = [r for r in attempts if r['phase'] == 'worker' and r['kind'] != 'review']
    tasks = _groups(work, ('plan_key','task_key'))
    routed = {'executionTasksInWindow': len(tasks), 'reworkAttemptsInWindow': len(work)-len(tasks),
              'firstObservedAttemptVerifier': _verifier([rs[-1] for rs in tasks.values()]),
              'lastObservedAttemptVerifier': _verifier([rs[0] for rs in tasks.values()]),
              'plans': len(plans), 'planWallMs': _latency([_duration(r) for r in plans]),
              'planVerifier': _verifier(plans), 'planHumanFeedback': _human({r['plan_key'] for r in plans}, labels),
              'byCategoryModel': [dict(phase=p, kind=k, category=c, provider=v, model=m,
                                       **_worker_metrics(rs, by_attempt, labels))
                                  for (p,k,c,v,m),rs in _groups(model_attempts,
                                      ('phase','kind','category','provider','model')).items()]}
    return {'days': days, 'fromMs': window[0], 'throughMs': end, 'ordinary': ordinary,
            'routed': routed, 'recentPlans': recent,
            'scope': 'Ordinary counts direct events including child sessions. Routed ledger overlaps ordinary; do not add. '
                     'Model groups use selected routes. Associated human labels apply to whole plans, not individual attempts.'}


def feedback(db_path, planKey, outcome):
    """Set or correct one explicit human label; never infer it from the verifier."""
    if outcome not in OUTCOMES:
        raise ValueError('outcome must be accepted, rework, or rejected')
    if not isinstance(planKey, str) or len(planKey) != 64 or any(c not in '0123456789abcdef' for c in planKey):
        raise ValueError('expected a pseudonymous plan key from report')
    with closing(_connect(db_path, 'rw')) as db, db:
        db.execute('BEGIN IMMEDIATE')
        if not db.execute("SELECT 1 FROM attempts WHERE phase='e2e' AND plan_key=? LIMIT 1", (planKey,)).fetchone():
            raise ValueError('unknown plan key')
        db.execute('INSERT INTO feedback(plan_key,outcome) VALUES (?,?) ON CONFLICT(plan_key) '
                   'DO UPDATE SET outcome=excluded.outcome', (planKey,outcome))
    return {'planKey': planKey, 'outcome': outcome}
