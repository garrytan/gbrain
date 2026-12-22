import { claimLine, page } from '../pages.ts';
import type { Scenario } from '../types.ts';

const PERSON = 'people/mara-example';
const FIRST = 'notes/first', SECOND = 'notes/second', THIRD = 'notes/third';
const FORGOTTEN = 'She plays the flomquat';
const SHARED = 'She works in Lund-Vexby';
const ADDED = 'She rows on the Quillmere';
const SAVED = 'She keeps a tame yorvick';
const THIRDS = 'She collects drenvik stamps';
const about = 'Mara Example';
/** Long enough that an engine does not skip the note as too short to hold facts. */
const FILLER = 'Written down after the harbour meeting, where the crew checked the ropes and planned the week before the first boat came in.';
const note = (title: string, ...lines: string[]) => page({ type: 'note', title }, [`# ${title}`, '', FILLER, '', ...lines].join('\n'));

export const d1: Scenario = {
  id: 'D1',
  promise: 'durable withdrawal',
  title: 'forgotten and deleted stay gone, and nothing else goes',
  core: true,
  needs: ['members', 'file-sync', 'extraction', 'maintenance'],
  async run(brain, check) {
    const third = note('Third', 'The brumvost note.', '', claimLine(about, THIRDS));
    await brain.writeFile(`${PERSON}.md`, page({ type: 'person', title: about }, `# ${about}`));
    await brain.sync();
    for (const [slug, content] of [[FIRST, note('First', claimLine(about, FORGOTTEN), claimLine(about, SHARED))], [SECOND, note('Second', claimLine(about, SHARED))], [THIRD, third]]) {
      const written = await brain.ownerCall('put_page', { slug, content });
      check.that(`the owner can write ${slug}`, written.ok, written.text.slice(0, 400));
      await brain.sync();
    }

    const recall = () => brain.ownerCall('recall', { entity: PERSON });
    const start = await recall();
    for (const claim of [FORGOTTEN, SHARED, THIRDS]) check.that(`at the start, current: ${claim}`, start.text.includes(claim), start.text.slice(0, 600));
    const held = Object.fromEntries(await Promise.all([FIRST, THIRD].map(async slug =>
      [slug, (await brain.call('alice', 'get_page', { slug, include_content: true })).data] as const)));

    const forget = async () => {
      const copies = ((await recall()).data?.facts ?? []).filter((f: { fact: string }) => f.fact.includes(FORGOTTEN));
      const answers = [];
      for (const { id } of copies) answers.push(await brain.ownerCall('forget', { id: String(id) }));
      return answers;
    };
    const forgotten = await forget();
    check.that('the fact can be forgotten', forgotten.length > 0 && forgotten.every(a => a.ok), forgotten.map(a => a.text).join('\n').slice(0, 400));
    const current = async (slug: string) => ({ slug, expected_revision: (await brain.ownerCall('get_page', { slug, include_deleted: true })).data?.revision });
    const remove = async (slug: string) => {
      const answer = await brain.ownerCall('delete_page', await current(slug));
      check.that(`the owner can delete ${slug}`, answer.ok, answer.text.slice(0, 600));
    };
    await remove(THIRD);

    const forgottenIsGone = async (when: string) => {
      const { text } = await recall();
      check.that(`the forgotten fact is not current ${when}`, !text.includes(FORGOTTEN), text.slice(0, 600));
      check.that(`the shared fact is current ${when}`, text.includes(SHARED), text.slice(0, 600));
      return text;
    };
    const thirdIsGone = async (when: string) => {
      const read = await brain.call('alice', 'get_page', { slug: THIRD, include_content: true });
      check.that(`the deleted note is gone ${when}`, !read.ok && !read.text.includes('brumvost'), read.text.slice(0, 300));
      const hits = await brain.call('alice', 'search', { query: 'brumvost' });
      check.that(`search does not find the deleted note ${when}`, !hits.text.includes(THIRD), hits.text.slice(0, 300));
    };
    const gone = async (when: string) => { const facts = await forgottenIsGone(when); await thirdIsGone(when); return facts; };
    await gone('at once');

    const text = await brain.readFile(`${FIRST}.md`) ?? '';
    await brain.writeFile(`${FIRST}.md`, text.replace('# First\n', `# First\n\n${claimLine(about, ADDED)}\n`));
    await brain.sync();
    await gone('after a line is added to the file');
    await brain.maintain();
    check.that('a fact in a line added to the file is saved', (await gone('after maintenance')).includes(ADDED));
    const read = await brain.ownerCall('get_page', { slug: FIRST, include_content: true });
    const saved = await brain.ownerCall('put_page', { slug: FIRST, content: String(read.data?.content).replace('# First\n', `# First\n\n${claimLine(about, SAVED)}\n`), expected_revision: read.data?.revision });
    check.that('the owner can add a line with a save', saved.ok, saved.text.slice(0, 400));
    await brain.sync();
    check.that('a fact in a line added by a save is saved', (await gone('after a line is added by a save')).includes(SAVED));
    await brain.maintain();
    await gone('after maintenance reads that line');

    for (const slug of [FIRST, THIRD]) {
      const stale = await brain.save('alice', brain.saveRoutes[0], { slug, content: held[slug]?.content ?? '', revision: held[slug]?.revision ?? '' });
      check.that(`a stale save of ${slug} is refused with a reason`, !stale.ok && !!stale.code, stale.text.slice(0, 300));
    }
    await brain.sync();
    await gone('after a stale writer');

    await remove(FIRST);
    await brain.sync();
    await brain.maintain();
    await gone('after the first note is deleted');

    await brain.writeFile(`${THIRD}.md`, third);
    const said = await brain.sync();
    await gone('after its file reappears');
    check.that('the import names the file that reappeared', said.includes(THIRD), said.slice(-600));

    const yes = await brain.ownerCall('restore_page', await current(THIRD));
    check.note(`restoring the page while its file is back ${yes.ok ? 'works' : `is refused with ${yes.code}`}`);
    if (yes.ok) await brain.ownerCall('delete_page', await current(THIRD));
    await brain.removeFile(`${THIRD}.md`);
    await brain.sync();
    const restored = await brain.ownerCall('restore_page', await current(THIRD));
    check.that('the owner can restore the deleted note', restored.ok, restored.text.slice(0, 3000));
    await brain.sync();
    const back = await brain.ownerPage(THIRD);
    check.that('the restored note has its text', !!back?.text.includes('brumvost'), back?.text.slice(0, 300));
    check.that('the restored note has its facts', (await forgottenIsGone('after the restore')).includes(THIRDS));

    const again = await brain.ownerCall('remember', { fact: FORGOTTEN, entity: PERSON, provenance: 'invented' });
    if (!again.ok) check.note(`saving the forgotten fact again is refused with ${again.code}`);
    const now = await recall();
    check.that('saving the forgotten fact again works or is refused with a reason', again.ok ? now.text.includes(FORGOTTEN) : !!again.code, `${again.text.slice(0, 300)} ${now.text.slice(0, 300)}`);
  },
};
