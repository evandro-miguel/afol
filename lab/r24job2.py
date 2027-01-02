import subprocess, os, shutil, sys, re, json, tempfile

env0={**os.environ,'GIT_CONFIG_NOSYSTEM':'1','HOME':'/tmp/r23home'}

def run_cmd(afol,args,cwd):
    r=subprocess.run([afol]+args,cwd=cwd,capture_output=True,text=True,env=env0,timeout=300)
    return r.returncode,((r.stdout or '')+(r.stderr or ''))

def drive_task(afol,proj):
    """An agent that knows only the main help page and what each command
    prints. It makes the small change: append one line to a notes file,
    from `new` to `close`. Returns counters."""
    calls=0; failed=0; help_calls=0; bytes_printed=0
    transcript=[]
    def call(args):
        nonlocal calls,failed,bytes_printed
        rc,out=run_cmd(afol,args,proj)
        calls+=1; bytes_printed+=len(out)
        if rc!=0: failed+=1
        transcript.append({'args':args,'rc':rc,'out_tail':out[-200:]})
        return rc,out
    def helpcall(cmd):
        nonlocal help_calls
        help_calls+=1
        return call(['help',cmd])
    def repair(args,rc,out,tailfix=None):
        """repair policy using only printed output; returns final (rc,out) or None."""
        tried=0
        while rc!=0 and tried<6:
            tried+=1
            lines=[l.split('next: ',1)[1].strip() for l in out.splitlines() if l.startswith('next: afol')]
            if lines:
                import shlex
                try: nxt=shlex.split(lines[0])[1:]  # drop leading 'afol'
                except ValueError: nxt=lines[0].split()[1:]
                # placeholders the agent must fill from what it knows
                nxt=[('x' if a in ('<theme>','"<theme>"') else a) for a in nxt]
                nxt=[a.replace('<why>','retry').replace('<task>','task') for a in nxt]
                rc,out=call(nxt)
                continue
            m=re.search(r'did you mean (--\S+)\?',out)
            if m:
                bad=re.search(r'Unknown \S+ argument: (\S+)',out)
                if bad:
                    args=[m.group(1) if a==bad.group(1) else a for a in args]
                    rc,out=call(args); continue
            low=out.lower()
            if 'missing --session' in low and sid[0]:
                args=args+['--session',sid[0]]
                rc,out=call(args); continue
            if 'missing --task-id' in low:
                args=args+['--task-id','T-01']
                rc,out=call(args); continue
            if 'missing' in low and 'verification' in low or 'requires a check' in low or '-x' in low:
                args=args+['-x','test -f notes.md']
                rc,out=call(args); continue
            # no usable guidance: the agent reads help, then applies the
            # first usage-shaped fix it can
            hrc,hout=helpcall(args[0] if args else '')
            # after help the agent adds the flags help always shows first:
            if '--task-id' in hout and '--task-id' not in args:
                args=args+['--task-id','T-01']
            elif '--session' in hout and '--session' not in args and sid[0]:
                args=args+['--session',sid[0]]
            elif '-x' in hout or '--test' in hout:
                if '-x' not in args: args=args+['-x','test -f notes.md']
            else:
                break
            rc,out=call(args)
        return rc,out

    sid=[None]
    # --- new: agent types the minimal form first
    rc,out=call(['new','small-change'])
    if rc!=0:
        rc,out=repair(['new','small-change'],rc,out)
    m=re.search(r'session created: (\S+)',out)
    if m: sid[0]=m.group(1)
    if not sid[0]:
        # agent never got a session: give up early, count honestly
        return {'calls':calls,'failed':failed,'help':help_calls,'bytes':bytes_printed,'closed':False,'transcript':transcript}
    # --- start the task
    rc,out=call(['st'])
    if rc!=0: rc,out=repair(['st'],rc,out)
    # --- the small change
    with open(os.path.join(proj,'notes.md'),'a') as f: f.write('one small change\n')
    # --- done
    rc,out=call(['done'])
    if rc!=0: rc,out=repair(['done'],rc,out)
    # --- close
    rc,out=call(['close'])
    if rc!=0: rc,out=repair(['close'],rc,out)
    closed = rc==0
    return {'calls':calls,'failed':failed,'help':help_calls,'bytes':bytes_printed,'closed':closed,'transcript':transcript}

def prep(seed):
    d=tempfile.mkdtemp(prefix='r24j2-')
    subprocess.run(['cp','-a',seed+'/.',d+'/'],check=True)
    return d

def main():
    versions={
      'old-6861ca1':'/tmp/r23oldafol/afol',
      'base-b2998db7':'/tmp/r24baseafol/afol',
      'branch':'/tmp/r24newafol/afol',
    }
    seeds={'dev-lab':'/tmp/r22seeds/dev-lab','Logs_Obsidian':'/tmp/r22seeds/Logs_Obsidian'}
    table={}
    for sname,seed in seeds.items():
        for vname,afol in versions.items():
            d=prep(seed)
            try:
                r=drive_task(afol,d)
            except Exception as e:
                r={'error':str(e)[:120]}
            table[f'{sname}/{vname}']={k:v for k,v in r.items() if k!='transcript'}
            json.dump(r,open(f'/tmp/r24j2-{sname}-{vname}.json','w'),indent=1)
            shutil.rmtree(d,ignore_errors=True)
            print(f'{sname}/{vname}:',table[f'{sname}/{vname}'])
    json.dump(table,open('/tmp/r24job2-table.json','w'),indent=1)

if __name__=='__main__':
    main()
