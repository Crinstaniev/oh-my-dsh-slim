"""Synthetic v4 host envelopes only. Never resolve a live session path."""
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from contextlib import closing

from collector import collect, frames

HEADER = dict(type='session',version=4,id='private-session',createdAt=100,isSeeded=False,delegationDepth=0,cwd='/private/workspace')
LEDGER = 'plugin:oh-my-dsh-slim/task-ledger-v1'


def row(seq, typ, **data):
    return dict(type=typ,time=100+seq,seq=seq,data=data,**({'ignorable':True} if typ==LEDGER else {}))


def lines(*rows):
    return b''.join((json.dumps(r)+'\n').encode() for r in rows)


class Collector(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name); self.src=self.base/'source'; self.db=self.base/'state'/'history.db'
        self.log=self.src/'--project--'/'id'/'session.v4.jsonl'; self.log.parent.mkdir(parents=True)

    def scan(self, backfill=False):
        return collect(self.src,self.db,backfill)

    def query(self,sql):
        with closing(sqlite3.connect(self.db)) as db: return db.execute(sql).fetchall()

    def test_enrollment_partial_restart_and_new_file(self):
        old=row(0,'turn/start',turn=1); new=lines(row(1,'turn/end',turn=1,reason={'kind':'completed'}))
        self.log.write_bytes(lines(HEADER,old)+new[:-2]); self.scan()
        self.assertEqual(self.query('SELECT * FROM sessions'),[])
        with self.log.open('ab') as f: f.write(new[-2:])
        self.assertEqual(self.scan()['events'],1)
        self.assertEqual(self.query('SELECT started_ms,ended_ms,status FROM turns'),[(None,101,'completed')])
        self.assertEqual(self.scan()['events'],0)
        other=self.src/'new'/'session.v4.jsonl'; other.parent.mkdir(); when=self.query('SELECT enrolled_ms FROM sources')[0][0]
        other.write_bytes(lines(dict(HEADER,id='new',createdAt=when+2),dict(old,time=when+3)))
        self.assertEqual(self.scan()['events'],1)
        self.assertEqual(self.query('SELECT count(*) FROM turns'),[(2,)])

    def test_reenable_never_backfills_disabled_activity(self):
        import time
        now = time.time_ns()//1000000
        def event(seq, delta):
            return dict(row(seq,'assistant/message',usage={'totalTokens':seq}),time=now+delta)
        self.log.write_bytes(lines(HEADER,event(1,-10),event(2,1)))
        collect(self.src,self.db,active_since=now)
        with self.log.open('ab') as f:
            f.write(lines(event(3,2),event(4,4),dict(row(5,LEDGER,ownerSessionId=HEADER['id'],phase='worker',
                taskId='x',attemptId='y',startedAtMs=now+2),time=now+5)))
        # Updating a real file with synthetic future timestamps: align its physical mtime too.
        import os
        os.utime(self.log,ns=((now+5)*1000000,(now+5)*1000000))
        collect(self.src,self.db,active_since=now+3)
        self.assertEqual(self.query('SELECT total_tokens FROM direct_calls ORDER BY at_ms'),[(2,),(4,)])
        self.assertEqual(self.query('SELECT count(*) FROM attempts'),[(0,)])

    def test_direct_and_routed_are_separate_and_private(self):
        usage=dict(inputTokens=3,outputTokens=4,cacheReadTokens=2,cacheWriteTokens=0,reasoningTokens=1)
        msg=dict(turn=1,step=0,message={'source':{'provider':'api','model':'alpha'},'content':'private-prompt'},usage=usage)
        w=dict(taskId='private-task',attemptId='private-attempt',parentTaskId='private-plan',ownerSessionId=HEADER['id'],
               phase='worker',attemptKind='review',startedAtMs=101,role='oracle',reason='review:x:explicit-fallback')
        final=dict(w,status='rejected',endedAtMs=110,accepted=False,measurement={'complete':True,'calls':[dict(usage,modelMs=4,ttftMs=1,decodeMs=3)]})
        rows=[row(0,'turn/start',turn=1),row(1,'assistant/message',**msg),row(2,'assistant/attempt',turn=1,step=1,
              stream=[{'type':'chunk','chunk':{'type':'usage','usage':{'totalTokens':7}}}]),row(3,LEDGER,**dict(w,status='running')),
              row(4,LEDGER,**final),row(5,LEDGER,**dict(final,ownerSessionId='foreign')),row(6,'turn/end',turn=1,reason={'kind':'error'})]
        self.log.write_bytes(lines(HEADER,*rows)); self.assertEqual(self.scan(True)['errors'],0)
        # A copied log and older attempt snapshots may never undo terminal status or duplicate calls.
        dup=self.src/'copy'/'session.v4.jsonl'; dup.parent.mkdir(); dup.write_bytes(lines(HEADER,*rows[:-2]))
        self.scan()
        self.assertEqual(self.query('SELECT total_tokens FROM direct_calls ORDER BY at_ms'),[(9,),(7,)])
        self.assertEqual(self.query('SELECT total_tokens,model_ms,ttft_ms,decode_ms FROM routed_calls'),[(9,4,1,3)])
        self.assertEqual(self.query('SELECT fallback,status,accepted,kind FROM attempts'),[(1,'rejected',0,'review')])
        self.assertEqual(self.query('SELECT started_ms,ended_ms,status FROM turns'),[(100,106,'error')])
        for needle in (b'private-prompt',b'private-session',b'private-task',b'private-attempt',b'private-plan',b'/private/workspace',bytes(self.src)):
            self.assertNotIn(needle,self.db.read_bytes())
        self.assertEqual(self.db.stat().st_mode & 0o777,0o600)

    def test_enrollment_mid_seed_excludes_inherited_events(self):
        h=dict(HEADER,isSeeded=True,delegationDepth=1)
        self.log.write_bytes(lines(h,row(0,'assistant/message',turn=1,usage={'totalTokens':100})))
        self.scan()
        with self.log.open('ab') as f:
            f.write(lines(row(1,'assistant/message',turn=1,usage={'totalTokens':80}),
                          row(2,'session/end-seed',inherited=True),row(3,'assistant/message',turn=2,usage={'totalTokens':5})))
        self.scan()
        self.assertEqual(self.query('SELECT turn,total_tokens FROM direct_calls'),[(2,5)])

    def test_fork_prefix_uses_last_marker(self):
        h=dict(HEADER,isSeeded=True,delegationDepth=1,origin='subagent'); marker=lambda seq: row(seq,'session/end-seed',inherited=True)
        call=lambda seq: row(seq,'assistant/message',turn=1,usage={'totalTokens':seq})
        self.log.write_bytes(lines(h,call(0),marker(1),call(2),marker(3),call(4))); self.scan(True)
        self.assertEqual(self.query('SELECT total_tokens FROM direct_calls'),[(4,)])
        self.assertEqual(self.query('SELECT is_child FROM sessions'),[(1,)])

    @unittest.skipUnless(frames.ZSTD_AVAILABLE,'stdlib zstd not available')
    def test_compressed_checkpoint_uses_complete_frames(self):
        z=self.log.with_suffix('.jsonl.zstd'); enc=frames.zstd.compress
        h=enc(lines(HEADER)); b=enc(lines(row(0,'turn/start',turn=1),row(1,'turn/end',turn=1,reason={'kind':'completed'})))
        z.write_bytes(h+b[:-3]); self.scan(True)
        self.assertEqual(self.query('SELECT pos FROM cursors'),[(len(h),)])
        with z.open('ab') as f: f.write(b[-3:])
        self.assertEqual(self.scan()['events'],2)
        self.assertEqual(self.query('SELECT pos FROM cursors'),[(len(h+b),)])

    def test_scope_invalid_rows_and_schema_refusal(self):
        external=self.base/'elsewhere'; external.mkdir(); (external/'session.v4.jsonl').write_bytes(lines(HEADER))
        (self.src/'symlink-dir').symlink_to(external); self.log.symlink_to(external/'session.v4.jsonl')
        (self.src/'anything.jsonl').write_bytes(lines(HEADER)); self.assertEqual(self.scan(True)['files'],0)
        self.log.unlink(); self.log.write_bytes(lines(HEADER)+b'{oops}\n'+lines(row(1,'turn/start',turn=2)))
        self.assertEqual(self.scan()['errors'],1); self.assertEqual(self.query('SELECT turn FROM turns'),[(2,)])
        with closing(sqlite3.connect(self.db)) as db: db.execute('PRAGMA user_version=99')
        with self.assertRaisesRegex(ValueError,'unsupported'): self.scan()
        with self.assertRaisesRegex(ValueError,'symlinks'): collect(self.src/'symlink-dir',self.db)
        bad=self.base/'link.db'; bad.symlink_to(self.db)
        with self.assertRaisesRegex(ValueError,'symlinks'): collect(self.src,bad)
