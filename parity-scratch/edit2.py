import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()

# 1. frontmatter: three cases.
a = s.index("  // Frontmatter values and keys: integer-like keys, -0, NaN and odd text keys.")
b = s.index("  // Tags are stored, deduplicated and listed with the same text.")
fm = r"""  // Frontmatter keys: integer-like keys sort numerically in a JS object, odd text keys stay distinct.
  parityTest(
    'frontmatter keeps integer-like and odd text keys the same on every arm',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      const frontmatter = { '10': 'ten', '2': 'two', b: 'bee', [`${BOM}key`]: 'bom key', [`k${NEL}`]: 'nel key', [KELVIN]: 'kelvin key', [NFC]: 'nfc key', [NFD]: 'nfd key' };
      const written = await settle(() => engine.putPage('notes/edge-frontmatter', page('Frontmatter', { frontmatter })));
      const read = await engine.getPage('notes/edge-frontmatter');
      if (typeof written === 'string' || !read) return { written: typeof written === 'string' ? written : 'ok', read: read && 'found' };
      return { keys: Object.keys(read.frontmatter).map(units), text: JSON.stringify(read.frontmatter), hash: read.content_hash };
    },
  );

  // Frontmatter numbers: -0 stores as 0 and NaN as null in JSON, so every arm must answer the same.
  parityTest(
    'frontmatter -0 is stored the same on every arm',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      const written = await settle(() => engine.putPage('notes/edge-negzero', page('Negative zero', { frontmatter: { neg_zero: -0, list: [-0, 1] } })));
      const read = await engine.getPage('notes/edge-negzero');
      if (typeof written === 'string' || !read) return { written: typeof written === 'string' ? written : 'ok', read: read && 'found' };
      return { text: JSON.stringify(read.frontmatter), hash: read.content_hash };
    },
  );
  parityTest(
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
s = s[:a] + fm + s[b:]

# 2. slugs: always read back, by the written slug and by the original.
a = s.index("  for (const [label, slug] of slugs) {")
b = s.index("  // The 1 MiB inline body boundary")
sl = r"""  for (const [label, slug] of slugs) {
    parityTest(
      `slug with ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        const written = await settle(() => engine.putPage(slug, page('Slug edge')));
        const byOriginal = await engine.getPage(slug);
        const byStored = typeof written === 'string' ? null : await engine.getPage(written.slug);
        return {
          stored: typeof written === 'string' ? written : units(written.slug),
          byOriginal: byOriginal && units(byOriginal.slug),
          byStored: byStored && units(byStored.slug),
        };
      },
    );
  }

"""
s = s[:a] + sl + s[b:]

# 3. body boundary: only members every arm serves, two-byte text so the byte count and the char count differ.
a = s.index("  // The 1 MiB inline body boundary")
bd = r"""  // The 1 MiB inline body boundary, in bytes: a body of two-byte characters sits exactly at the limit, then one byte over.
  for (const [label, tail] of [['at the limit', ''], ['one byte over', 'a']] as Array<[string, string]>) {
    parityTest(
      `body ${label} of the 1 MiB inline limit`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        const body = ch(0xe9).repeat(PAGE_INLINE_MAX_BYTES / 2) + tail;
        const written = await settle(() => engine.putPage('notes/edge-big', page('Big', { compiled_truth: body })));
        const read = await engine.getPage('notes/edge-big');
        return { written: typeof written === 'string' ? written : 'ok', storage: read?.body_storage ?? 'inline', chars: read && read.body_storage !== 'segmented' ? read.compiled_truth.length : null };
      },
    );
  }
});
"""
s = s[:a] + bd
open(p, 'w', encoding='utf-8').write(s)
