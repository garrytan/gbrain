import sys
src,tests,out=sys.argv[1:4]
rows=['\t'.join(['kind','file','pr_in_manifest_5ab084ec85','pr_it_needs','prs_involved','pinned_by'])]
for l in open(src):
    c=l.rstrip('\n').split('\t')
    if len(c)<5: continue
    rows.append('\t'.join(['source',c[0],c[1],c[2],'used by '+c[3],c[4]]))
for l in open(tests):
    c=l.rstrip('\n').split('\t')
    if len(c)<5: continue
    if c[2]=='NONE':
        rows.append('\t'.join(['test-no-pr',c[0],c[1],'NONE (split by case; each case lands with the latest PR whose members it needs)','needs '+c[3],c[4]]))
    else:
        rows.append('\t'.join(['test',c[0],c[1],c[2],'needs '+c[3],c[4]]))
open(out,'w').write('\n'.join(rows)+'\n')
