#!/usr/bin/env python3
"""Measure PSS/USS separately for controller and Chromium, in an isolated unit."""
import collections,json,os,pathlib,subprocess,sys,time
ROOT=pathlib.Path(__file__).resolve().parent
def descendants(pid):
    children=collections.defaultdict(list); comm={}
    for path in pathlib.Path('/proc').iterdir():
        if not path.name.isdigit():continue
        try:
            s=(path/'stat').read_text();i=s.rfind(')');fields=s[i+2:].split()
            p=int(path.name);children[int(fields[1])].append(p);comm[p]=s[s.index('(')+1:i]
        except (OSError,ValueError,IndexError):pass
    result=[(pid,False)]
    for p,b in result:
        for c in children[p]:result.append((c,b or comm.get(c,'').startswith(('chrome','chromium'))))
    return result
def sample(pid):
    groups={'controller':{'pss_mib':0,'uss_mib':0,'processes':0},'chromium':{'pss_mib':0,'uss_mib':0,'processes':0}}
    for p,b in descendants(pid):
        try:
            data={}
            for line in pathlib.Path(f'/proc/{p}/smaps_rollup').read_text().splitlines():
                if ':' in line:
                    k,v=line.split(':',1)
                    if k in ('Pss','Private_Clean','Private_Dirty'):data[k]=int(v.split()[0])
            group=groups['chromium' if b else 'controller']
            group['pss_mib']+=data['Pss']/1024
            group['uss_mib']+=(data.get('Private_Clean',0)+data.get('Private_Dirty',0))/1024
            group['processes']+=1
        except (OSError,ValueError,KeyError):pass
    return {k:{name:round(v,2) for name,v in vals.items()} for k,vals in groups.items()}
def available_mib():
    for line in pathlib.Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):return int(line.split()[1])/1024
    return 0
def run(mode,cmd):
    # Don't inherit any live DOMBrowser env/config/profile.
    env={k:v for k,v in os.environ.items() if not k.startswith(('DOM_MIRROR_','CLIENT_FIRST_','MCP_'))}
    env.update(DOM_MIRROR_MAX_SESSIONS='25',DOM_MIRROR_MAX_SESSIONS_PER_OWNER='25',
               DOM_MIRROR_ADMISSION='1',DOM_MIRROR_CHROME_IDLE_MS='30000',GOMAXPROCS='2')
    p=subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env=env)
    try:
        for line in p.stdout:
            try:row=json.loads(line)
            except ValueError:
                print(mode+': '+line.rstrip(),file=sys.stderr,flush=True);continue
            if row.get('kind')!='stage':continue
            row.update(mode=mode,**sample(p.pid),host_available_mib=round(available_mib(),1))
            print(json.dumps(row),flush=True)
            if available_mib()<12288:
                raise RuntimeError('Host free memory reserve reached; abort')
            p.stdin.write('\n');p.stdin.flush()
        if p.wait()!=0:raise RuntimeError(mode+' failed')
    finally:
        if p.poll() is None:p.terminate();p.wait(timeout=15)
if __name__=='__main__':
    if available_mib()<20000:sys.exit('Insufficient memory headroom for benchmark')
    run('node',['node','--expose-gc',str(ROOT/'node-engine.mjs')])
    run('go',[os.environ['BENCH_GO_BIN']])
