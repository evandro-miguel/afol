"""
project-proof-shapes — Job 2 measurement, read-only on project copies.

SORTING RULE (written before counting, fixed):
- WEAK: the command only prints a version/help, reads or probes files without
  executing project logic: --version/--help/-v, cat/head/tail/ls/tree, echo,
  true/pwd/cd, test -f/-s/-d/-e/-r, git log/status/diff/show alone, wc, file,
  or a bare interpreter version probe like `python3 --version`.
- REAL: the command runs the project's own build/test/lint/validation
  machinery: pytest, bun/npm/pnpm test or run build|test|lint|check|validate,
  just/make with test-like targets, project scripts under scripts/ or tools/
  with validate|check|test|qa|verify in the name, cargo/go test, docker run,
  or the afol validate/evidence-chain gates.
- PARTIAL: everything else — something executes but it is not clearly the
  project's check: one-off interpreter probes (python3 -c, node -e, bun -e),
  grep/rg assertions, sqlite queries, ad-hoc file comparisons, curl probes.

Input: copies dir. Output: two tables, counts and command shapes only.
"""
import json, os, re, sys
from pathlib import Path
from collections import Counter

COPIES = Path(sys.argv[1] if len(sys.argv) > 1 else '/tmp/r22seeds')

WEAK_PREFIX = ('cat ', 'head ', 'tail ', 'ls ', 'ls\n', 'tree ', 'echo ', 'true', 'pwd', 'cd ',
               'wc ', 'file ', 'git log', 'git status', 'git diff', 'git show', 'test ')
WEAK_RE = [
    re.compile(r'^\S*--version\b'), re.compile(r'^\S*--help\b'), re.compile(r'^\S+ -v\b'),
    re.compile(r'^(python3?|node|bun|ruby|pwsh|powershell)(\.exe)? --version'),
    re.compile(r'^(cat|head|tail|ls|tree|echo|true|pwd|wc|file)(\s|$)'),
    re.compile(r'^test +-'),
    re.compile(r'^git +(log|status|diff|show|rev-parse)\b'),
]
REAL_RE = [
    re.compile(r'\bpytest\b'), re.compile(r'\bbun test\b'), re.compile(r'\b(npm|pnpm|yarn|bun) run (test|build|lint|check|validate|typecheck|qa)'),
    re.compile(r'\b(cargo|go) test\b'), re.compile(r'\bjust \S*(test|check|validate|qa|verify)'),
    re.compile(r'\bmake \S*(test|check)'), re.compile(r'docker run'),
    re.compile(r'\bafol (validate|v |ck|evidence-chain)'),
    re.compile(r'(validate|verify|check|test|qa)[\w.-]*\.(sh|py|ts|js|ps1)\b'),
    re.compile(r'\b(scripts|tools|ci)/\S*(validate|check|test|qa|verify)'),
    re.compile(r'\bruff\b|\bmypy\b|\btsc\b|\bbiome\b|\boxlint\b|\beslint\b|\bpylint\b'),
]
PARTIAL_RE = [
    re.compile(r'^(python3?|node|bun) +-'), re.compile(r'^(grep|rg)\b'),
    re.compile(r'^sqlite3?\b'), re.compile(r'^curl\b'), re.compile(r'^diff\b'),
]

def shape(cmd):
    # normalize: first tokens, no paths/args details
    c = cmd.strip()
    c = re.sub(r'&&.*', '', c).strip()
    toks = c.split()
    if not toks: return '(empty)'
    return ' '.join(toks[:3])[:60]

def classify(cmd):
    for r in REAL_RE:
        if r.search(cmd): return 'real'
    for r in WEAK_RE:
        if r.search(cmd): return 'weak'
    for r in PARTIAL_RE:
        if r.search(cmd): return 'partial'
    return 'partial'

def detect_stack(proj):
    st = []
    if (proj/'package.json').exists(): st.append('node/bun')
    if list(proj.glob('requirements*.txt')) or (proj/'pytest.ini').exists() or (proj/'pyproject.toml').exists(): st.append('python')
    if list(proj.glob('*.sln')) or (proj/'global.json').exists(): st.append('dotnet')
    if (proj/'project.godot').exists(): st.append('godot')
    if (proj/'default.project.json').exists(): st.append('roblox')
    if list(proj.glob('**/*.ps1'))[:1]: st.append('powershell-scripts')
    if (proj/'Cargo.toml').exists(): st.append('rust')
    return st or ['(none detected)']

def available_checks(proj):
    out = []
    pj = proj/'package.json'
    if pj.exists():
        try:
            scripts = json.loads(pj.read_text(errors='replace')).get('scripts', {})
            testish = [k for k in scripts if re.search(r'test|build|lint|check|validate|qa', k)]
            if testish: out.append('package.json scripts: ' + ','.join(sorted(testish)[:6]))
        except Exception: pass
    if list(proj.glob('tests/')) or (proj/'pytest.ini').exists(): out.append('pytest suite dir')
    shs = [p for p in proj.glob('scripts/*') if re.search(r'validate|check|test|qa|verify', p.name)]
    if shs: out.append('scripts/: ' + ','.join(p.name for p in shs[:4]))
    return out or ['(none found)']

def declared_validation_commands(proj):
    idx = proj/'.afol/adm/hooks/index.json'
    if not idx.exists(): return 0
    try:
        data = json.loads(idx.read_text(errors='replace'))
    except Exception: return 0
    n = 0
    for h in data.get('hooks', []):
        vc = (h.get('contributions') or {}).get('validation_commands') or []
        n += len(vc)
    return n

rows = []
evidence = []  # (project, ts, session, task, command)
for proj in sorted(COPIES.iterdir()):
    if not proj.is_dir(): continue
    rows.append({
        'project': proj.name,
        'stack': detect_stack(proj),
        'checks': available_checks(proj),
        'declared': declared_validation_commands(proj),
    })
    for ledger in [proj/'.afol/data/events/events.jsonl']:
        if not ledger.exists(): continue
        try:
            for line in ledger.open(errors='replace'):
                try: ev = json.loads(line)
                except Exception: continue
                if ev.get('type') == 'workbench.record_evidence' and ev.get('result') == 'passed' and ev.get('command'):
                    evidence.append((proj.name, ev.get('ts',''), ev.get('session',''), ev.get('taskId',''), ev['command']))
        except Exception: pass

# one proof per task: the LAST passed evidence of each (project, session, task);
# only tasks in sessions that closed; order by the task's last evidence ts.
closed = set()
for proj in sorted(COPIES.iterdir()):
    ledger = proj/'.afol/data/events/events.jsonl'
    if not ledger.exists(): continue
    try:
        for line in ledger.open(errors='replace'):
            try: ev = json.loads(line)
            except Exception: continue
            if ev.get('type') in ('workbench.close', 'workbench.discard') and ev.get('session'):
                closed.add((proj.name, ev['session']))
    except Exception: pass

per_task = {}
for name, ts, sess, task, cmd in evidence:
    if (name, sess) not in closed: continue
    key = (name, sess, task or '')
    if key not in per_task or ts >= per_task[key][0]:
        per_task[key] = (ts, cmd)

tasks = sorted(per_task.items(), key=lambda kv: kv[1][0])
last100 = [(k[0], v[0], k[1], k[2], v[1]) for k, v in tasks[-100:]]
per_project = Counter()
per_class = Counter()
weak_shapes = Counter()
for name, ts, sess, task, cmd in last100:
    cls = classify(cmd)
    per_project[(name, cls)] += 1
    per_class[cls] += 1
    if cls == 'weak': weak_shapes[shape(cmd)] += 1

print('== table 1: per project ==')
for r in rows:
    print(f"{r['project']}: stack={'+'.join(r['stack'])} declared_validation_commands={r['declared']} checks={'; '.join(r['checks'])[:120]}")
print()
print(f'== table 2: last {len(last100)} passed-evidence commands, classified ==')
print('total:', dict(per_class))
projects = sorted({e[0] for e in last100})
for p in projects:
    c = {cls: per_project.get((p, cls), 0) for cls in ('real','partial','weak')}
    print(f'{p}: real={c["real"]} partial={c["partial"]} weak={c["weak"]}')
print()
print('== 5 commonest weak shapes (in the last-100 sample) ==')
for sh, n in weak_shapes.most_common(5):
    print(f'{n}x {sh}')

# full-history companion table: every closed-task proof, per project
print()
print('== companion: ALL closed-task proofs in copy history, per project ==')
all_cls = {}
all_weak = Counter()
for (name, sess, task), (ts, cmd) in per_task.items():
    cls = classify(cmd)
    all_cls.setdefault(name, Counter())[cls] += 1
    if cls == 'weak': all_weak[shape(cmd)] += 1
for name in sorted(all_cls):
    c = all_cls[name]
    print(f'{name}: real={c.get("real",0)} partial={c.get("partial",0)} weak={c.get("weak",0)} total={sum(c.values())}')
print()
print('== 5 commonest weak shapes over ALL history ==')
for sh, n in all_weak.most_common(5):
    print(f'{n}x {sh}')
COMPANION = ({name: dict(c) for name, c in all_cls.items()}, all_weak.most_common(10))

out = {'projects': rows, 'class_totals': dict(per_class), 'weak_shapes': weak_shapes.most_common(10),
       'per_project': {p: {cls: per_project.get((p, cls), 0) for cls in ('real','partial','weak')} for p in projects},
       'sample_size': len(last100)}
json.dump(out, open('/tmp/r35proof.json','w'), indent=1)

out['all_history'], out['all_weak_shapes'] = COMPANION
json.dump(out, open('/tmp/r35proof.json','w'), indent=1)
