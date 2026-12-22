import { page } from '../pages.ts';
import type { Scenario } from '../types.ts';

const SHARED = 'notes/shared-name';
const note = (title: string, word: string, fields: Record<string, string> = {}) => page({ type: 'note', title, ...fields }, `# ${title}\n\nBody ${word}.`);
/** Two files whose names an engine may turn into one page name. */
const PAIRS = [
  { files: ['notes/jobs watch.md', 'notes/jobs-watch.md'], words: ['brelvo', 'crundik'] },
  { files: ['notes/café.md', 'notes/cafe.md'], words: ['dworpel', 'fexmor'] },
];
const PEOPLE = [{ slug: 'people/sam-example', email: 'sam@one.example', word: 'glintav' }, { slug: 'people/sam-example-2', email: 'sam@two.example', word: 'hovrusk' }];

export const i4: Scenario = {
  id: 'I4',
  promise: 'stable identity',
  title: 'two things that want one name both survive',
  core: true,
  needs: ['file-sync'],
  async run(brain, check) {
    await brain.addSource('second');
    await brain.writeFile(`${SHARED}.md`, note('Shared here', 'jemplar'));
    await brain.writeFile(`${SHARED}.md`, note('Shared there', 'kuldrin'), 'second');
    for (const { files, words } of PAIRS) for (const [i, path] of files.entries()) await brain.writeFile(path, note(`Pair ${words[i]}`, words[i]));
    for (const { slug, email, word } of PEOPLE) await brain.writeFile(`${slug}.md`, page({ type: 'person', title: 'Sam Example', email }, `# Sam Example\n\nBody ${word}.`));
    const said = await brain.sync();

    const both = async (when: string, here: string, there: string) => {
      const [first, second] = [await brain.ownerPage(SHARED), await brain.ownerPage(SHARED, 'second')];
      check.that(`the first source's page has its own text ${when}`, !!first?.text.includes(here) && !first.text.includes(there), first?.text.slice(0, 300));
      check.that(`the second source's page has its own text ${when}`, !!second?.text.includes(there) && !second.text.includes(here), second?.text.slice(0, 300));
    };
    await both('at the start', 'jemplar', 'kuldrin');
    await brain.writeFile(`${SHARED}.md`, note('Shared here', 'lomvex'));
    await brain.sync();
    await both('after one of them is edited', 'lomvex', 'kuldrin');

    const stored = async (word: string) => (await brain.ownerCall('search', { query: word })).text.includes(`Pair ${word}`);
    for (const { files, words } of PAIRS) {
      const kept = [await stored(words[0]), await stored(words[1])];
      check.that(`at least one of the pair is stored (${files[1]})`, kept.some(Boolean));
      for (const [i, path] of files.entries()) {
        check.that(`the file still has its own text (${path})`, !!(await brain.readFile(path))?.includes(words[i]));
        if (kept[i]) continue;
        check.that(`a file that is not stored is named with a reason (${path})`, said.includes(path), said.slice(-1200));
        check.note(`${path} is refused, because ${files[1 - i]} has the same page name`);
      }
      await brain.touchFiles();
      await brain.sync();
      check.same(`importing again keeps the same page (${files[1]})`, [await stored(words[0]), await stored(words[1])], kept);
    }

    for (const { slug, word } of PEOPLE) {
      const saved = await brain.ownerCall('remember', { fact: `Has the code name ${word}`, entity: slug, provenance: 'invented' });
      check.that(`a fact can be saved for ${slug}`, saved.ok, saved.text.slice(0, 300));
    }
    for (const [i, { slug, word, email }] of PEOPLE.entries()) {
      const { text } = await brain.ownerCall('recall', { entity: slug });
      const other = PEOPLE[1 - i];
      check.that(`${slug} has its own fact and not the other person's`, text.includes(word) && !text.includes(other.word), text.slice(0, 400));
      const own = await brain.ownerPage(slug);
      check.that(`${slug} has its own page`, !!own?.text.includes(email) && !own.text.includes(other.email), own?.text.slice(0, 300));
    }

    const moving = note('Moved here', 'mimblor');
    await brain.writeFile('notes/moving.md', moving, 'second');
    await brain.writeFile('notes/moving.md', note('Was here first', 'nurbist'));
    await brain.sync();
    await brain.removeFile('notes/moving.md', 'second');
    await brain.writeFile('notes/Moving.md', moving);
    const answer = await brain.sync();
    const first = await brain.ownerPage('notes/moving');
    check.that('a file moved onto a used name leaves the page there unchanged', !!first?.text.includes('nurbist') && !first.text.includes('mimblor'), first?.text.slice(0, 300));
    check.that('the text of the moved file is still in its file', !!(await brain.readFile('notes/Moving.md'))?.includes('mimblor'));
    if (!(await brain.ownerCall('search', { query: 'mimblor' })).text.includes('Moved here')) check.that('the moved file is refused by name', answer.includes('notes/Moving.md'), answer.slice(-1200));
  },
};
