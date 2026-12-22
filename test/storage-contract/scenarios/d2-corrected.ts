import { claimLine, page } from '../pages.ts';
import type { Scenario } from '../types.ts';

const [PERSON, NOTE, LATER] = ['people/mara-example', 'notes/roles', 'notes/roles-later'];
const about = 'Mara Example';
const [OLD, NEW, ADDED] = ['She is the finance lead', 'She is the operations lead', 'She keeps the vorplin keys'];
const FILLER = 'Written down after the harbour meeting, where the crew checked the ropes and planned the week before the first boat came in.';
const note = (title: string, date: string, ...lines: string[]) => page({ type: 'note', title, date }, [`# ${title}`, '', FILLER, '', ...lines].join('\n'));

interface Row { id: string | number; fact: string; superseded_by?: unknown; expired_at?: unknown }

export const d2: Scenario = {
  id: 'D2',
  promise: 'durable withdrawal',
  title: 'a correction holds after its note is read again',
  core: true,
  needs: ['file-sync', 'extraction', 'maintenance'],
  async run(brain, check) {
    await brain.writeFile(`${PERSON}.md`, page({ type: 'person', title: about }, `# ${about}`));
    await brain.sync();
    const save = async (slug: string, content: string) => {
      const { revision } = (await brain.ownerCall('get_page', { slug })).data ?? {};
      const answer = await brain.ownerCall('put_page', { slug, content, ...(revision ? { expected_revision: revision } : {}) });
      check.that(`the owner can save ${slug}`, answer.ok, answer.text.slice(0, 600));
      await brain.sync();
    };
    const facts = async (history = false): Promise<Row[]> => (await brain.ownerCall('recall', { entity: PERSON, ...(history ? { include_expired: true } : {}) })).data?.facts ?? [];
    const current = async () => (await facts()).map(f => f.fact);

    await save(NOTE, note('Roles', '2026-01-05', claimLine(about, OLD)));
    const [first] = (await facts()).filter(f => f.fact.includes(OLD));
    check.that('the first fact is current at the start', !!first);
    const corrected = await brain.ownerCall('remember', { fact: NEW, entity: PERSON, provenance: 'invented', replaces: String(first?.id) });
    check.that('the owner can correct the fact', corrected.ok, corrected.text.slice(0, 600));

    const holds = async (when: string) => {
      const now = await current();
      check.that(`the corrected fact is current ${when}`, now.some(f => f.includes(NEW)), JSON.stringify(now));
      check.that(`the old fact is not current ${when}`, !now.some(f => f.includes(OLD)), JSON.stringify(now));
      return now;
    };
    await holds('at once');
    await save(NOTE, note('Roles', '2026-01-05', claimLine(about, OLD), claimLine(about, ADDED)));
    check.that('a new fact from the edited note is saved', (await holds('after the note is read again')).some(f => f.includes(ADDED)));
    await brain.maintain();
    check.that('the new fact is kept by maintenance', (await holds('after maintenance')).some(f => f.includes(ADDED)));

    const old = (await facts(true)).filter(f => f.fact.includes(OLD));
    check.that('the old fact is still in the history', old.length > 0);
    check.that('the history marks the old fact as replaced', old.every(f => !!f.superseded_by), JSON.stringify(old).slice(0, 600));

    await save(LATER, note('Roles later', '2026-03-05', claimLine(about, OLD)));
    const again = (await current()).filter(f => f.includes(OLD)).length;
    check.note(`a later note that states the old fact again ${again ? 'makes it current' : 'does not make it current'}`);
  },
};
