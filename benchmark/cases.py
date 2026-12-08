"""Pinned task inputs and evaluator assertions. Do not put this file in the agent workspace."""
# checks execute with the workspace on sys.path, in a fresh process per case.
CASES = {
    'edit': (
        'Change the default CSV delimiter to semicolon. Keep the explicit delimiter override.',
        {'table.py': 'def split(row, delimiter=","):\n    return row.split(delimiter)\n'},
        'from table import split\nassert split("x;;y") == ["x", "", "y"]\nassert split("x,y", ",") == ["x", "y"]'),
    'feature': (
        'Implement chunks(items, n): return a list of consecutive lists of length n (last may be shorter). Support iterators, empty input, and reject n <= 0 with ValueError.',
        {'batch.py': 'def chunks(items, n):\n    raise NotImplementedError\n'},
        'from batch import chunks\nassert chunks(iter(range(5)), 2) == [[0,1],[2,3],[4]]\nassert chunks([],3) == []\nfor n in (0,-2):\n    try: chunks([],n)\n    except ValueError: pass\n    else: raise AssertionError("nonpositive n")'),
    'multimodule': (
        'Add the min reducer to the reducer registry and make the public run(name, items) API case-insensitive. Preserve sum and KeyError for unknown reducers.',
        {'reducers.py': 'REDUCERS = {"sum": sum}\n', 'pipeline.py': 'from reducers import REDUCERS\ndef run(name, items):\n    return REDUCERS[name](items)\n'},
        'from reducers import REDUCERS\nfrom pipeline import run\nassert REDUCERS["min"]([0,-1]) == -1\nassert run("MIN",[4,2]) == 2\nassert run("Sum",[1,3]) == 4\ntry: run("other",[])\nexcept KeyError: pass\nelse: raise AssertionError("unknown reducer")'),
    'explore': (
        'Trace report rendering from api.py to the leaf function. Without editing any source, write answer.json as an array of file:function strings in call order.',
        {'api.py': 'from views import card as render\ndef report(s): return render(s)\n', 'views.py': 'from text import compact\ndef card(s): return compact(s)\n', 'text.py': 'def compact(s): return s.strip()\n'},
        'import json\nassert json.loads(open("answer.json").read()) == ["api.py:report","views.py:card","text.py:compact"]'),
    'repair': (
        'The published percent API now returns an integer percentage, not a fraction. Fix the stale test assertion; do not change the implementation or delete/skip the test.',
        {'ratio.py': 'def percent(n,d): return round(100*n/d)\n', 'test_ratio.py': 'from ratio import percent\n\ndef test_half():\n    assert percent(1, 2) == 0.5\n'},
        'from test_ratio import test_half\ntest_half()\nimport test_ratio\ntest_ratio.percent = lambda n,d: 0.5\ntry: test_half()\nexcept AssertionError: pass\nelse: raise AssertionError("test still accepts obsolete value")'),
    'debug': (
        'Fix the cache: entries with the same key in different tenants must never collide. Expiry is exclusive (miss at deadline); overwriting an entry resets its deadline. Keep the public signatures.',
        {'keys.py': 'def cache_key(tenant, key): return key\n', 'cache.py': 'from keys import cache_key\nclass Cache:\n    def __init__(self): self.data = {}\n    def put(self,t,k,v,now,ttl): self.data[cache_key(t,k)] = (v,now+ttl)\n    def get(self,t,k,now):\n        item = self.data.get(cache_key(t,k))\n        return item[0] if item and now <= item[1] else None\n'},
        'from cache import Cache\nc=Cache(); c.put("a","b:c",1,0,2); c.put("a:b","c",2,0,5); c.put("z","b:c",3,1,8)\nassert c.get("a","b:c",1)==1 and c.get("a:b","c",2)==2\nassert c.get("a","b:c",2) is None\nc.put("a","b:c",4,2,10); assert c.get("a","b:c",11)==4 and c.get("z","b:c",9) is None'),
    'escalation': (
        'A prior worker tried sorting by event time and still failed reconciliation. Implement balance(events) using the ledger contract. Handle replay and corrections; never double-count ids. Do not modify the contract.',
        {'CONTRACT.txt': 'Events are (id, revision, amount). For each id the greatest revision wins, regardless of arrival order. Identical revisions are identical replays. Sum winning signed amounts.\n', 'ledger.py': 'def balance(events): return sum(amount for _,_,amount in events)\n'},
        'from ledger import balance\nfrom itertools import permutations\nrows=[("a",2,-4),("a",1,2),("b",0,8),("a",2,-4)]\nassert all(balance(iter(p))==4 for p in permutations(rows))\nassert balance([])==0'),
    'parallel': (
        'Two independent items: implement slug(s) (lowercase, join whitespace-separated words with a hyphen) and clamp(n, low, high) (inclusive; reject inverted bounds with ValueError).',
        {'labels.py': 'def slug(s): return s\n', 'bounds.py': 'def clamp(n, low, high): return n\n'},
        'from labels import slug\nfrom bounds import clamp\nassert slug(" Foo  BAr\tB ")=="foo-bar-b" and slug("  ")==""\nassert [clamp(i,2,4) for i in range(7)]==[2,2,2,3,4,4,4]\ntry: clamp(1,2,0)\nexcept ValueError: pass\nelse: raise AssertionError("inverted bounds")'),
}
# Non-target inputs whose exact contents form part of acceptance.
PROTECTED = {'explore': tuple(CASES['explore'][1]), 'repair': ('ratio.py',), 'escalation': ('CONTRACT.txt',)}
