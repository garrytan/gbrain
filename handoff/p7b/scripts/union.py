import re,sys
for p in sys.argv[2:]:
    s=open(p).read()
    s=re.sub(r'<<<<<<< HEAD\n(.*?)=======\n(.*?)>>>>>>> '+re.escape(sys.argv[1])+r'\n',lambda m:m.group(1)+m.group(2),s,flags=re.S)
    open(p,'w').write(s)
