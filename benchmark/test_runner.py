import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from runner import CASES, check, evaluate, prepare, summarize


class Benchmark(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'run'
        prepare(self.root, 'ABCDE', 1)

    def test_equal_inputs_all_arms_and_red_green(self):
        fixes = {
            'edit': {'table.py': 'def split(row, delimiter=";"): return row.split(delimiter)'},
            'feature': {'batch.py': 'def chunks(items,n):\n if n<=0: raise ValueError()\n a=list(items); return [a[i:i+n] for i in range(0,len(a),n)]'},
            'multimodule': {'reducers.py':'REDUCERS={"sum":sum,"min":min}', 'pipeline.py':'from reducers import REDUCERS\ndef run(name,items):return REDUCERS[name.lower()](items)'},
            'explore': {'answer.json':'["api.py:report","views.py:card","text.py:compact"]'},
            'repair': {'test_ratio.py':'from ratio import percent\ndef test_half(): assert percent(1,2)==50'},
            'debug': {'keys.py':'def cache_key(tenant,key):return (tenant,key)', 'cache.py':CASES['debug'][1]['cache.py'].replace('now <=','now <')},
            'escalation': {'ledger.py':'def balance(events):\n seen={}\n for k,r,v in events:\n  if k not in seen or seen[k][0]<r: seen[k]=(r,v)\n return sum(v for _,v in seen.values())'},
            'parallel': {'labels.py':'def slug(s):return "-".join(s.lower().split())', 'bounds.py':'def clamp(n,low,high):\n if low>high:raise ValueError()\n return min(max(n,low),high)'},
        }
        for task, (_, files, _) in CASES.items():
            with self.subTest(task=task):
                for arm in 'ABCDE':
                    work = self.root/'001'/task/arm/'work'
                    self.assertEqual({p.name:p.read_text() for p in work.iterdir()}, files)
                self.assertFalse(check(task,work)[0])
                for name, text in fixes[task].items(): (work/name).write_text(text)
                self.assertEqual(check(task,work),(True,'pass'))

    def test_failed_costs_nulls_and_no_overwrite(self):
        for task, usd in [('edit',2), ('repair',3)]:
            key='001/'+task+'/A'
            path=self.root/key/'metrics.json'
            m=json.loads(path.read_text()); m['costUsd']=usd; path.write_text(json.dumps(m))
            if task=='edit':
                (self.root/key/'work/table.py').write_text('def split(row,delimiter=";"): return row.split(delimiter)')
            self.assertEqual(evaluate(self.root,key)['accepted'],task=='edit')
        with self.assertRaises(FileExistsError): evaluate(self.root,key)
        r=summarize(self.root); self.assertFalse(r['complete']); self.assertEqual(len(r['missing']),38)
        self.assertEqual(r['arms']['A']['costPerAcceptedUsd'],5)
        self.assertEqual(r['arms']['A']['acceptanceRate'],0.5)
        self.assertIsNone(r['arms']['A']['medianE2eSeconds'])
        self.assertIsNone(r['arms']['B']['costPerAcceptedUsd'])
        evaluate(self.root,'001/debug/A')
        self.assertIsNone(summarize(self.root)['arms']['A']['costPerAcceptedUsd'])

    def test_timeout_is_rejected_even_if_patch_passes(self):
        trial = self.root/'001/edit/A'
        (trial/'work/table.py').write_text('def split(row,delimiter=";"): return row.split(delimiter)')
        path = trial/'metrics.json'
        metrics = json.loads(path.read_text()); metrics['runOutcome'] = 'timeout'
        path.write_text(json.dumps(metrics))
        result = evaluate(self.root,'001/edit/A')
        self.assertFalse(result['accepted']); self.assertEqual(result['reason'],'timeout')

    def test_protected_source(self):
        work=self.root/'001/repair/B/work'
        (work/'ratio.py').write_text('def percent(n,d): return n/d')
        self.assertIn('protected input changed',check('repair',work)[1])


if __name__=='__main__': unittest.main()
