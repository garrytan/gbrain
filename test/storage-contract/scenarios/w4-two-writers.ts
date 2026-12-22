import { page } from '../pages.ts';
import type { Answer, Caller, Scenario } from '../types.ts';

const [ROUNDS, LINES, TRIES] = [20, 20, 30];
const WRITERS: Caller[] = ['alice', 'bob'];
const [SAVED, APPENDED] = ['notes/two-writers', 'notes/two-appenders'];
const version = (name: string) => page({ type: 'note', title: 'Two writers' }, `# Two writers\n\nWritten by ${name}.\nSigned ${name}.`);

export const w4: Scenario = {
  id: 'W4',
  promise: 'lossless writes',
  title: 'two writers at once lose nothing',
  core: true,
  needs: ['members', 'file-sync'],
  async run(brain, check) {
    await brain.writeFile(`${SAVED}.md`, version('nobody'));
    await brain.writeFile(`${APPENDED}.md`, page({ type: 'note', title: 'Two appenders' }, '# Two appenders\n\nStart.'));
    await brain.sync();

    const read = async () => (await brain.call('alice', 'get_page', { slug: SAVED, include_content: true })).data;
    for (let round = 1; round <= ROUNDS; round++) {
      const { revision } = await read();
      const names = WRITERS.map(w => `${w}-round-${round}.`);
      const answers = await Promise.all(WRITERS.map(async (w, i) => brain.settled(w, await brain.save(w, brain.saveRoutes[0], { slug: SAVED, content: version(names[i]), revision }))));
      const winners = answers.flatMap((a, i) => (a.ok ? [i] : []));
      check.same('exactly one of two saves on one revision wins', winners.length, 1);
      check.that('the other save is refused with a reason', answers.every(a => a.ok || !!a.code), answers.map(a => a.text).join('\n').slice(0, 600));
      if (winners.length !== 1) continue;
      const [won, lost] = [names[winners[0]], names[1 - winners[0]]];
      const now = String((await read())?.content);
      check.that('the winner’s text is stored whole', now.includes(`Written by ${won}`) && now.includes(`Signed ${won}`), now.slice(0, 400));
      check.that('nothing of the refused text is stored', !now.includes(lost), now.slice(0, 400));
    }

    const line = (w: Caller, n: number) => `Line ${n} of ${w}.`;
    const appended = await Promise.all(WRITERS.map(async w => {
      const got: string[] = [];
      for (let n = 1; n <= LINES; n++) {
        const id = crypto.randomUUID();
        let answer: Answer | undefined;
        for (let tries = 0; tries < TRIES && !answer?.ok; tries++) {
          if (tries) await Bun.sleep(100 * tries);
          answer = await brain.settled(w, await brain.append(w, APPENDED, `\n${line(w, n)}`, id));
        }
        check.that('every appended line gets through with retries', !!answer?.ok, answer?.text.slice(0, 400));
        if (answer?.ok) got.push(line(w, n));
      }
      return got;
    }));
    await brain.sync();
    for (const [where, text] of [["the owner's copy", (await brain.ownerPage(APPENDED))?.text], ['the file', await brain.readFile(`${APPENDED}.md`)]] as const) {
      const counts = appended.flat().map(l => (text ?? '').split('\n').filter(x => x.trim() === l).length);
      check.same(`no acknowledged line is missing from ${where}`, counts.filter(c => c === 0).length, 0);
      check.same(`no line is doubled in ${where}`, counts.filter(c => c > 1).length, 0);
      check.that(`the page still starts as it did in ${where}`, !!text?.includes('Start.'), text?.slice(0, 200));
    }
  },
};
