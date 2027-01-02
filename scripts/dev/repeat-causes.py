#!/usr/bin/env python3
"""Sort repeated identical evidence checks in real history into causes.

Usage: python3 scripts/dev/repeat-causes.py <copies-dir>
Each copy is one project folder with .afol/wb/<session>/.evidence.jsonl files.
Prints counts only — never task text, paths, or project content.
Causes: one check proving several tasks; re-proof of an already-passed check;
immediate retry after failure (<2 min gap); retry with long gap (edits between).
"""
import json, glob, os, sys
from collections import defaultdict
from datetime import datetime

def ts(e):
    try: return datetime.fromisoformat(e['created_at'].replace('Z','+00:00')).timestamp()
    except: return 0

copies = sys.argv[1] if len(sys.argv) > 1 else '/tmp/r22seeds'
causes = defaultdict(int)
per_project = defaultdict(lambda: defaultdict(int))
states = defaultdict(int)

for proj in sorted(os.listdir(copies)):
    base = f'{copies}/{proj}/.afol/wb'
    if not os.path.isdir(base): continue
    for f in glob.glob(base + '/*/.evidence.jsonl'):
        entries = []
        for line in open(f):
            try: entries.append(json.loads(line))
            except: pass
        entries.sort(key=ts)
        bykey = defaultdict(list)
        for i, e in enumerate(entries):
            if e.get('result') in ('passed', 'failed') and e.get('command'):
                bykey[(e.get('task_id'), e.get('command'))].append((i, e))
        cmd_tasks = defaultdict(set)
        for (t, c) in bykey: cmd_tasks[c].add(t)
        for (task, cmd), lst in bykey.items():
            for k in range(1, len(lst)):
                idx, e = lst[k]
                pidx, prev = lst[k - 1]
                gap = ts(e) - ts(prev)
                if len(cmd_tasks[cmd]) > 1:
                    cause = 'one check proving several tasks'
                elif prev.get('result') == 'passed':
                    cause = 're-proof of an already-passed check'
                    states[e.get('task_state') or '?'] += 1
                elif prev.get('result') == 'failed' and gap < 120:
                    cause = 'immediate retry after failure'
                elif prev.get('result') == 'failed':
                    cause = 'retry after failure with long gap'
                else:
                    cause = 'other'
                causes[cause] += 1
                per_project[proj][cause] += 1

print('total repeats:', sum(causes.values()))
print('| cause | count |')
print('|---|---|')
for c, n in sorted(causes.items(), key=lambda x: -x[1]):
    print(f'| {c} | {n} |')
print()
print('task_state at re-proof time:', dict(states))
print()
print('| project | top causes |')
print('|---|---|')
for p, cc in sorted(per_project.items()):
    top = sorted(cc.items(), key=lambda x: -x[1])[:2]
    print(f"| {p} | {', '.join(f'{c}: {n}' for c, n in top)} |")
