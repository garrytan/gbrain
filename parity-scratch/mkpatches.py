import sys,subprocess,os
p='test/engine-parity/edge-inputs.test.ts'
base=open(p,encoding='utf-8').read()
out='/var/tmp/ra/parity-scratch/findings/'
def emit(name, new):
    open(p,'w',encoding='utf-8').write(new)
    d=subprocess.run(['git','diff','--',p],capture_output=True,text=True).stdout
    open(out+name,'w',encoding='utf-8').write(d)
    open(p,'w',encoding='utf-8').write(base)
    print(name, len(d.splitlines()))
# 1 leading BOM
a="const PAGE_TEXTS: Array<[string, string]> = [\n"
assert a in base
emit('01-leading-bom-pglite-drops-it.patch', base.replace(a, a+"  ['leading BOM', `${BOM}start`],\n",1))
# 2 lone surrogate page hash
a="  for (const [label, text] of PAGE_TEXTS) {\n    parityTest(\n      `page text round-trips"
assert a in base
emit('02-lone-surrogate-content-hash-rust.patch', base.replace(a, a.replace('PAGE_TEXTS','EDGE_TEXTS'),1))
# 3 NaN frontmatter
a="  // Tags are stored, deduplicated"
nan="""  parityTest(
    'frontmatter NaN is stored the same on every arm',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      const written = await settle(() => engine.putPage('notes/edge-nan', page('Not a number', { frontmatter: { not_a_number: NaN, list: [NaN, 1] } })));
      const read = await engine.getPage('notes/edge-nan');
      if (typeof written === 'string' || !read) return { written: typeof written === 'string' ? written : 'ok', read: read && 'found' };
      return { text: JSON.stringify(read.frontmatter), hash: read.content_hash };
    },
  );

"""
assert a in base
emit('03-frontmatter-nan-rust-refuses.patch', base.replace(a, nan+a,1))
# 4 slug lookup spelling
a="  const slugs: Array<[string, string]> = [\n"
assert a in base
emit('04-getpage-slug-spelling-rust-normalizes-lookup.patch', base.replace(a, a+"    ['ASCII capitals', 'notes/Edge-Upper'],\n    ['dotted capital I', `notes/${DOTTED_CAPITAL_I}edge`],\n    ['Kelvin sign', `notes/${KELVIN}edge`],\n    ['NFD', `notes/${NFD}`],\n",1))
