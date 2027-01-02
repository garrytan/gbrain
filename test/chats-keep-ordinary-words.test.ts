/**
 * Saving a chat took ordinary text away for good: a link or page name with `pa-` in it was taken for a Voyage key (#13744),
 * and a word after a password label was hidden in the whole chat (#13618). Links and words now stay; keys, and the value
 * right after the label, are still hidden. Synthetic text only. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { operationsByName } from '../src/core/operations.ts';
import { redactRetrievalOutput } from '../src/core/search/output-redaction.ts';
import { redactFindings, scanText, TRANSCRIPT_LANE_SCAN_OPTS } from '../src/core/secret-scan.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { redactSession } from '../src/core/transcripts/render.ts';
import { hidesName, maskedBefore, withoutAddedText } from '../src/core/transcripts/saved-page.ts';
import { keepSavedTurns } from '../src/core/transcripts/saved-turns.ts';
import { setFilteredMessages, type ParsedSession } from '../src/core/transcripts/types.ts';
import { withholdReply } from '../src/core/libraries/session-mark.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, openTranscriptEngine, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-ordinary-words-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MARK = '<REDACTED:labeled_credential>';
const LINK = 'Read later: https://news.example.com/2026/pa-house-votes-on-the-new-budget';
const PLAIN = [
  LINK,
  'See [[places/springfield-pa-home-inspection-checklist]] before Friday.',
  'Saved as pa-notes-from-the-planning-meeting-2026-10-02.md',
  'https://example.com/Springfield-pa-House-Votes-On-The-New-Budget-2026',
  'https://example.com/moten-pa-svenska-for-nyborjare-i-oktober',
  'wiki/pa-GitHub-and-YouTube-accounts-for-the-club.md',
  'https://example.com/story-pa-0f3c9a77d1e24b5c8a6690bb12fe34cd',
  'photos/IMG-pa-20261002_0915_DSC00412_EDITED',
];
const BODY = ['Vv1Bb2Nn3Mm4Kk5Jj6', 'Hh7Gg8Ff9Dd0Ss1Aa2', 'Qq3Ww4E'].join('');
const KEY = ['pa', BODY].join('-');
/** Random characters with a `-` and a `_` in them, as a real key can have. */
const SPLIT_KEY = ['pa', 'k7Qw-Zr2mXb9_TtLc4VhN8sYdJ1fGpRu6EoKa3WiM5'].join('-');

describe('the voyage rule', () => {
  test('a link, a page name and a file name with pa- are not keys', () => {
    for (const text of PLAIN) expect({ text, found: scanText(text, TRANSCRIPT_LANE_SCAN_OPTS).map(f => f.pattern) }).toEqual({ text, found: [] });
  });
  test('a search result shows them', () => {
    for (const text of PLAIN) expect(redactRetrievalOutput([{ slug: 'notes/budget', chunk_text: text }], {}).results[0]).toEqual({ slug: 'notes/budget', chunk_text: text });
  });
  test('a key is still found: plain, cut off, with more behind it, inside escaped JSON and in a link', () => {
    for (const key of [KEY, SPLIT_KEY]) {
      for (const text of [`VOYAGE_API_KEY=${key}`, `It is ${key}.`, `It is ${key.slice(0, 30)}`, `=${key}/`, `${key}-old`, `{\\"key\\":\\"x\\n${key}\\"}`, `https://example.com/?k=${key}&v=1`]) {
        expect({ text, found: scanText(text).map(f => f.pattern) }).toEqual({ text, found: ['voyage'] });
        expect(redactFindings(text).text).not.toContain(key.slice(3, 30));
      }
    }
  });
  test('of 20,000 random keys every one is found', () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let seed = 13744;
    const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return letters[seed >>> 26]!; };
    const missed = Array.from({ length: 20_000 }, () => `pa-${Array.from({ length: 43 }, next).join('')}`).filter(key => scanText(key).length === 0);
    expect(missed).toEqual([]);
  });
});

describe('publishing a note', () => {
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const publish = async (name: string, content: string) => {
    const [remote, root, home] = [join(dir, `${name}.git`), join(dir, name), join(dir, `${name}-home`)];
    mkdirSync(home);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    execFileSync('git', ['clone', '-q', remote, root], { stdio: 'ignore' });
    git(root, 'checkout', '-q', '-b', 'main');
    writeFileSync(join(root, 'readme.md'), 'start\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'init'); git(root, 'push', '-q', '-u', 'origin', 'main');
    writeFileSync(join(root, 'budget.md'), content);
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'add a note');
    const result = await withEnv({ GBRAIN_HOME: home, GBRAIN_SECRETS_ON_PUSH: undefined }, () => commitAndPush({ repo: root, cwd: root, paths: [], pushOnly: true }));
    return { outcome: result.outcome, local: readFileSync(join(root, 'budget.md'), 'utf8'), remote: `${git(remote, 'show', 'main:budget.md')}\n` };
  };

  test('links and page names arrive as they were written, in the remote and in the checkout', async () => {
    const note = `# Budget\n\n${PLAIN.join('\n')}\n`;
    expect(await publish('link', note)).toEqual({ outcome: 'pushed', local: note, remote: note });
  }, 60_000);
  test('a key in a note is still replaced before the push', async () => {
    const got = await publish('key', `# Setup\n\nVOYAGE_API_KEY=${KEY}\n`);
    expect(got.outcome).toBe('pushed');
    expect(got.remote).not.toContain(BODY);
    expect(got.remote).toContain('<REDACTED:voyage:');
  }, 60_000);
});

const COMPOSE = ['services:', '  db:', '    image: postgres:16', '    environment:', '      POSTGRES_USER: postgres', '      POSTGRES_PASSWORD: postgres'].join('\n');
const COMPOSE_SAVED = COMPOSE.replace('POSTGRES_PASSWORD: postgres', `POSTGRES_PASSWORD: ${MARK}`);
const TALK = 'The postgres container is up; connect with postgresql://localhost:5432/app or run postgres --version.';

describe('a value after a password label is hidden there only', () => {
  const redact = (texts: string[], title?: string) => {
    const { session } = redactSession({ meta: { harness: 'claude-code', sessionId: 'plain-words-0001', startedAt: '2026-10-06T09:00:00.000Z', ...(title ? { title } : {}) },
      messages: texts.map((text, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', timestamp: `2026-10-06T09:00:0${i}.000Z`, text })) }, { userPatternsPath: '/nonexistent', keepWords: true });
    return [...session.messages.map(m => m.text), ...(title ? [session.meta.title!] : [])];
  };
  const table = (password: string) => `| service | user | password |\n|---|---|---|\n| postgres | postgres | ${password} |`;
  const page = 'implemented-2026-10-02';
  for (const [name, said, saved, later] of [
    ['a compose file', COMPOSE, COMPOSE_SAVED, TALK],
    ['a checklist', '- Reset password: complete', `- Reset password: ${MARK}`, 'The complete import is still incomplete: two files were not completely read.'],
    ['a table', table('postgres'), table(MARK), 'Restart postgres first.'],
    ['a line that names a page', `Reset password: ${page}`, 'Reset password: <REDACTED:high_entropy_assignment>', `See [[notes/${page}]] and ${page}.md.`],
    ['a label with its value on the next line', 'password:\nwordpress2024', `password:\n${MARK}`, 'The wordpress2024 folder holds the old site.'],
    ['a name with many consonants', 'password: postgresql', `password: ${MARK}`, 'Start postgresql first.'],
    ['a login pair', 'login: alice-example / springfield7', `login: alice-example / ${MARK}`, 'The springfield7 office opens at nine.'],
  ] as const) test(`${name} leaves the rest of the chat and its title readable`, () => {
    expect(redact([said, later], later)).toEqual([saved, later, later]);
  });

  test('the same for an assignment whose name says password', () => {
    const [said, later] = redact(['SMTP_PASSWORD=wordpress-2024-site', 'The wordpress-2024-site folder holds the old site.']);
    expect(said).toMatch(/^SMTP_PASSWORD=<REDACTED:[a-z_]+>$/);
    expect(later).toBe('The wordpress-2024-site folder holds the old site.');
  });
  test('a generated password is still hidden wherever the chat repeats it', () => {
    for (const value of [['Xk29fjQ2', 'mmzPq81'].join(''), ['Tr0ub4', 'dor&3x'].join(''), ['k7Qw-Zr2mX', 'b9_TtLc4V'].join(''), ['9f3a7c1e4b8d2056', 'a1f9e3c7b2d48019'].join(''),
      ['9F3A7C1E4B8D2056', 'A1F9E3C7B2D48019'].join(''), '550e8400-e29b-41d4-a716-446655440000', ['K7Q2M9X4P8', 'V3N6W1R5T2'].join(''), ['k7q2m9x4p8', 'v3n6w1r5t2'].join(''), 'kafWep-3jyqsy-xozvuw', 'kafwep-jyqsy3-Xozvuw', 'Vq8-tromble-Kestrel-57',
      'mysecret1234!', 'KQWZXM-4829-1736-5028', 'k7-q2-m9-x4-p8-v3', 'kafWep-4829-xozVuw', 'xkQp-8492-mVzR', 'KQWZXM-4829-1736']) {
      for (const said of [`password: ${value}`, `login: alice-example / ${value}`, `SMTP_PASSWORD=${value}`, `| user | password |\n|---|---|\n| alice-example | ${value} |`]) {
        for (const text of redact([said, `retrying with ${value} now`], `staging ${value}`)) expect({ said, text, has: text.includes(value) }).toEqual({ said, text, has: false });
      }
    }
  });
  test('the same for app passwords, a short hash and random letters in one case', () => {
    for (const value of [['qzvkmxwp', 'lrtnhsdj'].join(''), ['eamiruto', 'nelasopi'].join(''), 'hqzv-kmxw-plrt-nhsd', 'eami-ruto-nela-sopi', 'kafwep-jyqsyx-xozvuw', 'bdfa7391', ['wqxzkv', 'npbtrm'].join(''), ['QZVKMXWP', 'LRTNHSDJ'].join(''), 'xkQp/mVzR'])
      for (const said of [`password: ${value}`, `SMTP_PASSWORD=${value}`, `Password:\n${value}`, table(value)])
        for (const text of redact([said, `config/mail.ts now has pass: '${value}'`], `staging ${value}`)) expect({ said, text, has: text.includes(value) }).toEqual({ said, text, has: false });
  });
  test('a password of letters with a sign behind them in a table, and one of digits, is still hidden wherever the chat repeats it', () => {
    expect(redact([table('xKpqmVrt!'), 'retrying with xKpqmVrt! now'])).toEqual([table(MARK), `retrying with ${MARK} now`]);
    for (const said of ['password: 3847-2910-5827-4910', table('3847-2910-5827-4910')]) expect(redact([said, 'retrying with 3847-2910-5827-4910 now']).join('\n')).not.toContain('3847-2910');
  });
  test('the same for short ones, for digits alone, and with a sign at the end', () => {
    for (const [said, value] of [['passcode: 73918462', '73918462'], ['password: 4829-1736', '4829-1736'], ['password: "mysecret1234;"', 'mysecret1234;'], [table('xKpqmVrt;'), 'xKpqmVrt;'], ['password: mysecret1234?', 'mysecret1234'], ['password: xkqp/8492:mvzr', 'xkqp/8492:mvzr'], ['credential_password:\nspringfield7', 'springfield7']] as const)
      for (const text of redact([said, `retrying with ${value} now`], `staging ${value}`)) expect({ said, text, has: text.includes(value) }).toEqual({ said, text, has: false });
  });
  test('a key, a token and a bearer value are still hidden wherever the chat repeats them', () => {
    const value = ['q7Zk2mXb9T', 'tLc4VhN8sYd'].join('');
    for (const said of [`API_TOKEN=${value}`, `password_reset_token=${value}`, `Authorization: Bearer ${value}`, `API key:\n${value}`, `Cookie: session=${value}`]) {
      for (const text of redact([said, `retrying with ${value} now, and my_${value}`], `staging ${value}`)) expect({ said, text, has: text.includes(value) }).toEqual({ said, text, has: false });
    }
    for (const [said, word] of [['Cookie: password=mycookievalue2026', 'mycookievalue2026'], ['password_reset_token: springfield7', 'springfield7'], ['password_token:\n9f3a7c1e4b8d2056', '9f3a7c1e4b8d2056']] as const)
      expect(redact([said, `used ${word}`]).join('\n')).not.toContain(word);
    expect(redact([`the key is ${KEY}`, `token_${KEY}`]).join()).not.toContain(BODY);
  });
  test('a label that names a token or secret as well hides a word-like value everywhere, wherever the value stands', () => {
    for (const label of ['password_token', 'password_reset_token', 'secret_password']) for (const value of ['springfield7', 'myresettoken2026', 'mysecret2026'])
      for (const said of [[`${label}: ${value}`], [`${label}:\n${value}`], [`${label}:`, value], ...(label === 'secret_password' ? [[`| ${label} | ${value} |`], [`| user | ${label} |\n|---|---|\n| alice-example | ${value} |`]] : [])])
        for (const text of redact([...said, `used ${value} again`], `staging ${value}`)) expect({ said, text, has: text.includes(value) }).toEqual({ said, text, has: false });
  });
  test('a password in the next message is hidden there, and its word stays readable elsewhere', () => {
    expect(redact(['password:', 'springfield7', 'The springfield7 office opens at nine.'])).toEqual(['password:', MARK, 'The springfield7 office opens at nine.']);
  });
});

test('without keepWords, as the rust-next archive saves, a link and a word after a password label are hidden as they were', () => {
  const hide = (...texts: string[]) => redactSession({ meta: { harness: 'claude-code', sessionId: 'plain-words-0002' }, messages: texts.map(text => ({ role: 'user', timestamp: '', text })) }, { patterns: [] });
  const { session, besideLabel } = hide(LINK, 'POSTGRES_PASSWORD: postgres', 'The postgres container is up.', KEY);
  expect(session.messages.map(m => m.text)).toEqual(['Read later: https://news.example.com/2026/<REDACTED:voyage>', `POSTGRES_PASSWORD: ${MARK}`, `The ${MARK} container is up.`, '<REDACTED:voyage>']);
  expect(besideLabel).toBeUndefined();
});

test('a long line without spaces and with many @ is read once, also beside a hidden token', () => {
  const line = `{${Array.from({ length: 16_000 }, (_, n) => `"@example/garden-${n}":{"version":"3.0.4"}`).join(',')}}`;
  const text = `NPM_TOKEN=<REDACTED:high_entropy_assignment>\n${line}`;
  const began = performance.now();
  expect(maskedBefore(text, true).map(piece => piece.text).join('')).toBe(text);
  expect(hidesName(text)).toBe(false);
  // Milliseconds; reading the rest of the line again from every @ takes over a minute.
  expect(performance.now() - began).toBeLessThan(5_000);
  expect(maskedBefore(`${line} alice@<REDACTED:voyage>.com`, true).filter(piece => piece.was).map(piece => piece.text)).toEqual(['alice@<REDACTED:voyage>.com']);
}, 300_000);

describe('a page that an earlier version saved with links hidden as keys', () => {
  const V = '<REDACTED:voyage>';
  const at = (minute: number) => `2026-12-08T10:0${minute}:00.000Z`;
  type Line = readonly [label: 'User' | 'Assistant', minute: number, text: string];
  /** The turns to write: the page's, with the chat as its file has it now. */
  const again = (saved: readonly Line[], file: readonly Line[], { withheld, unread, undated }: { withheld?: number; unread?: 'place'; undated?: boolean } = {}) => {
    const session: ParsedSession = { meta: { harness: 'claude-code' as const, sessionId: 'links-before-0001', startedAt: at(0) }, messages: file.map(([label, minute, text]) => ({ role: label === 'User' ? 'user' as const : 'assistant' as const, timestamp: undated ? '' : at(minute), text })) };
    if (withheld !== undefined) session.messages[withheld] = withholdReply(session.messages[withheld]!);
    const redact = (one: ParsedSession) => redactSession(one, { userPatternsPath: '/nonexistent', keepWords: true });
    const plain = redact(session);
    const turns = saved.map(([label, minute, text]) => ({ label, timestamp: at(undated ? 0 : minute), text }));
    return (keepSavedTurns({ turns, ownerKnown: true, parts: 1 }, session, plain, redact, unread ? { unread } : {})?.redacted ?? plain).session.messages.map(m => m.text);
  };
  const LINKED = 'Check https://example.com/pa-house-votes-on-the-new-budget';
  const MASKED = `Check https://example.com/${V}`;

  test('a secret beside the link that only the page still knows stays hidden', () => {
    const value = ['q7Zk2mXb9T', 'tLc4VhN8sYd'].join('');
    expect(again([['User', 0, 'Hello'], ['Assistant', 1, `${MASKED} with <REDACTED:bearer>`]], [['User', 0, 'Hello'], ['Assistant', 1, `${LINKED} with ${value}`]])).toEqual(['Hello', `${LINKED} with <REDACTED:bearer>`]);
  });
  test('a turn the chat has lost stays as it is beside another one that begins the same', () => {
    const lost = `Read more at https://example.com/${V}`, other = 'Read more at https://example.com/changelog and let me know.';
    expect(again([['Assistant', 0, lost]], [['Assistant', 0, other]]).sort()).toEqual([lost, other]);
    expect(again([['User', 0, V]], [['User', 0, 'Please delete the old backup after checking.']]).sort()).toEqual([V, 'Please delete the old backup after checking.']);
  });
  test('the link goes to the turn that had it, not to an earlier one that reads the same', () => {
    expect(again([['User', 0, MASKED], ['Assistant', 0, 'Thanks, that key worked.'], ['User', 0, MASKED]], [['User', 0, LINKED]])).toEqual([MASKED, 'Thanks, that key worked.', LINKED]);
  });
  test('a turn with an address and a link that were both hidden is there once, with both', () => {
    expect(again([['User', 0, `Email <REDACTED:user-pattern> about ${MASKED}`]], [['User', 0, `Email alice-example@example.com about ${LINKED}`]])).toEqual([`Email alice-example@example.com about ${LINKED}`]);
  });
  test('a key and a link in one turn: the key stays hidden', () => {
    expect(again([['User', 0, `${V} and ${MASKED}`], ['User', 1, 'Only here']], [['User', 0, `${KEY} and ${LINKED}`]])).toEqual([`${V} and ${LINKED}`, 'Only here']);
  });

  const WPA = 'Check wpa-supplicant-configuration-file.conf for the wifi config.';
  const SAID = `VOYAGE_API_KEY=${KEY}`, HID = `VOYAGE_API_KEY=${V}`;
  test('links and names that the page shows stay when the chat has lost the message or withholds the reply', () => {
    for (const shown of [WPA, LINKED, `${LINKED} and ${WPA}`]) {
      const page: Line[] = [['User', 0, HID], ['Assistant', 1, shown], ['User', 2, 'Got it.']];
      expect(again(page, [['User', 0, SAID], ['User', 2, 'Got it.']])).toEqual([HID, shown, 'Got it.']);
      expect(again(page, [['User', 0, SAID], ['Assistant', 1, shown], ['User', 2, 'Got it.']], { withheld: 1 })).toEqual([HID, shown, 'Got it.']);
      expect(again([...page, ['User', 3, MASKED]], [['User', 0, SAID], ['User', 2, 'Got it.'], ['User', 3, LINKED]])).toEqual([HID, shown, 'Got it.', LINKED]);
    }
  });
  test('a login address an earlier version hid stays hidden beside a link or a name with pa- in it', () => {
    const mark = '<REDACTED:user-pattern>';
    for (const shown of ['wpa-supplicant-configuration-file.conf', 'pa-house-votes-on-the-new-budget'])
      expect(again([['User', 0, HID], ['User', 1, `Account ${mark} uses ${shown}`]], [['User', 0, SAID], ['User', 1, `Account alice-example@example.com uses ${shown}`]], { unread: 'place' })).toEqual([HID, `Account ${mark} uses ${shown}`]);
    expect(again([['User', 0, HID], ['User', 1, `Account ${mark} uses ${V}`]], [['User', 0, SAID], ['User', 1, 'Account alice-example@example.com uses pa-house-votes-on-the-new-budget']], { unread: 'place' })).toEqual([HID, `Account ${mark} uses pa-house-votes-on-the-new-budget`]);
    const address = 'alice@tampa-bay-buccaneers-season-schedule.com';
    const got = again([['User', 0, HID], ['User', 1, `login: ${mark} / ${MARK}`], ['User', 2, `Signed in as ${mark}.`]], [['User', 0, SAID], ['User', 2, `Signed in as ${address}.`]]);
    expect(got).toEqual([HID, `login: ${mark} / ${MARK}`, `Signed in as ${mark}.`]);
  });
  test('a turn with such an address and a hidden link is there once', () => {
    expect(again([['User', 0, `Email <REDACTED:user-pattern> about https://example.com/${V}`]], [['User', 0, 'Email alice@tampa-bay-buccaneers-season-schedule.com about https://example.com/pa-house-votes-on-the-new-budget']]))
      .toEqual(['Email alice@tampa-bay-buccaneers-season-schedule.com about https://example.com/pa-house-votes-on-the-new-budget']);
  });
  test('a login address whose own name has pa- in it stays hidden, and so does the turn that was hidden around it', () => {
    const mark = '<REDACTED:user-pattern>';
    expect(again([['User', 0, `Account ${mark} signed in.`]], [['User', 0, 'Account alice@pa-house-votes-on-the-new-budget.com signed in.']], { unread: 'place' })).toEqual([`Account ${mark} signed in.`]);
    for (const address of ['alice@pa-house-votes-on-the-new-budget.com', 'pa-house-votes-on-the-new-budget@example.com']) for (const link of [LINKED, 'Thanks.'])
      expect(again([['User', 0, `Write to ${address.replace('pa-house-votes-on-the-new-budget', V)}. ${link.replace(LINKED, MASKED)}`]], [['User', 0, `Write to ${address}. ${link}`]])).toEqual([`Write to ${address}. ${link}`]);
  });
  test('a login address of which an earlier version hid a part stays hidden when the chat has lost the message that named it', () => {
    const lost = `login: alice@${V}.com / ${MARK}`, kept = `Signed in as alice@${V}.com.`;
    expect(again([['User', 0, lost], ['User', 1, kept]], [['User', 1, 'Signed in as alice@pa-house-votes-on-the-new-budget.com.']]).join('\n')).not.toContain('pa-house-votes');
  });
  test('the same when that message was a password with the shape of an address, or said `pw:` first, and when only the page before tells', () => {
    const kept = `Signed in as alice@${V}.com.`, now: Line = ['User', 2, 'Signed in as alice@pa-house-votes-on-the-new-budget.com.'];
    for (const lost of [[['User', 0, `password: ${MARK}${V}${MARK}`]], [['User', 0, 'pw:'], ['User', 1, `alice@${V}.com`]]] as Line[][]) expect(again([...lost, ['User', 2, kept]], [now]).join('\n')).not.toContain('pa-house-votes');
    expect(again([['User', 2, kept]], [now], { unread: 'place' }).join('\n')).not.toContain('pa-house-votes');
  });
  test('a token with pa- in it that only the page still knows stays hidden', () => {
    const page: Line[] = [['User', 0, 'API_TOKEN=<REDACTED:high_entropy_assignment>'], ['User', 1, 'Calling API with <REDACTED:high_entropy_assignment> now.']];
    expect(again(page, [['User', 1, 'Calling API with pa-prod-access-token-2026 now.']])).toEqual(page.map(turn => turn[2]));
  });
  test('a turn that hides a part of an address, or a link beside a literal <REDACTED>, stays beside another message with the same words', () => {
    for (const [was, now] of [[`Note alice@${V}.com`, `Note ${KEY}`], [`Send to alice@${V}.com please.`, 'Send to alice-example@example.com please.'], [`Check ${V} and <REDACTED>`, 'Check pa-house-votes-on-the-new-budget and alice-example@example.com']] as const) {
      const got = again([['User', 0, was]], [['User', 0, now]]);
      expect({ was, turns: got.length, kept: got.includes(was) }).toEqual({ was, turns: 2, kept: true });
    }
  });
  test('a lost turn goes only when the chat took back that message, not one with an address in the place of its link', () => {
    const session: ParsedSession = { meta: { harness: 'claude-code', sessionId: 'links-before-0003', startedAt: at(0) }, messages: [{ role: 'user', timestamp: at(0), text: 'Hello' }] };
    setFilteredMessages(session, [{ role: 'assistant', timestamp: at(1), text: 'Send to alice-example@example.com please.' }]);
    const redact = (one: ParsedSession) => redactSession(one, { userPatternsPath: '/nonexistent', keepWords: true });
    const kept = keepSavedTurns({ turns: [{ label: 'User', timestamp: at(0), text: 'Hello' }, { label: 'Assistant', timestamp: at(1), text: `Send to ${V} please.` }], ownerKnown: true, parts: 1 }, session, redact(session), redact);
    expect(kept?.redacted.session.messages.map(m => m.text)).toEqual(['Hello', `Send to ${V} please.`]);
  });
  test('a lost turn on an edited page keeps its lines beside a short message of the same minute', () => {
    const turn = { label: 'User', timestamp: at(0) };
    for (const mark of [V, MARK]) {
      const turns = [{ ...turn, text: `${mark}\nHere is the context for that key.` }, { ...turn, text: 'Thanks.' }];
      expect(withoutAddedText({ edited: true, turns }, [{ ...turn, text: 'Thanks.' }], {}, [], new Map([['postgres', 'labeled_credential']]))).toEqual(turns);
    }
  });
  test('an address whose whole domain was the word of a password is there once', () => {
    const said: Line = ['User', 0, 'POSTGRES_PASSWORD: acme-corp.com'];
    expect(again([['User', 0, `POSTGRES_PASSWORD: ${MARK}`], ['User', 1, `Email alice@${MARK} today.`]], [said, ['User', 1, 'Email alice@acme-corp.com today.']])).toHaveLength(2);
  });
  test('a message that itself says <REDACTED> is not taken for a turn with a hidden address', () => {
    expect(again([['User', 0, `Note alice@${V}.com`]], [['User', 0, 'Note <REDACTED>']]).sort()).toEqual([`Note alice@${V}.com`, 'Note <REDACTED>'].sort());
    expect(again([['User', 0, 'Note <REDACTED>']], [['User', 0, 'Note <REDACTED>'], ['User', 1, 'Thanks.']])).toEqual(['Note <REDACTED>', 'Thanks.']);
  });
  test('a lost turn with a hidden link stays beside one that has an address in its place', () => {
    expect(again([['User', 0, `Send to ${V} please.`]], [['User', 0, 'Send to alice-example@example.com please.']]).sort()).toEqual([`Send to ${V} please.`, 'Send to alice-example@example.com please.'].sort());
  });
  test('a turn in which the word of a password stood twice in one address or back to back is there once', () => {
    const said = 'POSTGRES_PASSWORD: postgres';
    for (const text of ['Mail postgres@postgres.com please.', 'Run postgrespostgres now.', 'Open postgres@db.postgres.example.com now.']) {
      const got = again([['User', 0, `POSTGRES_PASSWORD: ${MARK}`], ['User', 1, text.replaceAll('postgres', MARK)]], [['User', 0, said], ['User', 1, text]]);
      expect({ text, turns: got.length }).toEqual({ text, turns: 2 });
    }
  });
  test('a note below a turn stays apart where a hidden word stood in quotes or several times in one name', () => {
    const turn = { label: 'User', timestamp: at(0) };
    for (const said of ['echo "postgres and postgres and redis"', 'Run postgres_postgres_postgres now.']) {
      const was = said.replaceAll('postgres', MARK);
      expect(withoutAddedText({ edited: true, turns: [{ ...turn, text: `${was}\nMy personal note.` }] }, [{ ...turn, text: said }], {}, [], new Map([['postgres', 'labeled_credential']]))).toEqual([{ ...turn, text: was }]);
    }
  });
  test('a long message whose hidden link stands in a later block is there once', () => {
    const filler = Array.from({ length: 900 }, (_, n) => `Line ${n} of the long message about the garden plan.`).join('\n');
    const whole = `${filler}\n${LINKED}\nThe end.`;
    const cut = filler.indexOf('Line 300 ');
    const second = filler.indexOf('Line 600 ');
    const blocks = [filler.slice(0, cut), filler.slice(cut, second), `${filler.slice(second)}\n${MASKED}\nThe end.`].map((text): Line => ['User', 0, text.trimEnd()]);
    expect(again(blocks, [['User', 0, whole], ['Assistant', 1, 'Read it.']])).toEqual([whole, 'Read it.']);
  });
  test('a turn with a hidden address, one it shows and a hidden link is there once', () => {
    const text = (address: string, link: string) => `From bob-example@example.com: secret ${address} read https://news.example.com/2026/${link}`;
    const got = again([['User', 0, text('<REDACTED:user-pattern>', V)]], [['User', 0, text('alice-example@example.com', 'pa-house-votes-on-the-new-budget')]]);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain('pa-house-votes-on-the-new-budget');
  });
  test('a turn does not get the link of another turn that shows its own', () => {
    const text = (link: string) => `Email bob-example@example.com about https://news.example.com/2026/${link}`;
    const page: Line[] = [['User', 0, text('pa-house-votes-on-the-new-budget')], ['Assistant', 0, 'Thanks, saved that.'], ['User', 0, text(V)]];
    expect(again(page, [page[0]!])).toEqual(page.map(turn => turn[2]));
    for (const [shown, other] of [['pa-house-votes-on-the-new-budget', 'pa-senate-votes-on-the-old-budget']]) expect(again([['User', 0, text(shown!)]], [['User', 0, text(other!)]]).sort()).toEqual([text(shown!), text(other!)].sort());
  });
  test('of two turns that read the same, each stays at its place in the chat', () => {
    const page: Line[] = [['User', 0, MASKED], ['Assistant', 0, `Saved ${MASKED}`], ['User', 0, MASKED]];
    const file: Line[] = [['User', 0, LINKED], ['Assistant', 0, `Saved ${LINKED}`]];
    expect(again(page, [...file, ['User', 2, 'Thanks.']])).toEqual([LINKED, `Saved ${LINKED}`, MASKED, 'Thanks.']);
    expect(again(page, [...file, ['User', 0, `${LINKED} and tell me.`]])).toEqual([LINKED, `Saved ${LINKED}`, `${LINKED} and tell me.`]);
  });
  test('a turn is there once when a link in it now counts as the password it stands for', () => {
    const said = (value: string, link: string) => `Read ${link} first.\npassword:\n${value}`;
    expect(again([['User', 0, said(V, MASKED)], ['User', 1, 'Only here']], [['User', 0, said('pa-house-votes-on-the-new-budget', LINKED)]])).toEqual([said(MARK, LINKED), 'Only here']);
  });
  test('words an earlier version hid in the whole chat come back once, in a chat without times too', () => {
    const file: Line[] = [['User', 0, 'POSTGRES_PASSWORD: postgres'], ['Assistant', 1, 'The postgres container is up.'], ['User', 2, 'And postgres again?']];
    const page = file.map(([label, minute, text]): Line => [label, minute, text.replaceAll('postgres', MARK)]);
    const now = [`POSTGRES_PASSWORD: ${MARK}`, file[1]![2], file[2]![2]];
    for (const undated of [false, true]) {
      expect(again(page, file, { undated })).toEqual(now);
      expect(again(page.slice(0, 2), file, { undated })).toEqual(now);
      expect(again(page, [...file, ['Assistant', 3, 'postgres --version']], { undated })).toEqual([...now, 'postgres --version']);
    }
    expect(again(page, [file[0]!, file[2]!])).toEqual([now[0]!, page[1]![2], now[2]!]);
  });
  test('two turns that differ only in an address they show are not taken for each other', () => {
    expect(again([['User', 0, `Email bob-example@example.com about ${MASKED}`]], [['User', 0, `Email alice-example@example.com about ${LINKED}`]]).sort())
      .toEqual([`Email alice-example@example.com about ${LINKED}`, `Email bob-example@example.com about ${MASKED}`]);
  });
  test('a turn the chat took back goes, with its link hidden too', () => {
    const session: ParsedSession = { meta: { harness: 'claude-code', sessionId: 'links-before-0002', startedAt: at(0) }, messages: [{ role: 'user', timestamp: at(0), text: 'Hello' }] };
    setFilteredMessages(session, [{ role: 'assistant', timestamp: at(1), text: LINKED }]);
    const redact = (one: ParsedSession) => redactSession(one, { userPatternsPath: '/nonexistent', keepWords: true });
    const kept = keepSavedTurns({ turns: [{ label: 'User', timestamp: at(0), text: 'Hello' }, { label: 'Assistant', timestamp: at(1), text: MASKED }, { label: 'User', timestamp: at(2), text: 'Only here' }], ownerKnown: true, parts: 1 }, session, redact(session), redact);
    expect(kept?.redacted.session.messages.map(m => m.text)).toEqual(['Hello', 'Only here']);
  });
  test('a note below a turn stays, where the turn names a file with pa- in it beside a hidden link', () => {
    const turn = { label: 'User', timestamp: at(0) };
    const said = 'Check wpa-supplicant-configuration-file.conf\nRead https://example.com/';
    expect(withoutAddedText({ edited: true, turns: [{ ...turn, text: `${said}${V}\nMy note about the garden.` }] }, [{ ...turn, text: `${said}pa-house-votes-on-the-new-budget` }], {}, [], new Map())).toEqual([{ ...turn, text: `${said}${V}` }]);
  });
});

for (const backend of testBackends()) describe(`[${backend}] saved chats`, () => {
  let engine: BrainEngine;
  let reset: () => Promise<void>;
  let close: () => Promise<void>;
  beforeAll(async () => { ({ engine, reset, close } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close(); }, 60_000);
  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });

  const at = (minute: number) => `2026-12-08T11:0${minute}:00.000Z`;
  const ID = '019a0000-0000-7000-8000-000000013744';
  const TURNS: Turn[] = [['user', at(0), COMPOSE], ['assistant', at(1), TALK], ['user', at(2), `${PLAIN.join('\n')}\nThe key is ${KEY}`]];
  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const ingest = (turns: Turn[]) => local(async () => {
    const file = join(dir, `rollout-2026-12-08T11-00-00-${ID}.jsonl`);
    writeFileSync(file, [
      { timestamp: at(0), type: 'session_meta', payload: { id: ID, timestamp: at(0), cwd: '/w', originator: 'codex_cli_rs', cli_version: '1', source: 'cli' } },
      ...turns.map(([role, timestamp, text]) => (role === 'user' ? { timestamp, type: 'event_msg', payload: { type: 'user_message', message: text } }
        : { timestamp, type: 'response_item', payload: { type: 'message', role, content: [{ type: 'output_text', text }] } })),
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    expect((await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default' })).sessionsErrored).toBe(0);
  });
  const archive = (turns: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', to: '2026-12-08', now: new Date('2026-12-20T20:00:00Z'),
    makeContext: source => makeContext(engine, { source, dry_run: false }), readers: [staticReader('codex', [conversation('codex', 'thread-words', turns)])] }));

  for (const [name, source, save] of [['transcripts ingest', 'default', ingest], ['the conversation archive', 'conversations', archive]] as const)
    test(`${name}: links, page names and words stay when a chat is saved, read and saved again with more in it`, async () => {
      const more: Turn = ['assistant', at(3), 'The postgres volume is safe. See pa-house-votes-on-the-new-budget.'];
      for (const turns of [TURNS, TURNS, [...TURNS, more]]) {
        await save(turns);
        const [page] = (await archivedPages(engine, source)).filter(p => !p.slug.startsWith('conversations/days/'));
        const read = await local(async () => operationsByName.get_page!.handler({ ...await makeContext(engine, { source, dry_run: false }), remote: true }, { slug: page!.slug, source_id: source })) as { compiled_truth: string };
        for (const text of [page!.body, read.compiled_truth]) {
          for (const line of [TALK, `POSTGRES_PASSWORD: ${MARK}`, ...PLAIN, 'The key is <REDACTED:voyage>', ...turns.slice(3).map(t => t[2])]) expect(text).toContain(line);
          expect(text).not.toContain(BODY);
          expect(text.split('<REDACTED:')).toHaveLength(3);
        }
      }
    }, 120_000);

  test('the conversation archive: a scheduled job named like its password keeps the name of its page when the day goes on', async () => {
    const save = (turns: Turn[], former: boolean) => local(() => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', to: '2026-12-08', now: new Date('2026-12-20T20:00:00Z'), ...(former ? { redact: s => redactSession(s, { patterns: [] }) } : {}),
      readers: [staticReader('openclaw', [conversation('openclaw', 'agent:main:cron:1', turns, { verified: true, cronJob: 'postgres-backup' })])] }));
    await save(TURNS.slice(0, 2), true);
    const [before] = await pagesOf('conversations');
    expect(before!.slug).not.toContain('postgres');
    await save([...TURNS.slice(0, 2), ['user', at(4), 'The backup of postgres is done.']], false);
    const after = await pagesOf('conversations');
    expect(after.map(p => p.slug)).toEqual([before!.slug]);
    expect(after[0]!.body).toContain('The backup of postgres is done.');
  });

  const pagesOf = async (source: string) => (await archivedPages(engine, source)).filter(p => !p.slug.startsWith('conversations/days/'));
  /** What an earlier version saved: `words` under the mark it put there. Versions before 0.60.887.0 kept no record of what they hid. */
  const savedBefore = async (save: (turns: Turn[]) => Promise<unknown>, turns: Turn[], source: string, words: RegExp, rule: string) => {
    const list = join(dir, '.gbrain', 'harvest-private-patterns.txt');
    mkdirSync(join(dir, '.gbrain'), { recursive: true });
    writeFileSync(list, `${words.source}\n`);
    await save(turns);
    rmSync(list);
    await engine.executeRaw("UPDATE pages SET compiled_truth = replace(compiled_truth, '<REDACTED:user-pattern>', $2) WHERE source_id = $1", [source, `<REDACTED:${rule}>`]);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%' OR key LIKE '%~own.%'");
    return (await pagesOf(source)).map(p => p.body).join('\n');
  };
  const LINKED = `${LINK} and https://example.com/springfield-pa-home-inspection-checklist too.`;
  const long = `${LINKED}\n${Array.from({ length: 900 }, (_, n) => `Line ${n} of the long message about the garden plan.`).join('\n')}\n${LINK}`;
  for (const [name, source, save] of [['transcripts ingest', 'default', ingest], ['the conversation archive', 'conversations', archive]] as const) {
    for (const [what, message, more] of [['a message', LINKED, ''], ['a message longer than a part', long, ''], ['a last message that went on', LINKED, ' I read it.']] as const)
      test(`${name}: ${what} that an earlier version saved without its links gets them back once, and the chat can grow`, async () => {
        const turns: Turn[] = [['user', at(0), 'Two links for the club:'], ['assistant', at(1), message]];
        const before = await savedBefore(save, turns, source, /\bpa-[a-z-]{20,}/, 'voyage');
        expect(before).toContain('<REDACTED:voyage>');
        expect(before).not.toContain('pa-house-votes');
        const grown: Turn[] = [turns[0]!, ['assistant', at(1), message + more], ['user', at(2), 'Thank you for both.']];
        for (let run = 0; run < 2; run++) {
          await save(grown);
          const text = (await pagesOf(source)).map(p => p.body).join('\n');
          expect(text).not.toContain('<REDACTED:');
          expect(text).toContain(LINKED + more);
          expect(text.split(LINK)).toHaveLength(message.split(LINK).length);
          for (const words of ['Two links', 'too.', 'Thank you', ...(message === long ? ['Line 450 of'] : [])]) expect(text.split(words)).toHaveLength(2);
        }
      }, 180_000);

    test(`${name}: a note somebody wrote below such a message stays when the link comes back`, async () => {
      const turns: Turn[] = [['user', at(0), 'A link for the club:'], ['assistant', at(1), LINKED]];
      await savedBefore(save, turns, source, /\bpa-[a-z-]{20,}/, 'voyage');
      const [page] = await pagesOf(source);
      await engine.putPage(page!.slug, { ...(await engine.getPage(page!.slug, { sourceId: source }))!, compiled_truth: `${page!.body.trimEnd()}\nMy note about the garden.` }, { sourceId: source });
      for (let run = 0; run < 2; run++) {
        await save([...turns, ['user', at(2), 'Thank you for both.']]);
        const text = (await pagesOf(source)).map(p => p.body).join('\n');
        for (const words of ['My note about the garden.', LINKED, 'Thank you for both.']) expect(text.split(words)).toHaveLength(2);
        expect(text).not.toContain('<REDACTED:');
      }
    }, 120_000);

    test(`${name}: a note below a turn whose words an earlier version hid stays, and the words come back`, async () => {
      await savedBefore(save, TURNS.slice(0, 2), source, /postgres/, 'labeled_credential');
      const [page] = await pagesOf(source);
      const noted = page!.body.replace(/( --version\.)/, '$1\nMy note about the container.');
      expect(noted).not.toBe(page!.body);
      await engine.putPage(page!.slug, { ...(await engine.getPage(page!.slug, { sourceId: source }))!, compiled_truth: noted }, { sourceId: source });
      for (let run = 0; run < 2; run++) {
        await save([...TURNS.slice(0, 2), ['user', at(2), 'The postgres volume is safe.']]);
        const text = (await pagesOf(source)).map(p => p.body).join('\n');
        for (const words of ['My note about the container.', TALK, 'The postgres volume is safe.', 'image: postgres:16', '<REDACTED:']) expect(text.split(words)).toHaveLength(2);
      }
    }, 120_000);

    test(`${name}: a chat an earlier version saved hides no more when it grows, and has every message once`, async () => {
      const before = await savedBefore(save, TURNS.slice(0, 2), source, /postgres/, 'labeled_credential');
      expect(before).toContain('The <REDACTED:labeled_credential> container is up');
      await save([...TURNS.slice(0, 2), ['user', at(2), 'The postgres volume is safe.']]);
      const text = (await pagesOf(source)).map(p => p.body).join('\n');
      expect(text).toContain('The postgres volume is safe.');
      for (const words of ['container is up', 'image: ', 'volume is safe']) expect(text.split(words)).toHaveLength(2);
      expect(text.split('<REDACTED:').length).toBeLessThanOrEqual(before.split('<REDACTED:').length);
    }, 120_000);
  }
});
