#!/usr/bin/env python3
"""res.py FILE IDX MODE [TEXTFILE]: resolve conflict hunk IDX (0-based) in FILE. MODE: ours|theirs|both|theirs-ours|text (TEXTFILE content)."""
import sys,re
f,idx,mode=sys.argv[1],int(sys.argv[2]),sys.argv[3]
s=open(f).read()
pat=re.compile(r'^<<<<<<< [^\n]*\n(.*?)^(?:\|\|\|\|\|\|\| [^\n]*\n.*?)?^=======\n(.*?)^>>>>>>> [^\n]*\n', re.S|re.M)
ms=list(pat.finditer(s))
m=ms[idx]
o,t=m.group(1),m.group(2)
r={'ours':o,'theirs':t,'both':o+t,'theirs-ours':t+o}.get(mode)
if mode=='text': r=open(sys.argv[4]).read()
s=s[:m.start()]+r+s[m.end():]
open(f,'w').write(s)
print(f, 'hunk', idx, mode, 'remaining', len(ms)-1)
