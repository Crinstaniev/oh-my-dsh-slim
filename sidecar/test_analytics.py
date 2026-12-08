"""Reports exercise the collector's actual schema, not a shadow test schema."""
import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest

from analytics import feedback, report
from collector import APP_ID, SCHEMA, VERSION


class AnalyticsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'local #%?.db'
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.db.execute(f'PRAGMA application_id = {APP_ID}')
        self.db.execute(f'PRAGMA user_version = {VERSION}')
        self.now = time.time_ns() // 1_000_000 - 2000
        self.key = 'e' * 64

    def seed(self):
        self.db.execute('INSERT INTO sessions(session_key,created_ms,is_child) VALUES (?,?,0)', ('s', self.now))
        self.db.execute("INSERT INTO turns(session_key,turn,started_ms,ended_ms,status) VALUES ('s',1,?,?, 'completed')",
                        (self.now,self.now+100))
        self.db.execute("INSERT INTO direct_calls(call_key,session_key,turn,at_ms,model,total_tokens) "
                        "VALUES ('d','s',1,?,'m',11)", (self.now,))
        for key, phase, status, accepted, complete, at in (
            ('p','e2e','completed',1,None,self.now), ('w1','worker','failed',0,1,self.now),
            ('w2','worker','completed',1,0,self.now+100), ('old','e2e','completed',0,None,self.now-86400001)):
            self.db.execute('INSERT INTO attempts(attempt_key,session_key,plan_key,task_key,phase,kind,category,provider,'
                            'model,status,started_ms,ended_ms,accepted,complete,seq) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                            (key,'s',self.key if key != 'old' else 'd'*64,'t',phase,
                             'worker' if phase == 'worker' else None,'build','vendor','m',status,at,at+50,accepted,complete,1))
        for key, duration,cost in [('w1',60,0),('w2',100,None)]:
            self.db.execute('INSERT INTO routed_calls(attempt_key,ordinal,model_ms,estimated_cost_usd,total_tokens) '
                            'VALUES (?,0,?,?,10)', (key,duration,cost))
        self.db.commit()

    def test_window_cost_quality_and_scopes(self):
        self.seed()
        feedback(self.path, self.key, 'rejected')
        r = report(self.path, 1)
        self.assertEqual(len(r['recentPlans']), 1)
        self.assertEqual(r['recentPlans'][0], {'planKey':self.key,'startedMs':self.now,
                                             'humanFeedback':'rejected','verifierAccepted':True})
        direct = r['ordinary']
        self.assertEqual((direct['calls'],direct['activeSessions'],direct['turns']), (1,1,1))
        self.assertEqual(direct['tokens']['total_tokens']['total'], 11)
        self.assertEqual(direct['estimatedCostUsd']['unknown'], 1)
        self.assertEqual(direct['turnWallMs']['p95'], 100)
        route = r['routed']
        self.assertEqual(route['planVerifier'], {'pass':1,'fail':0,'unknown':0})
        self.assertEqual(route['planHumanFeedback']['rejected'], 1)
        self.assertEqual(route['reworkAttemptsInWindow'], 1)
        self.assertEqual(route['firstObservedAttemptVerifier']['fail'], 1)
        self.assertEqual(route['lastObservedAttemptVerifier']['pass'], 1)
        group, = route['byCategoryModel']
        self.assertEqual((group['category'],group['model'],group['calls']), ('build','m',2))
        self.assertEqual(group['attemptStatus'], {'failed':1,'completed':1})
        self.assertEqual(group['tokens']['total_tokens']['knownSum'],20)
        self.assertIsNone(group['tokens']['total_tokens']['total'])  # incompletely observed attempt
        self.assertEqual(group['estimatedCostUsd'], {'known':1,'unknown':1,'knownSum':0,'total':None})
        self.assertEqual(group['modelMs'], {'known':2,'unknown':0,'p50':60,'p95':100})
        self.assertEqual(group['ttftMs']['unknown'], 2)
        self.assertEqual(group['associatedPlanHumanFeedback']['rejected'], 1)  # not one vote per retry

    def test_fully_measured_zero_cost_and_missing_label(self):
        self.seed()
        self.db.execute("DELETE FROM routed_calls WHERE attempt_key='w2'")
        self.db.execute("DELETE FROM attempts WHERE attempt_key='w2'")
        self.db.execute("UPDATE routed_calls SET output_tokens=8,decode_ms=250,ttft_ms=5")
        self.db.execute("UPDATE attempts SET queued_ms=started_ms-10")
        self.db.commit()
        route = report(self.path,1)['routed']
        group, = route['byCategoryModel']
        self.assertEqual(group['estimatedCostUsd']['total'], 0)
        self.assertEqual(group['tokens']['total_tokens']['total'], 10)
        self.assertEqual(group['queueMs']['p95'], 10)
        self.assertEqual(group['ttftMs']['p50'], 5)
        self.assertEqual(group['observedDecodeTokensPerSecond'], 32)
        self.assertEqual(route['planHumanFeedback']['unlabeled'], 1)
        self.assertEqual(route['planHumanFeedback']['accepted'], 0)

    def test_feedback_correction_and_guardrails(self):
        self.seed()
        self.assertEqual(feedback(self.path,self.key,'rework')['outcome'], 'rework')
        feedback(self.path,self.key,'accepted')
        for key,outcome in [('f'*64,'accepted'), ('not a key','rework'), (self.key,'private free text')]:
            with self.assertRaises(ValueError):
                feedback(self.path,key,outcome)
        self.assertEqual(self.db.execute('SELECT * FROM feedback').fetchall(), [(self.key,'accepted')])

    def test_foreign_database_is_never_labeled(self):
        self.seed()
        self.db.execute('PRAGMA application_id = 0')
        with self.assertRaisesRegex(ValueError,'unrecognized'):
            feedback(self.path, self.key, 'accepted')
        self.assertEqual(self.db.execute('SELECT count(*) FROM feedback').fetchone(), (0,))

    def test_report_never_creates_or_changes_database(self):
        self.db.execute('CREATE TABLE private_data(transcript TEXT)')
        self.db.execute("INSERT INTO private_data VALUES ('never export me')")
        self.db.commit()
        before = self.path.read_bytes(), self.path.stat().st_mtime_ns
        result = report(self.path)
        self.assertEqual(result['recentPlans'], [])
        self.assertNotIn('never export me', json.dumps(result))
        self.assertEqual((self.path.read_bytes(),self.path.stat().st_mtime_ns), before)
        missing = self.path.with_suffix('.missing')
        for f in (lambda: report(missing), lambda: feedback(missing,self.key,'rework')):
            with self.assertRaises(sqlite3.OperationalError):
                f()
        self.assertFalse(missing.exists())
        for days in (True,0,-1,1.5,3651):
            with self.assertRaisesRegex(ValueError,'days'):
                report(self.path,days)


if __name__ == '__main__':
    unittest.main()
