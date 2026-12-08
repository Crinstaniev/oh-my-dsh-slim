"""Local, opt-in collector CLI. No network client, scheduler, or DSH hooks."""
import argparse
import contextlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import sys
import threading
import time

from collector import collect, CollectionStopped
from frames import ZSTD_AVAILABLE
from analytics import report, feedback


def variant(value):
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}', value):
        raise argparse.ArgumentTypeError('use a short revision or experiment label')
    return value


def parser():
    p = argparse.ArgumentParser(description='Opt-in local DSH usage sidecar; no network or background installation.')
    p.add_argument('--state', type=Path, default=Path.home()/'.local/state/omds-sidecar', help='dedicated private directory')
    p.add_argument('--variant', type=variant, default='default', help='isolate each policy revision in a separate database')
    cmd = p.add_subparsers(dest='command', required=True)
    for name in ('collect', 'watch'):
        c = cmd.add_parser(name)
        c.add_argument('--source', type=Path, required=True, help='explicit DSH session storage directory')
        c.add_argument('--backfill', action='store_true', help='opt in to historical data on initial collection')
        if name == 'watch':
            c.add_argument('--managed', action='store_true', help=argparse.SUPPRESS)
            c.add_argument('--interval', type=int, default=30, help='seconds between scans (2..3600)')
    r = cmd.add_parser('report'); r.add_argument('--days', type=int, default=30)
    r.add_argument('--brief', action='store_true', help='compact human-readable review by category and model')
    f = cmd.add_parser('feedback'); f.add_argument('plan_key'); f.add_argument('outcome', choices=('accepted','rework','rejected'))
    return p


def private_directory(path, create):
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    s = path.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
        raise ValueError('state must be an owner-only directory (0700), not a symlink')


@contextlib.contextmanager
def collector_lock(directory):
    import fcntl
    fd = os.open(directory/'collector.lock', os.O_WRONLY|os.O_CREAT|os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('a collector already owns this variant') from None
        yield
    finally:
        os.close(fd)


def emit(value):
    print(json.dumps(value, ensure_ascii=False, allow_nan=False), flush=True)


def brief(r):
    ordinary, routed = r['ordinary'], r['routed']
    labels = routed['planHumanFeedback']
    print(f"Last {r['days']} days: {ordinary['activeSessions']} sessions, {ordinary['calls']} observed model calls; {routed['plans']} routed plans.")
    print('Human plan outcomes: ' + ', '.join(f'{k}={v}' for k,v in labels.items()))
    print('phase / kind / category / provider:model | attempts | fallback | p95 wall ms | estimated USD')
    for g in routed['byCategoryModel']:
        cost = g['estimatedCostUsd']['total']
        cost = 'unknown' if cost is None else format(cost,'.6g')
        wall = g['attemptWallMs']['p95']
        dims = (g['phase'],g['kind'],g['category'],g['provider'],g['model'])
        print('{} / {} / {} / {}:{} | {} | {} | {} | {}'.format(*(x or '-' for x in dims), g['attempts'],g['fallbackAttempts'],wall if wall is not None else '-',cost))
    print('Recent plans (newest first):')
    for p in r['recentPlans'][:5]:
        when = datetime.fromtimestamp(p['startedMs']/1000, timezone.utc).isoformat(timespec='seconds')
        print(when, p['planKey'], p['humanFeedback'] or 'unlabeled')


def main(args=None):
    opt = parser().parse_args(args)
    os.umask(0o077)
    create = opt.command in ('watch','collect')
    state = opt.state.expanduser().absolute(); directory = state/opt.variant
    db = directory/'usage.sqlite3'
    managed = getattr(opt,'managed',False)
    since = time.time_ns()//1000000 if managed else None
    if managed and (opt.backfill or not ZSTD_AVAILABLE):
        raise ValueError('managed mode requires Python 3.14+ with Zstandard and forbids backfill')
    if create:
        src = opt.source.expanduser().absolute()
        if src.is_symlink() or (not src.is_dir() and not (managed and not src.exists())):
            raise ValueError('source must exist and be a session directory, not a symlink')
        if src.resolve().is_relative_to(state.resolve()) or state.resolve().is_relative_to(src.resolve()):
            raise ValueError('source and state must be disjoint directories')
        if opt.command == 'watch' and not 2 <= opt.interval <= 3600:
            raise ValueError('interval must be 2..3600 seconds')
    private_directory(state, create); private_directory(directory, create)
    if db.is_symlink(): raise ValueError('refusing symlink database')
    if opt.command == 'report':
        result = report(db,opt.days)
        (brief if opt.brief else emit)(result); return 0
    if opt.command == 'feedback':
        emit(feedback(db,opt.plan_key,opt.outcome)); return 0
    with collector_lock(directory):
        if opt.command == 'collect':
            emit(collect(src,db,backfill=opt.backfill)); return 0
        stop = threading.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: stop.set())
        if managed:
            # Our parent holds the pipe open. EOF also covers an unclean host exit.
            def parent_closed():
                try:
                    while os.read(0, 64): pass
                finally: stop.set()
            threading.Thread(target=parent_closed, daemon=True).start()
            emit({'ready': True})
        while not stop.is_set():
            if not managed or src.exists():
                try: emit(collect(src,db,backfill=opt.backfill,active_since=since,stopped=stop.is_set))
                except CollectionStopped: break
            stop.wait(opt.interval)
    return 0


def entry():
    try:
        return main()
    except (ValueError, OSError, sqlite3.Error) as e:
        # Never print offending records, raw SQL arguments, or source paths.
        print('sidecar: ' + (str(e) if isinstance(e, ValueError) else type(e).__name__), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(entry())
