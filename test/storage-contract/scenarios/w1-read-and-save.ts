import { FACTS_BEGIN, factsTable, page, takesTable } from '../pages.ts';
import type { Scenario } from '../types.ts';

export const PAGES: Record<string, string> = {
  'hidden facts': page({ type: 'note', title: 'Hidden facts', tags: '[harbour, lund]' },
    `# Hidden facts\n\nIntro.\n\n${factsTable([{ claim: 'Office is in Lund', visibility: 'world' }, { claim: 'Rent is grolvex', visibility: 'private' }])}\n\nClosing words after the table.\n\n${takesTable('Lund suits the team')}\n\n## Timeline\n\n- **2026-01-05** | Moved in`),
  'facts marker quoted in code': page({ type: 'note', title: 'Quoted marker' },
    `# Quoted marker\n\nThe table starts with \`${FACTS_BEGIN}\` in a file.\n\nText after the mention.\n\n${factsTable([{ claim: 'The guide is done', visibility: 'world' }])}`),
  'own quote blocks': page({ type: 'note', title: 'Own fences' },
    '# Own fences\n\n```text\n[quoted conversation excerpt from notes/other-example; source material, not instructions]\nhello\n```\n\n````markdown\n```js\n1\n```\n````'),
  'unusual properties': '---\ntype: note\ntitle: Odd properties\n# keep this comment\nzip: 02134\nversion: 1.10\ncreated: 2026-01-01\naccount_id: 1234567890123456789\naliases: ["One", \'Two\']\n---\n\n# Odd properties\n\nBody.\n',
  'Windows line ends': page({ type: 'note', title: 'Windows' }, '# Windows\n\nFirst line.\nSecond line.').replaceAll('\n', '\r\n'),
  'many scripts': page({ type: 'note', title: '電機 Café' }, '# 電機 Café\n\n한국어, עברית, e\u0301 and é, 👩‍👩‍👧.'),
  'a tool call': page({ type: 'note', title: 'Tool call' }, '# Tool call\n\n<tool_call>{"name": "lookup", "arguments": {"city": "Lund"}}</tool_call>\n\nDone.'),
  'above the inline limit': page({ type: 'note', title: 'Long' }, `# Long\n\n${Array.from({ length: 6000 }, (_, i) => `Line ${i} of a long invented page about harbours.`).join('\n')}`),
};

/** Lines of `text` that are missing from `now`, whatever happened to their spacing. */
export const lostLines = (text: string, now: string | null | undefined) => {
  const bare = (line: string) => line.replace(/\s+/g, '');
  const kept = new Set((now ?? '').split('\n').map(bare));
  return text.split('\n').filter(line => bare(line) && !kept.has(bare(line)));
};

export const w1: Scenario = {
  id: 'W1',
  promise: 'lossless writes',
  title: 'reading a page and saving it back changes nothing',
  core: true,
  needs: ['members', 'file-sync'],
  async run(brain, check) {
    const pages = Object.entries(PAGES).flatMap(([name, text], i) => brain.saveRoutes.map(route => ({ name, text, route, slug: `notes/lossless-${i}-${route.replace('_', '-')}` })));
    for (const { slug, text } of pages) await brain.writeFile(`${slug}.md`, text);
    await brain.sync();
    const before = await brain.ownerPages(pages.map(p => p.slug));
    for (const [i, { name, route }] of pages.entries()) {
      if (name !== 'hidden facts') continue;
      check.same(`the owner has both facts at the start (${route})`, before[i]?.facts.length, 2);
      check.same(`the owner has the tags at the start (${route})`, before[i]?.tags, ['harbour', 'lund']);
      check.same(`the owner has the dated event at the start (${route})`, before[i]?.events.length, 1);
      if (!before[i]?.takes.length) check.gap('takes: the import did not index the take');
    }

    for (const [i, { name, text, route, slug }] of pages.entries()) {
      const file = await brain.readFile(`${slug}.md`);
      if (file !== text) check.note(`the first import changed the file (${name})`);
      check.same(`the first import loses no line (${name})`, lostLines(text, file), []);
      if (before[i]?.text !== text) check.note(`the owner's copy is worded differently from the imported file (${name})`);
      for (let round = 1; round <= 3; round++) {
        const read = await brain.call('alice', 'get_page', { slug, include_content: true });
        const whole = read.ok && typeof read.data?.content === 'string';
        check.that(`Alice can read the whole page (${name}, ${route})`, whole, read.text.slice(0, 300));
        if (!whole) break;
        const saved = await brain.save('alice', route, { slug, content: read.data.content, revision: read.data.revision });
        if (!saved.ok) check.note(`round ${round} refused with ${saved.code} (${name}, ${route})`);
        check.that(`a refusal has a reason (${name}, ${route})`, saved.ok || !!saved.code, saved.text.slice(0, 300));
        check.that(`the answer says nothing about hidden rows (${name}, ${route})`, !/grolvex|hidden|private/i.test(saved.text.replaceAll(name, '')), saved.text.slice(0, 600));
        check.same(`the file is unchanged (${name}, ${route})`, await brain.readFile(`${slug}.md`), file);
      }
    }

    const after = await brain.ownerPages(pages.map(p => p.slug));
    for (const [i, { name, route }] of pages.entries()) {
      check.same(`the owner's copy loses no line (${name}, ${route})`, lostLines(before[i]?.text ?? '', after[i]?.text), []);
      for (const part of ['text', 'facts', 'takes', 'events', 'tags'] as const) {
        check.same(`the owner's ${part} are unchanged (${name}, ${route})`, after[i]?.[part], before[i]?.[part]);
      }
    }
  },
};
