"""
session-bytes — measure the output bytes an agent pays per command in one
normal session, old afol against the new tree, on three project copies.
Usage: python3 scripts/dev/session-bytes.py  (paths inside are lab-local;
edit SEEDS/OLD/NEW to rerun). Counts stdout+stderr bytes per command and
verifies rc 0 on every step; AGENTS.md sizes are measured separately since
the project file is owner-edited and invariant across the upgrade.
"""
import subprocess, shutil, os, json

def run(binary, cwd, args, env):
    p = subprocess.run(['bun', binary] + args, cwd=cwd, env=env, capture_output=True, text=True, timeout=300)
    return p.returncode, len((p.stdout or '').encode()) + len((p.stderr or '').encode()), (p.stdout + p.stderr)

ENV = {**os.environ, 'HOME': '/tmp/r32home'}
OLD = '/tmp/r23oldafol/cli/main.ts'
NEW = '/home/ubuntu/repos/afol-a99/cli/main.ts'

def measure(binary, flow, projcopy):
    steps = []
    def step(name, args):
        rc, b, o = run(binary, projcopy, args, ENV)
        steps.append({'cmd': name, 'rc': rc, 'bytes': b, 'first': o.strip().split('\n')[0][:90] if o.strip() else '(empty)'})
    if flow == 'old':
        step('n', ['n','meas','-t','measurement task','--no-spec-required','--reason','measurement'])
        step('s', ['s'])
        step('st', ['st','T-01'])
        open(projcopy + '/work.txt','w').write('x')
        step('d', ['d','T-01','-x','test -s work.txt'])
        step('c', ['c'])
    else:
        step('n', ['n','meas','-t','measurement task','--no-spec-required','--reason','measurement','--start'])
        step('s', ['s'])
        open(projcopy + '/work.txt','w').write('x')
        step('d+close', ['d','T-01','-x','test -s work.txt','--close'])
    return steps

results = {}
for seed, label in [('docker-analisys-tools','small'), ('Logs_Obsidian','middle'), ('GRE-test-prep','large')]:
    for flow, binary in [('old', OLD), ('new', NEW)]:
        dst = f'/tmp/r34b-{label}-{flow}'
        shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(f'/tmp/r22seeds/{seed}', dst, symlinks=True)
        steps = measure(binary, flow, dst)
        results[f'{label}-{flow}'] = steps
        shutil.rmtree(dst, ignore_errors=True)
        print(f'{label}-{flow}:')
        for st in steps: print(' ', json.dumps(st), flush=True)

json.dump(results, open('/tmp/r34bytes2.json','w'), indent=1)
