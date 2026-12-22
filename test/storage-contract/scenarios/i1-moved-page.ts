import { factsTable, page } from '../pages.ts';
import type { Brain, Check, Scenario } from '../types.ts';

const [PERSON, OTHER] = ['people/mara-example', 'notes/other'];
/** `word` is a made-up word of this page, so text that turns up elsewhere can be traced. */
const company = (title: string, word: string, body = 'First version.', fields: Record<string, string> = {}) => page({ type: 'company', title, ...fields },
  [`# ${title}`, '', `${body} ${word}`, '', `See [[${OTHER}]].`, '', factsTable([{ claim: `Its code name is ${word}`, visibility: 'world' }]), '', '## Timeline', '', `- **2026-01-05** | Founded as ${word}`].join('\n'));

async function everything(brain: Brain, slug: string) {
  const own = await brain.ownerPage(slug);
  return own && { ...own, links: await brain.ownerLinks(slug), versions: await brain.ownerVersions(slug) };
}
type Everything = Awaited<ReturnType<typeof everything>>;

function sameIdentity(check: Check, when: string, now: Everything, before: Everything) {
  check.that(`the page is at its new name ${when}`, !!now);
  for (const part of ['facts', 'events', 'tags', 'links'] as const) check.same(`the page keeps its ${part} ${when}`, now?.[part], before?.[part]);
  check.that(`the page keeps its earlier versions ${when}`, (now?.versions ?? 0) >= (before?.versions ?? 1), `${before?.versions} before, ${now?.versions} now`);
}

export const i1: Scenario = {
  id: 'I1',
  promise: 'stable identity',
  title: 'a moved page is the same page',
  core: true,
  needs: ['file-sync'],
  async run(brain, check) {
    const move = async (from: string, to: string, text?: string) => {
      const kept = text ?? await brain.readFile(`${from}.md`) ?? '';
      await brain.removeFile(`${from}.md`);
      await brain.writeFile(`${to}.md`, kept);
      return brain.sync();
    };
    const count = async () => (await brain.ownerCall('list_pages', { limit: 100 })).data?.map?.((p: { slug: string }) => p.slug).sort() ?? (await brain.ownerCall('list_pages', {})).data?.pages;
    const oldName = async (old: string, words: string[], when: string) => {
      const { ok, text } = await brain.ownerCall('get_page', { slug: old, include_content: true });
      check.that(`the old name leads to the moved page or to nothing ${when}`, !ok || words.some(w => text.includes(w)), text.slice(0, 300));
    };

    const [A, B, C] = ['companies/harbour-example', 'companies/quay-example', 'companies/pier-example'];
    await brain.writeFile(`${OTHER}.md`, page({ type: 'note', title: 'Other' }, '# Other\n\nPlain.'));
    await brain.writeFile(`${PERSON}.md`, page({ type: 'person', title: 'Mara Example' }, `# Mara Example\n\nShe knows [[${A}]].`));
    await brain.writeFile(`${A}.md`, company('Harbour Example', 'brelvo'));
    await brain.writeFile(`${C}.md`, company('Old Pier Example', 'grelvon'));
    await brain.sync();
    await brain.writeFile(`${A}.md`, company('Harbour Example', 'brelvo', 'Second version.'));
    await brain.sync();
    const linked = await brain.ownerCall('add_link', { from: PERSON, to: A, link_type: 'works_at', valid_from: '2024-01-01' });
    check.that('the owner can add a typed link with a date', linked.ok, linked.text.slice(0, 400));
    await brain.sync();

    const before = await everything(brain, A);
    check.that('at the start the page has a fact, an event, an earlier version and links both ways', !!before?.facts.length && !!before.events.length && before.versions > 0
      && before.links.some(l => l.includes('works_at')) && before.links.some(l => l.includes('2024-01-01')) && before.links.some(l => l.includes(OTHER)), JSON.stringify(before).slice(0, 900));
    const pages = await count();

    await move(A, B);
    sameIdentity(check, 'after the move', await everything(brain, B), before);
    check.same('the move leaves its text as it was', (await brain.ownerPage(B))?.text, before?.text);
    check.same('the number of pages is the same after the move', (await count())?.length, pages?.length);
    await oldName(A, ['brelvo'], 'after the move');

    await brain.writeFile(`${PERSON}.md`, `${await brain.readFile(`${PERSON}.md`)}\nShe also likes boats.\n`);
    await brain.sync();
    sameIdentity(check, 'after a page that links to it is edited', await everything(brain, B), before);

    const revision = (await brain.ownerCall('get_page', { slug: C })).data?.revision;
    check.that('the owner can delete the page at the next path', (await brain.ownerCall('delete_page', { slug: C, expected_revision: revision })).ok);
    await brain.sync();
    await move(B, C);
    const onDeleted = await everything(brain, C);
    sameIdentity(check, 'after the move onto the path of a deleted page', onDeleted, before);
    check.that('nothing of the deleted page mixes in', !JSON.stringify(onDeleted).includes('grelvon'), JSON.stringify(onDeleted).slice(0, 900));
    const history = await brain.ownerCall('get_versions', { slug: C, include_body: true });
    check.that('the deleted page is not among the earlier versions', !history.text.includes('grelvon'), history.text.slice(0, 600));

    for (const [how, fields, title, rewritten] of [
      ['its own id', { id: 'crundik-example' }, 'Crundik Example', 'Renamed Example'],
      ['its title', {}, 'Dworpel Example', 'Dworpel Example'],
      ['nothing', {}, 'Fexmor Example', 'Unrelated Example'],
    ] as [string, Record<string, string>, string, string][]) {
      const [from, to, word] = [`companies/from-${title.split(' ')[0].toLowerCase()}`, `companies/to-${title.split(' ')[0].toLowerCase()}`, title.split(' ')[0].toLowerCase()];
      await brain.writeFile(`${from}.md`, company(title, word, 'First version.', fields));
      await brain.sync();
      await brain.writeFile(`${from}.md`, company(title, word, 'Second version.', fields));
      await brain.sync();
      const was = await everything(brain, from);
      // Without an id or a title only the text can show that it was a move, so there it stays nearly the same.
      const said = await move(from, to, company(rewritten, word, how === 'nothing' ? 'Third version.' : 'Moved and rewritten. '.repeat(20), fields));
      const now = await everything(brain, to);
      if (how !== 'nothing') { sameIdentity(check, `after a move with changed text that ${how} confirms`, now, was); continue; }
      check.that('a move with changed text that nothing confirms starts a page', !!now);
      check.that('the sync names both files of a pair it did not join', said.includes(from) && said.includes(to), said.slice(-1200));
    }
  },
};
