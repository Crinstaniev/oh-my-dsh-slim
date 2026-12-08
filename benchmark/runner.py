"""Offline paired benchmark. Never launches DSH, installs packages or selects a profile."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import sys

from cases import CASES, PROTECTED

ARMS = {'A': 'native-frontier', 'B': 'upstream-slim-frontier-flash',
        'C': 'modified-frontier-flash', 'D': 'native-flash', 'E': 'modified-flash-supervisor'}
FIELDS = ('costUsd', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'retries', 'e2eSeconds')
SUITE = hashlib.sha256(Path(__file__).with_name('cases.py').read_bytes()).hexdigest()


def dump(data):
    return json.dumps(data, indent=2, sort_keys=True, allow_nan=False) + '\n'


def prepare(dest, arms, repeats):
    if not arms or set(arms) - ARMS.keys() or len(set(arms)) != len(arms) or repeats < 1:
        raise ValueError('expected distinct arms A–E and positive repeats')
    dest.mkdir(parents=True, exist_ok=False)
    # Rotate the first arm across tasks and repeats to spread time/cache effects.
    order = []
    for repeat in range(1, repeats + 1):
        for i, (task, (prompt, files, _)) in enumerate(CASES.items()):
            offset = (repeat - 1 + i) % len(arms)
            for arm in arms[offset:] + arms[:offset]:
                key = f'{repeat:03}/{task}/{arm}'
                trial = dest / key
                work = trial / 'work'
                work.mkdir(parents=True)
                for name, text in files.items():
                    (work / name).write_text(text, encoding='utf-8')
                (trial / 'prompt.txt').write_text(prompt+'\n', encoding='utf-8')
                metrics = dict.fromkeys(FIELDS)
                metrics.update(hostVersion=None, pluginRevision=None, supervisor=None, workers=None,
                               runOutcome=None, evidence=None)
                (trial / 'metrics.json').write_text(dump(metrics))
                order.append(key)
    (dest / 'plan.json').write_text(dump(dict(schema=1, fixtureHash=SUITE, arms=list(arms), armDescriptions={k: ARMS[k] for k in arms},
                                                         repeats=repeats, order=order)))


def check(task, work):
    _, files, assertions = CASES[task]
    for name in PROTECTED.get(task, ()):
        if not (work/name).is_file() or (work/name).read_bytes() != files[name].encode():
            return False, 'protected input changed: '+name
    script = 'import sys; sys.path.insert(0, "")\n' + assertions + '\nprint("CHECK_COMPLETE")'
    try:
        p = subprocess.run([sys.executable, '-I', '-B', '-c', script], cwd=work,
                           env={'PATH': os.defpath}, capture_output=True, timeout=5)
    except subprocess.TimeoutExpired:
        return False, 'timeout'
    ok = p.returncode == 0 and p.stdout.splitlines()[-1:] == [b'CHECK_COMPLETE']
    return ok, 'pass' if ok else 'failed check: '+p.stderr.decode(errors='replace')[-400:]


def evaluate(root, key):
    plan = json.loads((root/'plan.json').read_text())
    if plan['fixtureHash'] != SUITE or key not in plan['order']:
        raise ValueError('unknown trial or fixture revision mismatch')
    repeat, task, arm = key.split('/')
    trial = root/key
    if (trial/'result.json').exists():
        raise FileExistsError('trial already scored: '+key)
    m = json.loads((trial/'metrics.json').read_text())
    for field in FIELDS:
        value = m[field]
        if value is not None and (type(value) not in (float, int) or not math.isfinite(value) or value < 0 or
                                  (field not in ('costUsd', 'e2eSeconds') and int(value) != value)):
            raise ValueError('invalid measurement: '+field)
    outcome = m.get('runOutcome')
    if outcome not in (None, 'delivered', 'failed', 'timeout', 'cancelled'):
        raise ValueError('invalid runOutcome')
    if outcome in ('failed', 'timeout', 'cancelled'):
        ok, reason = False, outcome
    else:
        ok, reason = check(task, trial/'work')
    result = dict(metrics=m, repeat=int(repeat), task=task, arm=arm, accepted=ok, reason=reason, fixtureHash=SUITE)
    # Do not silently erase failed attempts; a retried experiment is a new repeat.
    with (trial/'result.json').open('x') as f:
        f.write(dump(result))
    return result


def summarize(root):
    plan = json.loads((root/'plan.json').read_text())
    groups = {arm: [] for arm in plan['arms']}
    missing = []
    for key in plan['order']:
        path = root/key/'result.json'
        if path.exists():
            row = json.loads(path.read_text())
            repeat, task, arm = key.split('/')
            if (row['repeat'], row['task'], row['arm'], row['fixtureHash']) != (int(repeat), task, arm, plan['fixtureHash']):
                raise ValueError('mismatched result: '+key)
            groups[arm].append(row)
        else:
            missing.append(key)
    result = {}
    for arm, rows in groups.items():
        n = len(rows)
        accepted = sum(r['accepted'] for r in rows)
        values = {k: [r['metrics'][k] for r in rows] for k in FIELDS}
        totals = {k: sum(v) if v and None not in v else None for k,v in values.items()}
        result[arm] = dict(completed=n, accepted=accepted, acceptanceRate=accepted/n if n else None,
                           totals=totals, costPerAcceptedUsd=totals['costUsd']/accepted if accepted and totals['costUsd'] is not None else None,
                           medianE2eSeconds=statistics.median(values['e2eSeconds']) if totals['e2eSeconds'] is not None else None)
    return dict(complete=not missing, missing=missing, arms=result, fixtureHash=plan['fixtureHash'])


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)
    prep = sub.add_parser('prepare'); prep.add_argument('directory', type=Path)
    prep.add_argument('--arms', default='ABC'); prep.add_argument('--repeats', type=int, default=1)
    ev = sub.add_parser('evaluate'); ev.add_argument('directory', type=Path); ev.add_argument('key')
    rep = sub.add_parser('report'); rep.add_argument('directory', type=Path)
    args = p.parse_args()
    if args.command == 'prepare': prepare(args.directory, args.arms, args.repeats)
    elif args.command == 'evaluate':
        result = evaluate(args.directory,args.key); print(dump(result)); return 0 if result['accepted'] else 1
    else: print(dump(summarize(args.directory)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
