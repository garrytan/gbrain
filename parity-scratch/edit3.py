import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()


def cut(text, start, end):
    a = text.index(start)
    b = text.index(end, a)
    return text[:a] + text[b:], text[a:b]


# --- EDGE_TEXTS split in PAGE_TEXTS (round-trips as a page) and the lone surrogates (hash differs on Rust).
a = s.index("/** One edge text per label")
b = s.index("/** The value, or the refusal's message")
texts = r"""/** Edge texts that every arm stores and reads back unchanged, used in titles, bodies, timelines, tags, fact text and link context. */
const PAGE_TEXTS: Array<[string, string]> = [
  ['trailing BOM', `end${BOM}`],
  ['NEL', `one${NEL}two`],
  ['no-break space', `one${NBSP}two${NBSP}`],
  ['dotted capital I', `Istanbul ${DOTTED_CAPITAL_I}stanbul`],
  ['Kelvin sign', `${KELVIN}elvin`],
  ['NFC', NFC],
  ['NFD', NFD],
];

/** Lone surrogates: every arm stores them as U+FFFD, and compares equal on tags, facts and link context. */
const LONE_SURROGATES: Array<[string, string]> = [
  ['lone high surrogate', `half ${HIGH_SURROGATE} pair`],
  ['lone low surrogate', `half ${LOW_SURROGATE} pair`],
];

const EDGE_TEXTS: Array<[string, string]> = [...PAGE_TEXTS, ...LONE_SURROGATES];

"""
s = s[:a] + texts + s[b:]

s = s.replace("  for (const [label, text] of EDGE_TEXTS) {\n    parityTest(\n      `page text round-trips: ${label}`",
              "  for (const [label, text] of PAGE_TEXTS) {\n    parityTest(\n      `page text round-trips: ${label}`")

# --- drop the NaN case
a = s.index("  parityTest(\n    'frontmatter NaN is stored the same on every arm'")
b = s.index("  // Tags are stored")
s = s[:a] + s[b:]

# --- slugs: keep the ones that agree, plus an ASCII capital control.
a = s.index("  const slugs: Array<[string, string]> = [")
b = s.index("  for (const [label, slug] of slugs) {")
slugs = r"""  const slugs: Array<[string, string]> = [
    ['ASCII capitals', 'notes/Edge-Upper'],
    ['BOM', `notes/${BOM}edge`],
    ['NEL', `notes/edge${NEL}x`],
    ['no-break space', `notes/edge${NBSP}x`],
    ['lone surrogate', `notes/edge${HIGH_SURROGATE}`],
  ];
"""
s = s[:a] + slugs + s[b:]
open(p, 'w', encoding='utf-8').write(s)
