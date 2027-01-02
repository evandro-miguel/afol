import subprocess, os, tempfile, shutil, json
env={**os.environ,'GIT_CONFIG_NOSYSTEM':'1','HOME':'/tmp/r23home'}
def run(afol,args,cwd):
    r=subprocess.run([afol]+args,cwd=cwd,capture_output=True,text=True,env=env,timeout=120)
    return r.returncode,((r.stdout or '')+(r.stderr or ''))
def fixture(afol,init_afol):
    d=tempfile.mkdtemp(prefix='r24wk-')
    subprocess.run(['git','init','-q'],cwd=d,capture_output=True)
    subprocess.run(['git','-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','i'],cwd=d,capture_output=True)
    rc,_=run(init_afol,['init','--no-input'],d)
    if rc!=0: run(init_afol,['init'],d)
    open(d+'/proof.txt','w').write('proof\n')
    rc,out=run(afol,['new','w','-t','T-01 task','--no-spec-required','--reason','t'],d)
    import re
    m=re.search(r'session created: (\S+)',out)
    sid=m.group(1) if m else None
    run(afol,['st','T-01','--session',sid],d)
    return d,sid
out={}
for tag,afol in [('old','/tmp/r23oldafol/afol'),('base','/tmp/r24baseafol/afol'),('branch','/tmp/r24newafol/afol')]:
    rows=[]
    for cmd in ['head proof.txt','printf PASS']:
        d,sid=fixture(afol,'/tmp/r23oldafol/afol')
        # WITH session flags this time (the honest rerun)
        rc,text=run(afol,['done','T-01','--session',sid,'-x',cmd],d)
        rows.append({'cmd':cmd,'rc':rc,'tail':text[-160:]})
        shutil.rmtree(d,ignore_errors=True)
    out[tag]=rows
    for r in rows: print(tag,r['cmd'],'rc',r['rc'],'|',r['tail'][-90:].replace(chr(10),'|'))
json.dump(out,open('/tmp/r24weak.json','w'),indent=1)
