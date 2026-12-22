import type { KnownFailure } from './run.ts';

const ENGINES = ['pglite', 'postgres'];
const SAVES = ['put_page', 'put_pages', 'upload', 'capture'];
const EVERY_ROUTE = ['targeted edit', ...SAVES];
const known = (scenario: string, issues: number[], steps: string[]): KnownFailure[] => ENGINES.map(engine => ({ scenario, engine, steps, issues }));
/** The same step for each route a page can be saved by. */
const by = (routes: string[], step: string, page: string) => routes.map(route => `${step} (${page}, ${route})`);
const twice = (step: string) => ['before', 'after'].map(when => `${step} ${when} maintenance`);

const PLAIN_PAGES = ['own quote blocks', 'many scripts', 'a tool call', 'above the inline limit'];
const FILE = 'the file is unchanged', OWNER = "the owner's text are unchanged";
const ONE_WORD_FILE = 'only the word differs in the file', ONE_WORD_OWNER = "only the word differs in the owner's copy";
const MOVED = 'after the move onto the path of a deleted page';

/**
 * Bugs with an open issue. An entry excuses exactly its own steps. Once one of
 * them passes, the check fails until the step is taken off this list.
 */
export const KNOWN_FAILURES: readonly KnownFailure[] = [
  // The page is cut at a facts marker quoted in code.
  ...known('W1', [13053], [
    ...by(SAVES, FILE, 'facts marker quoted in code'), ...by(SAVES, OWNER, 'facts marker quoted in code'), ...by(SAVES, "the owner's copy loses no line", 'facts marker quoted in code'),
  ]),
  ...known('W2', [13053], [
    'the edit succeeds (facts marker quoted in code, targeted edit)', ...by(SAVES, ONE_WORD_FILE, 'facts marker quoted in code'), ...by(SAVES, ONE_WORD_OWNER, 'facts marker quoted in code'),
  ]),
  // A save rewrites a hand-written table and tag list, and `capture` adds properties.
  ...known('W1', [13433, 13432], [
    ...by(SAVES, FILE, 'hidden facts'), ...by(SAVES, OWNER, 'hidden facts'), ...PLAIN_PAGES.flatMap(page => [...by(['capture'], FILE, page), ...by(['capture'], OWNER, page)]),
  ]),
  ...known('W2', [13433], [
    ...by(EVERY_ROUTE, ONE_WORD_FILE, 'hidden facts'), ...by(SAVES, ONE_WORD_OWNER, 'hidden facts'),
    ...PLAIN_PAGES.flatMap(page => [...by(['capture'], ONE_WORD_FILE, page), ...by(['capture'], ONE_WORD_OWNER, page)]),
    "an intended cut takes no other line from the owner's copy", 'an intended cut takes no other line from the file',
  ]),
  // Properties and Windows line ends are written anew.
  ...known('W1', [13043, 13433], ['unusual properties', 'Windows line ends'].flatMap(page => [...by(['capture'], FILE, page), ...by(['capture'], OWNER, page)])),
  ...known('W2', [13043], ['unusual properties', 'Windows line ends'].flatMap(page => by(EVERY_ROUTE, ONE_WORD_FILE, page))),
  ...known('W2', [13433], ['unusual properties', 'Windows line ends'].flatMap(page => by(['capture'], ONE_WORD_OWNER, page))),

  ...known('I1', [13094], ['the page keeps its links after a page that links to it is edited']),
  ...known('I1', [13015], [
    `the page is at its new name ${MOVED}`, ...['facts', 'events', 'tags', 'links', 'earlier versions'].map(part => `the page keeps its ${part} ${MOVED}`),
    'the deleted page is not among the earlier versions',
  ]),
  // Names in another script or with an accent share one entity, or are refused.
  ...known('I2', [13156], [
    ...['Acme Example', 'Acme Example 中国', 'Café Example', 'Cafe Example'].flatMap(name => twice(`${name} has no other entity's fact`)), ...twice("the name without a page has no other entity's fact"),
    ...['Zoë Example', 'Zoe Example'].flatMap(name => [`a fact can be saved for ${name}`, ...twice(`${name} has its own fact`)]),
  ]),
  ...known('I2', [12342], ['Café Example has its own page', ...twice('the page of Café Example is there')]),
  ...known('I3', [12342], ['a rebuilt brain has every page under its name']),
  ...known('D1', [13458], ['a fact in a line added to the file is saved']),
  ...known('D1', [13291], ['after the first note is deleted', 'after its file reappears', 'after the restore'].map(when => `the shared fact is current ${when}`)),
  ...known('D2', [13259], ['the old fact is not current after the note is read again', 'the old fact is not current after maintenance', 'the history marks the old fact as replaced']),
];

/** Planted faults that change nothing, because the engine already behaves like that. The open issue is the evidence. */
export const ALREADY_BROKEN: readonly { scenario: string; fault: string; engines: readonly string[]; issue: number }[] = [
  { scenario: 'W1', fault: 'a marker quoted in code cuts the page', engines: ENGINES, issue: 13053 },
  { scenario: 'I1', fault: 'a typed link is lost when the page that holds it is edited', engines: ENGINES, issue: 13094 },
  { scenario: 'I3', fault: 'a rebuilt page loses the accent of its name', engines: ENGINES, issue: 12342 },
];
