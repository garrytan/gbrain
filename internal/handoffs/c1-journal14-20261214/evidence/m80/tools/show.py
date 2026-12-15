#!/usr/bin/env python3
import sys,re
pat=re.compile(r'^<<<<<<< [^\n]*\n(.*?)^(?:\|\|\|\|\|\|\| [^\n]*\n.*?)?^=======\n(.*?)^>>>>>>> [^\n]*\n', re.S|re.M)
W=int(sys.argv[1]) if sys.argv[1].isdigit() else 220
for f in sys.argv[2:]:
    s=open(f).read()
    for i,m in enumerate(pat.finditer(s)):
        ln=s[:m.start()].count('\n')+1
        print(f'##### {f} hunk {i} line {ln}')
        print('--- ours'); print('\n'.join(l[:W] for l in m.group(1).splitlines()))
        print('--- theirs'); print('\n'.join(l[:W] for l in m.group(2).splitlines()))
