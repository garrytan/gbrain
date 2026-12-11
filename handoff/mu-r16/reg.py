import sys
def insert(path, rows, header_pred):
    lines = open(path).read().split('\n')
    trail = lines[-1] == ''
    if trail: lines = lines[:-1]
    head = [l for l in lines if header_pred(l)]
    data = [l for l in lines if not header_pred(l)]
    keys = {l.split('\t')[0] for l in data}
    for r in rows:
        if r.split('\t')[0] in keys: print('dup', path, r); continue
        data.append(r)
    import functools
    data.sort(key=lambda l: l.split('\t')[0].encode())
    # keep header lines in original position (all at top)
    out = head + data
    open(path, 'w').write('\n'.join(out) + ('\n' if trail else ''))
new = [l.strip() for l in open('/var/tmp/mu16/new-parity.txt') if l.strip()]
insert('test/postgres-unit-arms.txt', new + ['test/known-as-of-as-preview.test.ts'], lambda l: l.startswith('#') or l == '')
insert('test/engine-parity/rust-served-set.tsv', [f + '\tserved' for f in new], lambda l: l.startswith('#') or l.startswith('file\t'))
