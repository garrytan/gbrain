import { page, slugOf } from '../pages.ts';
import type { Scenario } from '../types.ts';

const NAMES = ['Acme Example', 'Acme Example 中国', 'Café Example', 'Cafe Example', "O'Brien Example", 'OBrien Example', 'A&B Example', 'AB Example', '한빛 예시', 'Zoë Example', 'Zoe Example'];
/** The last pair differs only in the name; its file names stay different even without the accent. */
const file = (i: number) => `companies/${['acme-example', 'acme-example-中国', 'café-example', 'cafe-example', 'o-brien-example', 'obrien-example', 'a-b-example', 'ab-example', '한빛-예시', 'zoe-with-two-dots', 'zoe-plain'][i]}.md`;
/** One made-up word per name, so a fact on the wrong page can be traced. */
const WORDS = ['brelvo', 'crundik', 'dworpel', 'fexmor', 'glintav', 'hovrusk', 'jemplar', 'kuldrin', 'lomvex', 'prastok', 'quombel'];
const NO_PAGE = { name: 'Acme Example 日本', word: 'nurbist' };

export const i2: Scenario = {
  id: 'I2',
  promise: 'stable identity',
  title: 'names that differ by accent, script or punctuation stay different',
  core: true,
  needs: ['file-sync', 'maintenance'],
  async run(brain, check) {
    for (const [i, name] of NAMES.entries()) await brain.writeFile(file(i), page({ type: 'company', title: JSON.stringify(name) }, `# ${name}\n\nBody ${WORDS[i]}text.`));
    await brain.sync();
    const slugs = NAMES.map((_, i) => slugOf(file(i)));
    const files = await brain.ownerPages(slugs);
    for (const [i, name] of NAMES.entries()) check.that(`${name} has its own page`, !!files[i]?.text.includes(`${WORDS[i]}text`), file(i));

    for (const [i, name] of NAMES.entries()) {
      const saved = await brain.ownerCall('remember', { fact: `Its code name is ${WORDS[i]}`, entity: name, provenance: 'invented' });
      check.that(`a fact can be saved for ${name}`, saved.ok, saved.text.slice(0, 300));
    }
    const pageless = await brain.ownerCall('remember', { fact: `Its code name is ${NO_PAGE.word}`, entity: NO_PAGE.name, provenance: 'invented' });
    check.that('a fact for a name without a page is saved, or refused with a reason', pageless.ok || !!pageless.code, pageless.text.slice(0, 300));
    if (!pageless.ok) check.note(`a fact for a name without a page is refused with ${pageless.code}`);
    for (const [asked, i] of [['acme example', 0], ['O\u2019Brien Example', 4]] as const) {
      check.note(`"${asked}" ${(await brain.ownerCall('recall', { entity: asked })).text.includes(WORDS[i]) ? 'finds' : 'does not find'} the facts of "${NAMES[i]}"`);
    }
    const accent = await brain.ownerCall('recall', { entity: 'Cafe\u0301 Example' });
    check.that('both spellings of é mean one entity', accent.text.includes(WORDS[2]), accent.text.slice(0, 300));

    const names = async (when: string) => {
      const pages = await brain.ownerPages(slugs);
      for (const [i, name] of NAMES.entries()) {
        const { text } = await brain.ownerCall('recall', { entity: name });
        check.that(`${name} has its own fact ${when}`, text.includes(WORDS[i]), text.slice(0, 300));
        const others = [...WORDS.filter((_, j) => j !== i), NO_PAGE.word].filter(w => text.includes(w));
        check.same(`${name} has no other entity's fact ${when}`, others, []);
        check.that(`the page of ${name} is there ${when}`, !!pages[i]?.text.includes(`${WORDS[i]}text`), file(i));
        check.that(`the file of ${name} is there ${when}`, !!(await brain.readFile(file(i)))?.includes(`${WORDS[i]}text`), file(i));
      }
      if (pageless.ok) {
        const { text } = await brain.ownerCall('recall', { entity: NO_PAGE.name });
        check.that(`the exact name without a page finds its fact ${when}`, text.includes(NO_PAGE.word), text.slice(0, 300));
        check.same(`the name without a page has no other entity's fact ${when}`, WORDS.filter(w => text.includes(w)), []);
      }
    };
    await names('before maintenance');
    await brain.maintain();
    await brain.sync();
    await names('after maintenance');
  },
};
