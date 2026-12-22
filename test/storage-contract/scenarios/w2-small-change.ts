import type { Brain, Check, Scenario } from '../types.ts';
import { lostLines, PAGES } from './w1-read-and-save.ts';

const [OLD, NEW] = ['Changeword', 'Newword'];
const EDIT = 'targeted edit';
const slugPart = (route: string) => route.replace(/\W|_/g, '-');
/** An agent that really wrote may lower the page's trust label. Nothing else may differ. */
const withoutLabel = (text: string | null | undefined) => text?.replace(/^trust_tier: agent_written\r?\n/m, '');

export const w2: Scenario = {
  id: 'W2',
  promise: 'lossless writes',
  title: 'a small change changes only that',
  core: false,
  needs: ['members', 'file-sync'],
  async run(brain, check) {
    const pages = Object.entries(PAGES).flatMap(([name, text], i) => [EDIT, ...brain.saveRoutes].map(route => ({
      name, route, slug: `notes/change-${i}-${slugPart(route)}`, text: text.replace(/(\n---\r?\n\r?\n# .*?)(\r?\n)/, `$1$2$2${OLD} stands here.$2`),
    })));
    for (const { slug, text } of pages) await brain.writeFile(`${slug}.md`, text);
    await brain.sync();
    const before = await brain.ownerPages(pages.map(p => p.slug));

    const changed: (string | null)[] = [];
    for (const { name, route, slug } of pages) {
      const file = await brain.readFile(`${slug}.md`);
      check.that(`the page has the word to change (${name}, ${route})`, !!file?.includes(OLD));
      const read = await brain.call('alice', 'get_page', { slug, include_content: true });
      const { content, revision } = read.data ?? {};
      const saved = route === EDIT ? await brain.editWord('alice', slug, revision, OLD, NEW)
        : await brain.save('alice', route, { slug, content: String(content).replace(OLD, NEW), revision });
      if (route === EDIT) check.that(`the edit succeeds (${name}, ${route})`, saved.ok, saved.text.slice(0, 600));
      else if (!saved.ok) check.note(`refused with ${saved.code} (${name}, ${route})`);
      check.that(`a refusal has a reason (${name}, ${route})`, saved.ok || !!saved.code, saved.text.slice(0, 300));
      const expected = saved.ok ? file?.replace(OLD, NEW) : file;
      check.same(`only the word differs in the file (${name}, ${route})`, withoutLabel(await brain.readFile(`${slug}.md`)), expected);
      changed.push(saved.ok ? NEW : OLD);
    }

    const after = await brain.ownerPages(pages.map(p => p.slug));
    for (const [i, { name, route }] of pages.entries()) {
      check.same(`only the word differs in the owner's copy (${name}, ${route})`, withoutLabel(after[i]?.text), before[i]?.text.replace(OLD, changed[i]!));
      for (const part of ['facts', 'takes', 'events', 'tags'] as const) {
        check.same(`the owner's ${part} are unchanged (${name}, ${route})`, after[i]?.[part], before[i]?.[part]);
      }
    }
    await partialCopies(brain, check);
    await intendedCut(brain, check);
  },
};

async function partialCopies(brain: Brain, check: Check) {
  const cases = brain.saveRoutes.flatMap(route => ['a cut-off copy', 'a window', 'the reading view'].map((kind, i) => ({
    route, kind, slug: `notes/partial-${i}-${slugPart(route)}`, text: PAGES[i ? 'above the inline limit' : 'hidden facts'],
  })));
  for (const { slug, text } of cases) await brain.writeFile(`${slug}.md`, text);
  await brain.sync();
  const before = await brain.ownerPages(cases.map(c => c.slug));
  for (const { route, kind, slug } of cases) {
    const file = await brain.readFile(`${slug}.md`);
    const { content, revision } = (await brain.call('alice', 'get_page', { slug, include_content: true })).data ?? {};
    const partial = kind === 'a cut-off copy' ? String(content).slice(0, String(content).indexOf('Closing words')) : (await brain.partialReads('alice', slug)).find(p => p.kind === kind)?.content;
    check.that(`there is ${kind} to send (${route})`, !!partial && partial.length < String(content).length);
    const saved = await brain.save('alice', route, { slug, content: partial ?? '', revision });
    check.that(`${kind} sent as the whole page is refused with a reason (${route})`, !saved.ok && !!saved.code, saved.text.slice(0, 400));
    check.same(`the file is unchanged after ${kind} (${route})`, await brain.readFile(`${slug}.md`), file);
  }
  const after = await brain.ownerPages(cases.map(c => c.slug));
  for (const [i, { route, kind }] of cases.entries()) check.same(`the owner's copy is unchanged after ${kind} (${route})`, after[i], before[i]);
}

async function intendedCut(brain: Brain, check: Check) {
  const slug = 'notes/shortened', CUT = 'Closing words after the table.';
  await brain.writeFile(`${slug}.md`, PAGES['hidden facts']);
  await brain.sync();
  const before = await brain.ownerPage(slug);
  const { content, revision } = (await brain.call('alice', 'get_page', { slug, include_content: true })).data ?? {};
  check.that('Alice sees the line she will cut, and not the private fact', !!content?.includes(CUT) && !content.includes('grolvex'));
  const saved = await brain.shorten('alice', { slug, content: String(content).replace(`${CUT}\n\n`, ''), revision });
  check.that('an intended cut is accepted', saved.ok, saved.text.slice(0, 600));
  const after = await brain.ownerPage(slug);
  for (const [where, text] of [["the owner's copy", after?.text], ['the file', await brain.readFile(`${slug}.md`)]] as const) {
    check.that(`the cut line is gone from ${where}`, !!text && !text.includes(CUT));
    check.same(`an intended cut takes no other line from ${where}`, lostLines(PAGES['hidden facts'].replace(CUT, ''), text), []);
  }
  for (const part of ['facts', 'takes', 'events', 'tags'] as const) check.same(`the owner's ${part} are unchanged after an intended cut`, after?.[part], before?.[part]);
}
