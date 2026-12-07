/** Reuses the seven-page corpus and keyless vectors from the C1 fresh-init proof. */
const DIMS = 384;
export function fixedVector(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const c of word) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    v[h % DIMS] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

export const PAGES: Record<string, string> = {
  'companies/acme-example.md': '---\ntype: company\ntitle: Acme Example\n---\nAcme Example builds rockets in a desert workshop.\n',
  'companies/widget-co.md': '---\ntype: company\ntitle: Widget Co\n---\nWidget Co makes small gears for clocks.\n',
  'people/alice-example.md': [
    '---', 'type: person', 'title: Alice Example', 'company:',
    '  - name: Acme Example', '    since: 2021-04', '    until: 2024-02-15',
    '  - name: Widget Co', '    since: 2024-03', '---',
    'Alice Example works at [Widget Co](../companies/widget-co.md). She used to build rockets at [Acme Example](../companies/acme-example.md).',
    '', '## Timeline', '', '- **2024-02-15** | me — Ended works_at [[companies/acme-example]]',
    '- **2024-03-01** | me — Started works_at [[companies/widget-co]]', '',
  ].join('\n'),
  'notes/orchard.md': '---\ntype: note\ntitle: Orchard pruning\n---\nPrune apple trees in late winter. Cut crossing branches and open the canopy to light.\n',
  'notes/sourdough.md': '---\ntype: note\ntitle: Sourdough starter\n---\nFeed the sourdough starter with flour and water every day. Keep the jar warm so the yeast stays active.\n',
  'notes/bicycle.md': '---\ntype: note\ntitle: Bicycle chain care\n---\nClean the bicycle chain with a rag, then oil each link. A dry chain wears the gears fast. Tip from [[people/alice-example]].\n',
  'notes/tides.md': '---\ntype: note\ntitle: Reading tide tables\n---\nHigh tide and low tide come twice a day. Check the tide table before you walk the beach.\n',
};

