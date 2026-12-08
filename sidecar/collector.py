"""Offline v4 collector. Direct host observations and routed attribution overlap.

Only explicitly supplied directories are traversed. No network, host APIs, raw
identifiers, transcript content, or source filenames in the SQLite state.
"""
import errno
import hashlib
import hmac
import io
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
from contextlib import closing

if __package__:
    from . import frames
else:
    import frames

VERSION = 1
APP_ID = 0x44534853
LIMIT = 64 << 20
TOKENS = ('inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens')
TOKEN_COLS = 'input_tokens integer, output_tokens integer, cache_read_tokens integer, cache_write_tokens integer, reasoning_tokens integer, total_tokens integer'
SCHEMA = f"""
CREATE TABLE meta(secret blob NOT NULL);
CREATE TABLE sources(source_key text PRIMARY KEY, enrolled_ms integer NOT NULL);
CREATE TABLE cursors(file_key text PRIMARY KEY, pos integer, physical_size integer, mtime integer, cut integer, anchor blob);
CREATE TABLE sessions(session_key text PRIMARY KEY, created_ms integer, is_child integer);
CREATE TABLE turns(session_key text, turn integer, started_ms integer, ended_ms integer, status text, PRIMARY KEY(session_key,turn));
CREATE TABLE direct_calls(call_key text PRIMARY KEY, session_key text, turn integer, at_ms integer, provider text, model text, {TOKEN_COLS});
CREATE TABLE attempts(attempt_key text PRIMARY KEY, session_key text, plan_key text, task_key text, phase text, kind text, category text, role text, tier text, provider text, model text, effort text, status text, accepted integer, fallback integer, started_ms integer, ended_ms integer, complete integer, queued_ms integer, seq integer, profile_id text);
CREATE TABLE routed_calls(attempt_key text, ordinal integer, provider text, model text, {TOKEN_COLS}, model_ms integer, ttft_ms integer, decode_ms integer, estimated_cost_usd real, PRIMARY KEY(attempt_key,ordinal));
CREATE TABLE feedback(plan_key text PRIMARY KEY, outcome text NOT NULL);
CREATE TABLE seed_cuts(session_key text PRIMARY KEY, cut integer);
CREATE INDEX attempts_plan ON attempts(plan_key);
"""


def num(x):
    return x if type(x) is int and 0 <= x < 2**53 else None


def flag(x):
    return int(x) if type(x) is bool else None


def obj(x):
    return x if isinstance(x, dict) else {}


def label(x):
    # Only bounded identifier atoms, never paths, sentences, or URLs.
    return x if isinstance(x, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}', x) else None


def choice(x, allowed):
    return x if isinstance(x, str) and x in allowed.split() else None


def tokens(c):
    vals = [num(c.get(k)) for k in TOKENS]
    i, o, r, w, reasoning, total = vals
    subtotal = (i or 0) + (o or 0) + (r or 0) + (w or 0)
    if (any(c.get(k) is not None and v is None for k, v in zip(TOKENS, vals)) or
        reasoning is not None and o is not None and reasoning > o or
        total is not None and (total < subtotal or None not in (i,o,r,w) and total != subtotal)):
        return [None] * 6
    if total is None and None not in (i,o,r,w):
        vals[-1] = num(subtotal)
    return vals


def digest(secret, *parts):
    return hmac.new(secret, json.dumps(parts, separators=(',', ':')).encode(), 'sha256').hexdigest()


def _ledger(db, key, sk, sid, seq, d):
    phase = choice(d.get('phase'), 'plan worker e2e')
    task, aid = d.get('taskId'), d.get('attemptId')
    pid = d.get('parentTaskId', task)
    if not (d.get('ownerSessionId') == sid and phase and isinstance(task,str) and task and
            isinstance(pid,str) and pid and (isinstance(aid,str) and aid or num(aid) is not None)):
        return False
    plan = key('plan', sk, pid)
    tk = key('task', plan, task)
    ak = key('attempt', tk, phase, aid)
    prior = db.execute('SELECT seq FROM attempts WHERE attempt_key=?',(ak,)).fetchone()
    if prior and prior[0] >= seq:
        return False
    m = obj(d.get('measurement'))
    reason = d.get('reason')
    route = reason.split(':')[-1] if isinstance(reason,str) else None
    fb = int(route == 'explicit-fallback') if route in ('primary','prefer-speed','prefer-cost','explicit-fallback') else None
    status = choice(d.get('status'),'running completed cancelled failed rejected') or 'unknown'
    row = (ak, sk, plan, tk, phase, choice(d.get('attemptKind'),'review worker'),
           label(d.get('category')), label(d.get('role')),choice(d.get('tier'),'Frontier Balanced Economy'),
           label(d.get('provider')), label(d.get('model')), label(d.get('effort')),status,flag(d.get('accepted')),fb,
           num(d.get('startedAtMs')),num(d.get('endedAtMs')),flag(m.get('complete')),num(d.get('queuedAtMs')),seq,label(d.get('profileId')))
    db.execute('INSERT OR REPLACE INTO attempts VALUES (' + ','.join('?'*len(row)) + ')',row)
    db.execute('DELETE FROM routed_calls WHERE attempt_key=?',(ak,))
    calls = m.get('calls')
    for idx, raw in enumerate(calls if isinstance(calls,list) else []):
        c = obj(raw)
        cost = c.get('estimatedCostUsd')
        if not (type(cost) in (int,float) and 0 <= cost < 1e100 and math.isfinite(cost)):
            cost = None
        db.execute('INSERT INTO routed_calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                   (ak,idx,label(c.get('provider')),label(c.get('model')),*tokens(c),
                    *(num(c.get(k)) for k in ('modelMs','ttftMs','decodeMs')),cost))
    return True


def _observe(db,key,h,e):
    sid, sk = h['id'], key('session',h['id'])
    seq, ts, typ, d = num(e.get('seq')), num(e.get('time')), e.get('type'), obj(e.get('data'))
    if seq is None or ts is None:
        raise ValueError('invalid event')
    db.execute('INSERT OR IGNORE INTO sessions VALUES (?,?,?)',(sk,h['createdAt'],int(h.get('origin')=='subagent' or h['delegationDepth']>0)))
    turn = num(d.get('turn'))
    if typ in ('turn/start','turn/end') and turn is not None:
        start = typ=='turn/start'
        status = 'running' if start else choice(obj(d.get('reason')).get('kind'),'completed aborted blocked error max-tokens interrupted forked') or 'unknown'
        db.execute('''INSERT INTO turns VALUES (?,?,?,?,?) ON CONFLICT(session_key,turn) DO UPDATE SET
            started_ms=coalesce(turns.started_ms,excluded.started_ms),ended_ms=coalesce(excluded.ended_ms,turns.ended_ms),
            status=CASE WHEN excluded.ended_ms IS NULL THEN turns.status ELSE excluded.status END''',
                   (sk,turn,ts if start else None,None if start else ts,status))
    elif typ in ('assistant/attempt','assistant/message'):
        u = d.get('usage')
        if not isinstance(u,dict):
            stream = d.get('stream')
            for r in reversed(stream if isinstance(stream,list) else []):
                chunk = obj(obj(r).get('chunk'))
                if chunk.get('type') == 'usage':
                    u = chunk.get('usage'); break
        source = obj(obj(d.get('message')).get('source'))
        db.execute('INSERT OR IGNORE INTO direct_calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                   (key('call',sk,seq),sk,turn,ts,label(source.get('provider')),label(source.get('model')),*tokens(obj(u))))
    elif typ=='plugin:oh-my-dsh-slim/task-ledger-v1' and e.get('ignorable') is True:
        _ledger(db,key,sk,sid,seq,d)


def _batches(fp, pos, compressed):
    if compressed:
        for end, data in frames.iter_frames(fp,pos):
            if not data.endswith(b'\n'):
                raise ValueError('incomplete frame content')
            yield end, io.BytesIO(data)
    else:
        fp.seek(pos)
        while True:
            line = fp.readline(LIMIT+1)
            if len(line)>LIMIT:
                raise ValueError('oversized event')
            if not line.endswith(b'\n'):
                return
            yield fp.tell(), (line,)


def _anchor(fp,pos,key):
    fp.seek(max(0,pos-128))
    return key('anchor',hashlib.sha256(fp.read(min(128,pos))).hexdigest())


def _last_line_end(fp, lower, size):
    # An unseeded plaintext baseline need not read or parse historical rows.
    end = size
    while end > lower:
        begin = max(lower, end-65536)
        fp.seek(begin)
        newline = fp.read(end-begin).rfind(b'\n')
        if newline >= 0:
            return begin + newline + 1
        end = begin
    return lower


class CollectionStopped(Exception):
    """Owner withdrew consent during a transaction; discard this scan."""


def _scan(db, key, fp, fk, compressed, first, cutoff, stats, active_since, stopped):
    st = os.fstat(fp.fileno())
    if active_since is not None and st.st_mtime_ns // 1000000 < active_since:
        return
    old = db.execute('SELECT pos,physical_size,mtime,cut,anchor FROM cursors WHERE file_key=?',(fk,)).fetchone()
    if old and old[1:3] == (st.st_size,st.st_mtime_ns):
        return
    batches = iter(_batches(fp,0,compressed))
    header = next(batches,None)
    if header is None:
        return
    hend, lines = header
    it = iter(lines)
    h = obj(json.loads(next(it)))
    if (h.get('type')!='session' or h.get('version')!=4 or not isinstance(h.get('id'),str) or
        type(h.get('isSeeded')) is not bool or num(h.get('createdAt')) is None or num(h.get('delegationDepth')) is None):
        raise ValueError('invalid v4 header')
    sk = key('session',h['id'])
    seeded = h['isSeeded']
    valid = old and hend<=old[0]<=st.st_size and _anchor(fp,old[0],key)==old[4]
    pos, cut = (old[0], old[3]) if valid else (hend,-1)
    # The last inherited marker defines the boundary. If a later marker is
    # appended (fork of a fork), retract the previously apparent own prefix.
    known = db.execute('SELECT cut FROM seed_cuts WHERE session_key=?',(sk,)).fetchone()
    if known:
        cut = max(cut, known[0])
    baseline = first and not old
    if not baseline and (cutoff is None or h['createdAt'] >= cutoff):
        db.execute('INSERT OR IGNORE INTO sessions VALUES (?,?,?)',(sk,h['createdAt'],int(h.get('origin')=='subagent' or h['delegationDepth']>0)))
    def consume(lines):
        nonlocal cut
        for line in lines:
            if stopped(): raise CollectionStopped()
            if baseline and not seeded:
                continue
            try:
                e = obj(json.loads(line)); seq = num(e.get('seq'))
                if seq is None or num(e.get('time')) is None:
                    raise ValueError('invalid envelope')
                if seeded and e.get('type')=='session/end-seed' and obj(e.get('data')).get('inherited') is True:
                    if seq>cut:
                        db.execute('DELETE FROM routed_calls WHERE attempt_key IN (SELECT attempt_key FROM attempts WHERE session_key=? AND seq<=?)',(sk,seq))
                        db.execute('DELETE FROM attempts WHERE session_key=? AND seq<=?',(sk,seq))
                        db.execute('DELETE FROM turns WHERE session_key=?',(sk,))
                        db.execute('DELETE FROM direct_calls WHERE session_key=?',(sk,))
                        cut=seq
                        db.execute('INSERT OR REPLACE INTO seed_cuts VALUES (?,?)',(sk,cut))
                    continue
                if baseline or seeded and (cut<0 or seq<=cut) or (not valid and cutoff is not None and e['time']<cutoff):
                    continue
                if active_since is not None:
                    if e['time'] < active_since: continue
                    # A later snapshot can contain a whole earlier attempt's usage.
                    if e.get('type') == 'plugin:oh-my-dsh-slim/task-ledger-v1' and (num(obj(e.get('data')).get('startedAtMs')) or 0) < active_since: continue
                _observe(db,key,h,e)
                stats['events']+=1
            except (ValueError, RecursionError):
                stats['errors']+=1
    if not valid:
        consume(it)  # header and events can share a frame
    if baseline and not seeded and not compressed:
        pos = _last_line_end(fp,pos,st.st_size)
    for end, lines in _batches(fp,pos,compressed):
        consume(lines)
        pos=end
    db.execute('INSERT OR REPLACE INTO cursors VALUES (?,?,?,?,?,?)',(fk,pos,st.st_size,st.st_mtime_ns,cut,_anchor(fp,pos,key)))


def _check_path(path):
    # Refuse traversing symlinks, including the explicitly named leaf.
    # macOS itself aliases /var and /tmp to /private; accept only those
    # immutable root-owned ancestors, never an explicitly supplied leaf.
    def unsafe(p):
        if not p.is_symlink(): return False
        return not (p != path and str(p) in ('/tmp','/var') and p.lstat().st_uid == 0 and
                    p.resolve() == Path('/private') / p.name)
    if '..' in path.parts or any(unsafe(p) for p in (path,*path.parents)):
        raise ValueError('symlinks and parent traversal not allowed')


def _connect(path):
    _check_path(path)
    path.parent.mkdir(exist_ok=True, parents=True, mode=0o700)
    st=path.parent.stat()
    if st.st_uid!=os.getuid() or st.st_mode & 0o077:
        raise ValueError('state directory must be private (0700)')
    fd=os.open(path,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    try:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or st.st_nlink!=1 or st.st_mode & 0o077:
            raise ValueError('state database must be a private regular file')
    finally:
        os.close(fd)
    for suffix in ('-journal','-wal','-shm'):
        p=Path(str(path)+suffix)
        _check_path(p)
        if p.exists() and (not p.is_file() or p.stat().st_nlink!=1):
            raise ValueError('invalid SQLite auxiliary file')
    return sqlite3.connect(path,timeout=30)


def collect(source, db_path, backfill=False, *, active_since=None, stopped=lambda: False):
    """Scan canonical logs under source. Backfill opts in on first enrollment.

    Use a fresh DB to change enrollment or rebuild history. A source may also
    be a single project/session directory, limiting observation accordingly.
    Counts describe this scan; events are inspected own rows, not new calls.
    """
    source=Path(source).absolute(); _check_path(source)
    if not source.is_dir():
        raise ValueError('explicit session source directory required')
    db_path = Path(db_path).absolute()
    if source.resolve() in db_path.resolve().parents:
        raise ValueError('keep collector state outside source')
    stats=dict(files=0, events=0, errors=0, compressed_skipped=0)
    with closing(_connect(Path(db_path).absolute())) as db:
        with db:
            db.execute('BEGIN IMMEDIATE')
            version=db.execute('PRAGMA user_version').fetchone()[0]
            app=db.execute('PRAGMA application_id').fetchone()[0]
            if not version and not app and not db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                for stmt in SCHEMA.split(';'):
                    if stmt.strip(): db.execute(stmt)
                db.execute('INSERT INTO meta VALUES (?)',(os.urandom(32),))
                db.execute(f'PRAGMA user_version={VERSION}'); db.execute(f'PRAGMA application_id={APP_ID}')
            elif version!=VERSION or app!=APP_ID:
                raise ValueError('unsupported state database')
            secret=db.execute('SELECT secret FROM meta').fetchone()[0]
            def key(*parts): return digest(secret,*parts)
            root=key('source',str(source))
            record=db.execute('SELECT enrolled_ms FROM sources WHERE source_key=?',(root,)).fetchone()
            first=not record and not backfill and active_since is None
            if not record:
                db.execute('INSERT INTO sources VALUES (?,?)',(root,-1 if backfill else time.time_ns()//1000000))
            cutoff=db.execute('SELECT enrolled_ms FROM sources WHERE source_key=?',(root,)).fetchone()[0]
            if active_since is not None: cutoff=active_since
            elif cutoff<0: cutoff=None
            def onerror(_): stats['errors']+=1
            for _,_,names,dfd in os.fwalk(source,follow_symlinks=False,onerror=onerror):
                for name in names:
                    if stopped(): raise CollectionStopped()
                    if name not in ('session.v4.jsonl','session.v4.jsonl.zstd'): continue
                    compressed=name.endswith('.zstd')
                    if compressed and not frames.ZSTD_AVAILABLE:
                        stats['compressed_skipped']+=1; continue
                    try:
                        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=dfd)
                        with os.fdopen(fd,'rb') as fp:
                            st=os.fstat(fd)
                            if not stat.S_ISREG(st.st_mode): continue
                            stats['files']+=1
                            fk=key('file',root,st.st_dev,st.st_ino)
                            db.execute('SAVEPOINT scan_file')
                            try:
                                _scan(db,key,fp,fk,compressed,first,cutoff,stats,active_since,stopped)
                            except BaseException:
                                db.execute('ROLLBACK TO scan_file'); raise
                            finally:
                                db.execute('RELEASE scan_file')
                    except OSError as exc:
                        if exc.errno!=errno.ELOOP: stats['errors']+=1
                    except (ValueError, RecursionError): stats['errors']+=1
            if stopped(): raise CollectionStopped()
    return stats
