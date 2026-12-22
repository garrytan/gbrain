import { factsTable, page } from '../pages.ts';
import type { Brain, Scenario } from '../types.ts';

const COUNT = 20;
const slug = (i: number) => `notes/page-${i}`;
const PLAIN = 'notes/cafe', ACCENT = 'notes/café';
const STRUCK = 'The vault is in Vexby';
const file = (i: number) => page({ type: 'note', title: `Page ${i}`, tags: `[tag-${i % 3}]` },
  [`# Page ${i}`, '', `Body word-${i}, see [[${slug((i + 1) % COUNT)}]].`, '', factsTable([{ claim: `Its number is ${i}`, visibility: 'world' }])].join('\n'));
const withStruckRow = file(0).replace(/^\| 1 \| (.*?) \|(.*)$/m, `| 1 | $1 |$2\n| 2 | ~~${STRUCK}~~ |$2`);

export const i3: Scenario = {
  id: 'I3',
  promise: 'stable identity',
  title: 'importing again, and rebuilding, gives the same brain',
  core: false,
  needs: ['file-sync'],
  async run(brain, check, another) {
    for (let i = 0; i < COUNT; i++) await brain.writeFile(`${slug(i)}.md`, i ? file(i) : withStruckRow);
    await brain.writeFile(`${PLAIN}.md`, page({ type: 'note', title: 'Cafe plain' }, '# Cafe plain\n\nplainword.'));
    await brain.sync();
    const accent = await brain.ownerCall('put_page', { slug: ACCENT, content: page({ type: 'note', title: 'Café accent' }, '# Café accent\n\naccentword.') });
    check.that('a page whose name has an accent can be saved beside the one without', accent.ok, accent.text.slice(0, 400));
    await brain.sync();

    const names = [...Array.from({ length: COUNT }, (_, i) => slug(i)), PLAIN, ACCENT];
    const list = async (b: Brain) => {
      const { data } = await b.ownerCall('list_pages', { limit: 100 });
      return ((data?.pages ?? data) as (string | { slug: string })[]).map(p => (typeof p === 'string' ? p : p.slug)).sort();
    };
    const revisions = async () => Promise.all(names.map(async s => (await brain.ownerCall('get_page', { slug: s })).data?.revision));
    const files = async () => Object.fromEntries(await Promise.all((await brain.listFiles()).map(async path => [path, await brain.readFile(path)] as const)));
    const links = async (b: Brain) => Promise.all([slug(0), slug(7), PLAIN].map(s => b.ownerLinks(s)));

    const first = { pages: await brain.ownerPages(names), list: await list(brain), revisions: await revisions(), files: await files(), links: await links(brain) };
    check.same('every page is there at the start', first.pages.flatMap((p, i) => (p ? [] : [names[i]])), []);
    check.that('a struck fact is not current at the start', !first.pages[0]?.facts.some(f => f.includes(STRUCK)), JSON.stringify(first.pages[0]?.facts));
    for (const when of ['after the same files are imported again', 'after new file times']) {
      if (when === 'after new file times') await brain.touchFiles();
      await brain.sync();
      check.same(`no page is added or gone ${when}`, await list(brain), first.list);
      check.same(`no page has a new revision ${when}`, await revisions(), first.revisions);
      check.same(`no file is changed ${when}`, await files(), first.files);
      check.same(`text, facts, takes, events and tags are the same ${when}`, await brain.ownerPages(names), first.pages);
      check.same(`links are the same ${when}`, await links(brain), first.links);
    }

    const rebuilt = await another();
    for (const [path, bytes] of Object.entries(first.files)) await rebuilt.writeFile(path, bytes ?? '');
    const said = await rebuilt.sync();
    const now = await list(rebuilt);
    check.same('a rebuilt brain has every page under its name', first.list.filter(s => !now.includes(s)), []);
    check.same('a rebuilt brain has no other page', now.filter(s => !first.list.includes(s)), []);
    for (const path of Object.keys(first.files)) {
      const name = path.slice(0, -3);
      if (first.list.includes(name) && !now.includes(name)) check.that('a file the rebuild skipped is named', said.includes(path), `${path}\n${said.slice(-900)}`);
    }
    const pages = await rebuilt.ownerPages(names);
    for (const [i, name] of names.entries()) {
      if (pages[i]) check.same(`a rebuilt page has the same text, facts, events and tags (${name})`, pages[i], first.pages[i]);
    }
    check.same('the rebuilt links are the same', await links(rebuilt), first.links);
    check.that('a struck fact is not current after the rebuild', !pages[0]?.facts.some(f => f.includes(STRUCK)), JSON.stringify(pages[0]?.facts));
  },
};
