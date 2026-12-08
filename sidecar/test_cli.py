import json
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).with_name('cli.py')


class Lifecycle(unittest.TestCase):
    def test_watch_lock_stop_resume(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d).resolve()/'sessions'; src.mkdir()
            state = Path(d).resolve()/'local'
            cmd = [sys.executable,'-B',str(CLI),'--state',str(state),'--variant','pilot']
            with subprocess.Popen(cmd+['watch','--source',str(src),'--interval','30'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as p:
                try:
                    self.assertTrue(select.select([p.stdout], [], [], 5)[0], 'watch must emit its first scan')
                    self.assertIsInstance(json.loads(p.stdout.readline()),dict)
                    busy = subprocess.run(cmd+['collect','--source',str(src)],capture_output=True,text=True,timeout=5)
                    self.assertNotEqual(busy.returncode,0); self.assertIn('already owns',busy.stderr)
                finally:
                    p.terminate(); p.wait(timeout=5)
            self.assertEqual(p.returncode,0)
            done=subprocess.run(cmd+['collect','--source',str(src)],capture_output=True,text=True,timeout=5)
            self.assertEqual(done.returncode,0,done.stderr)
            summary=subprocess.run(cmd+['report','--brief'],capture_output=True,text=True,timeout=5)
            self.assertEqual(summary.returncode,0,summary.stderr); self.assertIn('0 observed model calls',summary.stdout)
            self.assertEqual(state.stat().st_mode & 0o777,0o700)
            self.assertEqual((state/'pilot/usage.sqlite3').stat().st_mode & 0o777,0o600)

    def test_dont_collect_state_or_open_world_readable_state(self):
        with tempfile.TemporaryDirectory() as d:
            src=Path(d).resolve()/'src'; src.mkdir()
            bad=Path(d).resolve()/'bad'; bad.mkdir(); bad.chmod(0o755)
            for dest in [src/'state',bad]:
                proc=subprocess.run([sys.executable,'-B',str(CLI),'--state',str(dest),'collect','--source',str(src)],capture_output=True)
                self.assertNotEqual(proc.returncode,0); self.assertFalse((dest/'default/usage.sqlite3').exists())
