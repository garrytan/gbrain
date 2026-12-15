import difflib,re
def merge_seq(a,b):
    sm=difflib.SequenceMatcher(None,a,b,autojunk=False); out=[]
    for op,i1,i2,j1,j2 in sm.get_opcodes():
        if op=='equal': out+=a[i1:i2]
        else:
            out+=a[i1:i2]; out+=[x for x in b[j1:j2] if x not in a and x not in out]
    # dedupe preserving order
    seen=set(); r=[]
    for x in out:
        if x not in seen: seen.add(x); r.append(x)
    return r
def merge_line(o,t,sep=', '):
    ind=re.match(r'\s*',o).group(0); oo=o.strip(); tt=t.strip()
    tail=''
    if oo.endswith(',') and tt.endswith(','): tail=','; oo=oo[:-1]; tt=tt[:-1]
    return ind+sep.join(merge_seq(oo.split(sep),tt.split(sep)))+tail
