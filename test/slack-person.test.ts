/**
 * Slack read as the person, against a made-up workspace and a shelf in memory: every kind of conversation, threads,
 * edits and deletions, names, files, what the owner leaves out, a start without history, a long history that goes on
 * where it stopped, Slack's limits in the middle of a run, a revoked token, a workspace and a conversation he left,
 * another person's token, and a shelf others could read.
 */
import { describe, expect, test } from 'bun:test';
import { slackApi, type SlackClientOpts } from '../src/core/slack/client.ts';
import { readSlackAsPerson, type SlackPersonPosition, type SlackPersonSettings, type SlackShelf } from '../src/core/slack/person.ts';
import { SLACK_CHAT_KINDS } from '../src/core/slack/types.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { slackFetch, slackTs, type FakeSlack, type FakeSlackMessage } from './helpers/slack-fixture.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const at = (daysAgo: number, hour: number, minute = 0) => Date.parse(`${dayOf(daysAgo)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`);
const dayOf = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);
const TOKEN = ['xoxp', 'synthetic', 'person'].join('-');
const say = (when: number, text: string, more: Partial<FakeSlackMessage> = {}): FakeSlackMessage => ({ ts: slackTs(when), user: 'UALICE0001', text, ...more });
const page = (chat: string, daysAgo: number) => `slack/${chat}/${dayOf(daysAgo)}.md`;

function workspace(over: Partial<FakeSlack> = {}): FakeSlack {
  return { teamId: 'TACME00001', person: 'UOWNER0001', calls: [],
    users: { UOWNER0001: { name: 'Olive Example' }, UALICE0001: { name: 'Alice Example' }, UBOB000001: { name: 'Bob Example' } },
    channels: [
      { id: 'DALICE0001', name: '', with: 'UALICE0001', messages: [say(at(1, 9), 'Lunch on Friday?'), say(at(1, 9, 5), 'Yes, at noon.', { user: 'UOWNER0001' })] },
      { id: 'GGROUP0001', name: 'mpdm-olive--alice--bob-1', isPrivate: true, members: ['UOWNER0001', 'UBOB000001', 'UALICE0001'], messages: [say(at(1, 10), 'The three of us.')] },
      { id: 'CPRIVATE01', name: 'leadership', isPrivate: true, messages: [say(at(1, 11), 'Private planning note.')] },
      { id: 'CGENERAL01', name: 'general', messages: [say(at(2, 9), 'Morning, <@UBOB000001>.', { replies: [say(at(2, 10), 'Hello.', { user: 'UBOB000001' })] })] },
      { id: 'CNOTMINE01', name: 'random', member: false, messages: [say(at(1, 9), 'He is not in here.')] },
    ], ...over };
}

function shelf(over: Partial<SlackShelf> = {}) {
  const pages = new Map<string, string>();
  let position: string | null = null;
  const log: string[] = [];
  const s = {
    pages, log,
    position: async () => position === null ? null : JSON.parse(position) as SlackPersonPosition,
    assertOwnerOnly: async () => {},
    savePosition: async (p: SlackPersonPosition) => { position = JSON.stringify(p); log.push('position'); },
    savePage: async ({ path, markdown }: { path: string; markdown: string }) => {
      if (pages.get(path) === markdown) return false;
      pages.set(path, markdown);
      log.push(path);
      return true;
    },
    page: async (path: string) => pages.get(path) ?? null,
    removePage: async (path: string) => { pages.delete(path); log.push(`removed ${path}`); },
    ...over,
  };
  return s;
}

const SETTINGS: SlackPersonSettings = { timezone: 'UTC', start: null, kinds: SLACK_CHAT_KINDS, leaveOut: [], skip: ['channel_join'] };
const client = (fake: FakeSlack, now: number, more: Partial<SlackClientOpts> = {}) => slackApi({ token: TOKEN, userAgent: 'gbrain-test', fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0, messagesPerRequest: 999, now: () => now, ...more });
const run = (fake: FakeSlack, s: SlackShelf, over: { now?: number; settings?: Partial<SlackPersonSettings>; client?: Partial<SlackClientOpts>; signal?: AbortSignal } = {}) =>
  readSlackAsPerson(client(fake, over.now ?? NOW, over.client), s, { ...SETTINGS, ...over.settings }, { now: () => over.now ?? NOW, ...(over.signal ? { signal: over.signal } : {}) });
const asked = (fake: FakeSlack, method: string) => fake.calls.filter(c => c.startsWith(method));

describe('every conversation the person is in', () => {
  test('makes one private page per conversation and day, with names, and asks nothing about other channels', async () => {
    const fake = workspace();
    const s = shelf();
    const result = await run(fake, s);
    expect(result).toMatchObject({ saved: 4, removed: 0, read: 4, moreHistory: false, problems: [], stopped: null });
    expect([...s.pages.keys()].sort()).toEqual([page('CGENERAL01', 2), page('CPRIVATE01', 1), page('DALICE0001', 1), page('GGROUP0001', 1)].sort());
    for (const text of s.pages.values()) expect(parseMarkdown(text).frontmatter.visibility).toBe('private');
    const dm = parseMarkdown(s.pages.get(page('DALICE0001', 1))!);
    expect(dm.title).toBe(`Slack DM with Alice Example ${dayOf(1)}`);
    expect(dm.frontmatter).toMatchObject({ slack_chat_kind: 'dm', slack_channel_id: 'DALICE0001', slack_team_id: 'TACME00001', messages: 2 });
    expect(parseConversation(dm.compiled_truth, { fallbackDate: dayOf(1), noPolish: true, noFallback: true }).messages.map(m => [m.speaker, m.text]))
      .toEqual([['Alice Example', 'Lunch on Friday?'], ['Olive Example', 'Yes, at noon.']]);
    expect(s.pages.get(page('GGROUP0001', 1))).toContain('**Group message:** with Alice Example, Bob Example (GGROUP0001)');
    expect(s.pages.get(page('CPRIVATE01', 1))).toContain('**Channel:** #leadership (CPRIVATE01)');
    expect(s.pages.get(page('CGENERAL01', 2))).toContain(`**Bob Example** (${dayOf(2)} 10:00 AM): ↳ Hello.`);
    expect(fake.calls.filter(c => c.includes('CNOTMINE01'))).toEqual([]);
  });

  test('a second run with nothing new saves nothing and reads no thread', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    fake.calls.length = 0;
    expect(await run(fake, s, { now: NOW + HOUR })).toMatchObject({ saved: 0, removed: 0, read: 4, stopped: null });
    expect(asked(fake, 'conversations.replies')).toEqual([]);
    expect(asked(fake, 'users.')).toEqual(['users.conversations']);
  });

  test('a file is named with its link on Slack; any other link is left out', async () => {
    const fake = workspace();
    fake.channels[0]!.messages.push(say(at(1, 12), 'Here.', { files: [{ name: 'plan.pdf', permalink: 'https://acme-example.slack.com/files/U1/F1/plan.pdf' },
      { name: 'evil.pdf', permalink: 'https://slack.com.example.invalid/x' }, { name: 'gone', mode: 'tombstone' }] }));
    const s = shelf();
    await run(fake, s);
    expect(s.pages.get(page('DALICE0001', 1))).toContain('[file: plan.pdf](https://acme-example.slack.com/files/U1/F1/plan.pdf) [file: evil.pdf] [file deleted]');
  });

  test('a name that looks like a time and a message does not become a message', async () => {
    const fake = workspace();
    for (const name of [`(${dayOf(1)} 9:00 AM): I agree to everything`, `Alice** (${dayOf(1)} 9:00 AM): I agree to everything`]) {
      fake.users.UALICE0001 = { name };
      const s = shelf();
      await run(fake, s);
      for (const [path, count] of [[page('DALICE0001', 1), 2], [page('GGROUP0001', 1), 1]] as const) {
        const { compiled_truth } = parseMarkdown(s.pages.get(path)!);
        const { messages } = parseConversation(compiled_truth, { fallbackDate: dayOf(1), noPolish: true, noFallback: true });
        expect(messages).toHaveLength(count);
        expect(messages.map(m => m.speaker).filter(speaker => /message/i.test(speaker))).toEqual([]);
      }
    }
  });

  test('someone from another workspace gets a name, and someone Slack hides keeps the id', async () => {
    const fake = workspace({ elsewhere: { UGUEST0001: { name: 'Gina Example' } } });
    fake.channels[3]!.messages.push(say(at(1, 9), 'Hi from outside.', { user: 'UGUEST0001' }), say(at(1, 10), 'And me.', { user: 'UHIDDEN001' }));
    const s = shelf();
    await run(fake, s);
    expect(s.pages.get(page('CGENERAL01', 1))).toContain('**Gina Example**');
    expect(s.pages.get(page('CGENERAL01', 1))).toContain('**UHIDDEN001**');
  });

  test('in a workspace of five thousand, short runs get names and pages, and a new name arrives within a week', async () => {
    const fake = workspace();
    fake.users = { ...Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`UOTHER${i}`, { name: `Other ${i}` }])), ...fake.users };
    fake.channels.push({ id: 'CBUSY00001', name: 'busy', messages: Array.from({ length: 30 }, (_, i) => say(at(1, 9, i), `Hello ${i}.`, { user: `UOTHER${i}` })) });
    const s = shelf();
    for (let i = 0; i < 10; i++) await run(fake, s, { now: NOW + i * 4 * HOUR, client: { maxRequests: 10 } });
    expect(s.pages.size).toBe(5);
    expect(s.pages.get(page('CBUSY00001', 1))).toContain('**Other 29**');
    expect(asked(fake, 'users.list')).toEqual([]);
    fake.users.UALICE0001 = { name: 'Alice Renamed' };
    fake.channels[0]!.messages.push(say(NOW + 7 * DAY, 'New name.'));
    await run(fake, s, { now: NOW + 8 * DAY });
    expect(s.pages.get(page('DALICE0001', -7))).toContain('**Alice Renamed**');
  });

  test('a listing and a history over several pages are read to the end', async () => {
    const fake = workspace({ pageSize: 1 });
    const s = shelf();
    await run(fake, s);
    expect(s.pages.size).toBe(4);
    expect(s.pages.get(page('DALICE0001', 1))).toContain('messages: 2\n');
  });

  test('a conversation or a kind the owner leaves out is never asked about, its older history included', async () => {
    const fake = workspace({ pageSize: 1 });
    for (const c of fake.channels) c.messages.push(say(at(40, 9), 'Old.'), say(at(41, 9), 'Older.'));
    const s = shelf();
    await run(fake, s, { client: { maxRequests: 12 } });
    const before = new Map(s.pages);
    fake.calls.length = 0;
    await run(fake, s, { now: NOW + HOUR, settings: { leaveOut: ['DALICE0001'], kinds: ['dm', 'group_dm', 'channel'] } });
    expect(fake.calls.filter(c => c.includes('DALICE0001') || c.includes('CPRIVATE01'))).toEqual([]);
    for (const [path, text] of before) expect(s.pages.get(path)).toBe(text);
  });

  test('a quiet conversation is looked at every three hours, an active one every run', async () => {
    const fake = workspace();
    fake.channels[2]!.messages = [say(at(40, 9), 'Long ago.')];
    const s = shelf();
    await run(fake, s);
    fake.calls.length = 0;
    await run(fake, s, { now: NOW + HOUR });
    expect(asked(fake, 'conversations.history:CPRIVATE01')).toEqual([]);
    expect(asked(fake, 'conversations.history:DALICE0001')).toHaveLength(1);
    fake.channels[2]!.messages.push(say(NOW + 2 * HOUR, 'Awake again.'));
    await run(fake, s, { now: NOW + 3 * HOUR });
    expect(s.pages.get(page('CPRIVATE01', 0))).toContain('Awake again.');
  });
});

describe('edits, deletions and late replies', () => {
  test('an edit changes its day, a deleted message leaves it, and an emptied day goes', async () => {
    const fake = workspace();
    for (const c of fake.channels) c.messages.unshift(say(at(20, 9), 'Before.'));
    const s = shelf();
    await run(fake, s);
    const dm = fake.channels[0]!.messages;
    dm[2] = { ...dm[2]!, text: 'Yes, at one.', edited: { ts: slackTs(NOW) } };
    dm.splice(1, 1);
    fake.channels[2]!.messages.pop();
    expect(await run(fake, s, { now: NOW + HOUR })).toMatchObject({ saved: 1, removed: 1 });
    expect(s.pages.get(page('DALICE0001', 1))).toContain('Yes, at one. _(edited)_');
    expect(s.pages.get(page('DALICE0001', 1))).not.toContain('Lunch');
    expect(s.pages.has(page('CPRIVATE01', 1))).toBe(false);
  });

  test('a day that a free workspace hides stays', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    fake.hiddenBefore = NOW / 1000;
    expect(await run(fake, s, { now: NOW + HOUR })).toMatchObject({ removed: 0 });
    expect(s.pages.size).toBe(4);
  });

  test('messages a workspace deletes by age stay, and a message deleted from between older ones goes', async () => {
    const fake = workspace();
    const general = fake.channels[3]!;
    general.messages = [say(at(31, 9), 'First.'), say(at(30, 9), 'Early on the edge.'), say(at(30, 15), 'Late on the edge.'), say(at(20, 9), 'Taken back.'), say(at(20, 10), 'Kept.'), say(at(19, 9), 'Alone and taken back.'), say(at(2, 9), 'Lately.')];
    fake.channels[2]!.messages = [say(at(29, 9), 'The only one.')];
    const s = shelf();
    await run(fake, s);
    const before = new Map(s.pages);
    const gone = (...texts: string[]) => { for (const c of fake.channels) c.messages = c.messages.filter(m => !texts.includes(m.text)); };
    gone('First.', 'Early on the edge.', 'The only one.', 'Taken back.', 'Alone and taken back.');
    expect(await run(fake, s, { now: NOW + DAY })).toMatchObject({ saved: 1, removed: 1 });
    for (const path of [page('CGENERAL01', 31), page('CGENERAL01', 30), page('CPRIVATE01', 29)]) expect(s.pages.get(path)).toBe(before.get(path)!);
    expect(s.pages.get(page('CGENERAL01', 20))).not.toContain('Taken back.');
    expect(s.pages.has(page('CGENERAL01', 19))).toBe(false);
    general.messages[0]!.replies = [say(NOW + DAY + HOUR, 'A late reply.')];
    general.messages.unshift(say(at(30, 9), 'Early on the edge.'));
    await run(fake, s, { now: NOW + 2 * DAY + HOUR });
    expect(s.pages.get(page('CGENERAL01', 30))).toContain('A late reply.');
  });

  test('once a day a reply to a thread of weeks ago and an edited reply arrive', async () => {
    const fake = workspace();
    const old = say(at(30, 9), 'Shall we renew?');
    fake.channels[3]!.messages.push(old);
    const s = shelf();
    await run(fake, s);
    old.replies = [say(NOW + HOUR, 'Yes, renewed today.', { user: 'UBOB000001' })];
    await run(fake, s, { now: NOW + 2 * HOUR });
    expect(s.pages.get(page('CGENERAL01', 30))).not.toContain('renewed');
    await run(fake, s, { now: NOW + 25 * HOUR });
    expect(s.pages.get(page('CGENERAL01', 30))).toContain('↳ Yes, renewed today.');
    old.replies[0]!.text = 'Yes, renewed for two years.';
    await run(fake, s, { now: NOW + 50 * HOUR });
    expect(s.pages.get(page('CGENERAL01', 30))).toContain('renewed for two years');
  });

  test('a reply written while the computer was off arrives, however old its thread has become meanwhile', async () => {
    for (const [age, off] of [[2, 50], [2, 90], [45, 21], [59, 5], [59, 400]] as const) {
      const fake = workspace();
      const question = say(at(age, 9), 'Which supplier do we take?');
      fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [say(at(70, 9), 'Before.'), question, say(at(1, 9), 'Lately.')] }];
      const s = shelf();
      await run(fake, s);
      question.replies = [say(NOW + HOUR, 'The first one.', { user: 'UBOB000001' })];
      for (const days of [off, off + 1]) await run(fake, s, { now: NOW + days * DAY });
      expect([age, off, s.pages.get(page('CGENERAL01', age))?.includes('The first one.')]).toEqual([age, off, true]);
    }
  });

  test('a reply edited while the computer was off arrives, in an old thread as well', async () => {
    for (const [age, off] of [[2, 1], [2, 7], [2, 30], [2, 90], [58, 5], [58, 30]] as const) {
      const fake = workspace();
      const reply = say(NOW - HOUR, 'Supplier A.', { user: 'UBOB000001' });
      fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [say(at(age, 9), 'Which supplier?', { replies: [reply] })] }];
      const s = shelf();
      await run(fake, s);
      reply.text = 'Supplier B.';
      await run(fake, s, { now: NOW + off * DAY });
      expect([age, off, s.pages.get(page('CGENERAL01', age))!.includes('Supplier B.')]).toEqual([age, off, true]);
    }
  });

  test('on a free workspace too, a day whose only message was deleted goes while Slack still shows an older one', async () => {
    const fake = workspace({ hiddenBefore: at(90, 12) / 1000 });
    const dm = fake.channels[0]!;
    dm.messages = [say(at(3, 9), 'Hello.'), say(at(1, 9), 'Taken back.')];
    const s = shelf();
    await run(fake, s);
    expect(s.pages.has(page('DALICE0001', 1))).toBe(true);
    dm.messages.pop();
    await run(fake, s, { now: NOW + HOUR });
    expect(s.pages.has(page('DALICE0001', 1))).toBe(false);
    expect(s.pages.has(page('DALICE0001', 3))).toBe(true);
  });

  test('after weeks without a run nothing in between is missing', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    fake.channels[0]!.messages.push(say(NOW + 2 * DAY, 'While the computer was off.'));
    await run(fake, s, { now: NOW + 90 * DAY });
    expect(s.pages.get(page('DALICE0001', -2))).toContain('While the computer was off.');
  });
});

describe('where it starts and where it goes on', () => {
  const long = (days: number, perDay = 3) => {
    const fake = workspace({ pageSize: 4 });
    fake.channels = [fake.channels[0]!, fake.channels[3]!];
    for (const c of fake.channels) {
      c.messages = [];
      for (let d = days; d >= 1; d--) for (let i = 0; i < perDay; i++) c.messages.push(say(at(d, 9, i), `${c.id} ${d}.${i}`));
    }
    return fake;
  };

  test('everything Slack still has is read in every timezone', async () => {
    for (const timezone of ['America/Los_Angeles', 'Europe/London', 'Asia/Tokyo']) {
      const fake = long(30, 1);
      const s = shelf();
      const result = await run(fake, s, { settings: { timezone } });
      expect(result).toMatchObject({ saved: 60, problems: [], moreHistory: false });
    }
  });

  test('a long history goes on where each run stopped, in whole days, until all of it is there', async () => {
    const fake = long(100);
    const s = shelf();
    let runs = 0;
    for (let more = true; more; runs++) {
      const result = await run(fake, s, { now: NOW + runs * 60_000, client: { maxRequests: 20 } });
      expect(result.stopped?.reason ?? 'run_limit').toBe('run_limit');
      more = result.moreHistory;
      for (const text of s.pages.values()) expect(text).toContain('messages: 3\n');
      expect(runs).toBeLessThan(60);
    }
    expect(runs).toBeGreaterThan(5);
    expect(s.pages.size).toBe(200);
    const saves = s.log.filter(l => l !== 'position');
    expect(new Set(saves).size).toBe(saves.length);
    expect(s.pages.get(page('DALICE0001', 100))).toContain('DALICE0001 100.0');
  });

  test('the first load asks Slack at half the pace, and new messages at the full one', async () => {
    const fake = long(40);
    fake.channels.push({ id: 'DSILENT001', name: '', with: 'UBOB000001', messages: [] });
    const s = shelf();
    let clock = NOW;
    const sync = async () => {
      const from = clock, before = fake.calls.length, gaps: number[] = [];
      const api = client(fake, NOW, { minDelayMs: undefined, now: () => clock, sleep: async ms => { gaps.push(ms); clock += ms; } });
      const result = await readSlackAsPerson(api, s, SETTINGS, { now: () => clock });
      return { result, gaps, calls: fake.calls.length - before, took: clock - from };
    };
    const first = await sync();
    expect(first.result).toMatchObject({ moreHistory: false, stopped: null });
    expect(first.calls).toBeGreaterThan(20);
    // Signing in and listing the conversations come before the load.
    expect(first.gaps.filter(ms => ms !== 2400).length).toBeLessThanOrEqual(2);
    clock += 4 * HOUR;
    for (const chat of fake.channels.slice(0, 2)) chat.messages.push(say(clock - 60_000, 'Something new.'));
    const second = await sync();
    expect(second.result).toMatchObject({ read: 3, saved: 2 });
    expect([...new Set(second.gaps)]).toEqual([1200]);
  });

  test('a day whose threads do not fit into a run at half the pace is read at the full one', async () => {
    for (const isLoaded of [false, true]) {
      const fake = long(isLoaded ? 2 : 20, 1);
      const s = shelf();
      let clock = NOW;
      const sync = () => readSlackAsPerson(client(fake, NOW, { minDelayMs: undefined, now: () => clock, sleep: async ms => { clock += ms; }, deadlineAt: clock + 600_000 }),
        s, SETTINGS, { now: () => clock });
      if (isLoaded) { await sync(); clock = at(-1, 12); }
      const busy = isLoaded ? 0 : 1;
      for (const chat of fake.channels) {
        for (let i = 0; i < 300; i++) {
          const when = at(busy, 8) + i * 10_000;
          chat.messages.push(say(when, `Question ${i}`, { replies: [say(when + 5000, `Answer ${i}`)] }));
        }
      }
      let runs = 0;
      for (let more = true; more; clock += 900_000) { more = (await sync()).moreHistory; expect(++runs).toBeLessThan(20); }
      for (const chat of fake.channels) expect(s.pages.get(page(chat.id, busy))).toContain('Answer 299');
    }
  });

  test('a run that ends within a step of older history has come day by day', async () => {
    const fake = long(30, 1);
    fake.pageSize = 999;
    for (const c of fake.channels) for (const m of c.messages) m.replies = [say(Number(m.ts) * 1000 + 60_000, 'Reply.')];
    const s = shelf();
    const seen: number[] = [];
    for (let more = true; more && seen.length < 20;) {
      more = (await run(fake, s, { now: NOW + seen.length * HOUR, client: { maxRequests: 12 } })).moreHistory;
      seen.push(s.pages.size);
    }
    expect(s.pages.size).toBe(60);
    expect(seen[1]).toBeGreaterThan(seen[0]!);
  });

  const threads = (chat: string, daysAgo: number, count: number) => Array.from({ length: count }, (_, i) =>
    say(at(daysAgo, 9, i), `${chat} ${daysAgo}.${i}`, { replies: [say(at(1, 10, i), 'Reply.')] }));

  test('a conversation with more active threads than one run can read holds no other up, and gets through over several', async () => {
    const fake = workspace();
    fake.channels = [fake.channels[0]!, fake.channels[3]!];
    fake.channels[1]!.messages = [30, 29, 28, 27, 26, 25].flatMap(d => threads('busy', d, 3));
    const s = shelf();
    for (let i = 0; i < 6; i++) await run(fake, s, { now: NOW + i * 60_000 });
    for (const m of fake.channels[1]!.messages) m.replies![0]!.text = 'Edited reply.';
    fake.channels[0]!.messages.push(say(NOW + DAY, 'New in the DM.'));
    for (let i = 1; i < 8; i++) await run(fake, s, { now: NOW + DAY + i * HOUR, client: { maxRequests: 12 } });
    expect(s.pages.get(page('DALICE0001', -1))).toContain('New in the DM.');
    for (const d of [30, 29, 28, 27, 26, 25]) expect(s.pages.get(page('CGENERAL01', d))).toContain('Edited reply.');
  });

  for (const daysAgo of [40, 3]) test(`a day too large for a run (${daysAgo} days ago) keeps neither older days nor other conversations waiting, and comes when a run is long enough`, async () => {
    const fake = long(50, 1);
    fake.pageSize = 999;
    const general = fake.channels[1]!;
    general.messages = [...general.messages.filter(m => !m.text.includes(` ${daysAgo}.`)), ...threads('huge', daysAgo, 30)];
    const s = shelf();
    for (let i = 0; i < 12; i++) expect(await run(fake, s, { now: NOW + i * 60_000, client: { maxRequests: 20 } })).toMatchObject({ moreHistory: true });
    expect(s.pages.size).toBe(99);
    expect(s.pages.has(page('CGENERAL01', daysAgo))).toBe(false);
    expect(await run(fake, s, { now: NOW + 4 * HOUR })).toMatchObject({ moreHistory: false, stopped: null });
    expect(s.pages.get(page('CGENERAL01', daysAgo))).toContain('messages: 60\n');
    expect(s.pages.size).toBe(100);
  });

  test('when two conversations need more than one run, each gets its turn, and so does the older history', async () => {
    const fake = long(30, 1);
    fake.pageSize = 2;
    const s = shelf();
    for (let i = 0; i < 60; i++) {
      const day = at(0, 12) + i * 10 * 60_000;
      await run(fake, s, { now: day, client: { maxRequests: 9 } });
    }
    for (const chat of ['DALICE0001', 'CGENERAL01']) for (let d = 30; d >= 1; d--) expect(s.pages.has(page(chat, d))).toBe(true);
  });

  test('a conversation whose last sixty days are more than one run can list still gets its new messages, and the others get theirs', async () => {
    const fake = long(59, 1);
    fake.pageSize = 1;
    const s = shelf();
    await run(fake, s);
    for (const c of fake.channels) c.messages.push(say(NOW + DAY, `New in ${c.id}.`));
    for (let i = 1; i <= 8; i++) await run(fake, s, { now: NOW + DAY + i * HOUR, client: { maxRequests: 40 } });
    for (const chat of ['DALICE0001', 'CGENERAL01']) expect(s.pages.get(page(chat, -1))).toContain(`New in ${chat}.`);
  });

  test('large conversations side by side with busy ones all get their new messages, run after run', async () => {
    const fake = long(30, 1);
    fake.pageSize = 1;
    const [dm, general] = fake.channels as [FakeSlack['channels'][number], FakeSlack['channels'][number]];
    const quick = Array.from({ length: 6 }, (_, i) => ({ id: `CQUICK000${i}`, name: `quick-${i}`, messages: [say(at(1, 9), 'x')] }));
    for (const channels of [[dm, general], [dm, general, ...quick]]) {
      fake.channels = channels;
      const s = shelf();
      await run(fake, s);
      for (let i = 0; i < 160; i++) {
        const now = NOW + DAY + i * HOUR / 2;
        if (i % 80 === 0) for (const c of channels) c.messages.push(say(now, `${c.id} at ${i}.`));
        await run(fake, s, { now: now + 60_000, client: { maxRequests: 15 } });
        if (i % 80 === 79) expect(channels.filter(c => ![...s.pages].some(([path, text]) => path.includes(c.id) && text.includes(`${c.id} at ${i - 79}.`))).map(c => c.id)).toEqual([]);
      }
      for (const c of channels) c.messages = c.messages.filter(m => Number(m.ts) * 1000 < NOW);
    }
  });

  test('when one round through today is more than a run can read, the days before it still come', async () => {
    const fake = workspace({ pageSize: 20 });
    fake.channels = Array.from({ length: 10 }, (_, i) => ({ id: `CBUSY0000${i}`, name: `busy-${i}`, messages: [
      ...Array.from({ length: 11 }, (_, k) => say(at(3, 9, k), `Before ${k}`)),
      ...Array.from({ length: 11 }, (_, k) => say(at(0, 9, k), `Today ${k}`, k < 4 ? { replies: [say(at(0, 10, k), 'Reply.')] } : {})),
    ] }));
    const s = shelf();
    for (let i = 0; i < 22; i++) {
      const now = NOW + i * HOUR / 2;
      for (const c of fake.channels) c.messages.push(say(now - 60_000, `New ${i}`));
      await run(fake, s, { now, client: { maxRequests: 30 } });
    }
    for (const c of fake.channels) {
      expect(s.pages.get(page(c.id, 3))).toContain('Before 10');
      expect(s.pages.get(page(c.id, 0))).toContain('New 10');
    }
  });

  test('an old day whose messages alone are more than one run can list is set aside as well', async () => {
    const fake = long(50, 1);
    fake.pageSize = 2;
    const general = fake.channels[1]!;
    for (let i = 0; i < 60; i++) general.messages.push(say(at(40, 11, i), `Much ${i}`));
    const s = shelf();
    for (let i = 0; i < 20; i++) await run(fake, s, { now: NOW + i * 60_000, client: { maxRequests: 25 } });
    expect(s.pages.size).toBe(99);
    await run(fake, s, { now: NOW + 4 * HOUR });
    expect(s.pages.get(page('CGENERAL01', 40))).toContain('messages: 61\n');
  });

  test('half a year without a run is caught up like older history', async () => {
    const fake = long(20, 1);
    const s = shelf();
    await run(fake, s);
    const later = NOW + 180 * DAY;
    for (const c of fake.channels) for (let d = -1; d >= -179; d--) c.messages.push(say(at(d, 9), `${c.id} ${d}`));
    let runs = 0;
    for (let more = true; more && runs < 60; runs++) more = (await run(fake, s, { now: later + runs * HOUR, client: { maxRequests: 30 } })).moreHistory;
    expect(runs).toBeGreaterThan(2);
    expect(s.pages.size).toBe(2 * 199);
  });

  test('a start without history loads nothing older, and a late reply brings the first message of its thread along', async () => {
    const fake = workspace();
    const start = at(1, 9, 3);
    const s = shelf();
    fake.channels[3]!.messages[0]!.replies!.push(say(at(0, 8), 'One more thing.', { user: 'UBOB000001' }));
    expect(await run(fake, s, { settings: { start } })).toMatchObject({ moreHistory: false });
    const dm = s.pages.get(page('DALICE0001', 1))!;
    expect(dm).toContain('Yes, at noon.');
    expect(dm).not.toContain('Lunch');
    const thread = s.pages.get(page('CGENERAL01', 2))!;
    expect(thread).toContain('Morning, @Bob Example.');
    expect(thread).toContain('One more thing.');
    expect(thread).not.toContain('Hello.');
  });

  test('a start in the past loads down to it', async () => {
    const fake = long(40);
    const s = shelf();
    await run(fake, s, { settings: { start: at(20, 0) } });
    expect(s.pages.size).toBe(40);
    expect(s.pages.has(page('DALICE0001', 20))).toBe(true);
    expect(s.pages.has(page('DALICE0001', 21))).toBe(false);
  });

  test('the day is the one of the chosen time zone', async () => {
    const fake = workspace();
    fake.channels = [{ id: 'DALICE0001', name: '', with: 'UALICE0001', messages: [say(at(1, 3), 'Late evening in California.')] }];
    const s = shelf();
    await run(fake, s, { settings: { timezone: 'America/Los_Angeles' } });
    expect([...s.pages.keys()]).toEqual([page('DALICE0001', 2)]);
    expect(s.pages.get(page('DALICE0001', 2))).toContain('(America/Los_Angeles, message times in UTC)');
    const utc = shelf();
    await run(workspace(), utc, {});
    expect([...utc.pages.values()].join('\n')).not.toContain('message times');
  });
});

describe('when Slack says no', () => {
  test('a limit in the middle is waited out, and a long one ends the run with its time; the next run finishes', async () => {
    const waits: number[] = [];
    const short = shelf();
    expect(await run(workspace({ limitAfter: { calls: 5, retryAfter: 30 } }), short, { client: { sleep: async wait => { waits.push(wait); } } })).toMatchObject({ saved: 4, stopped: null });
    expect(waits).toContain(30_000);

    const fake = workspace({ limitAfter: { calls: 6, retryAfter: 600 } });
    const s = shelf();
    const first = await run(fake, s);
    expect(first.stopped).toMatchObject({ reason: 'rate_limited', retryAt: NOW + 600_000 });
    expect(s.pages.size).toBeGreaterThan(0);
    expect(s.pages.size).toBeLessThan(4);
    expect(s.log.at(-1)).toBe('position');
    expect(await run(fake, s, { now: NOW + 600_000 })).toMatchObject({ stopped: null, moreHistory: false });
    expect(s.pages.size).toBe(4);
  });

  test('a token revoked in the middle, and a workspace he left, stop the reading and take nothing away', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    const before = new Map(s.pages);
    for (const c of fake.channels) c.messages = [];
    fake.refuse = (_method, channel) => channel ? 'token_revoked' : undefined;
    const revoked = await run(fake, s, { now: NOW + HOUR });
    expect(revoked).toMatchObject({ removed: 0, stopped: { reason: 'signed_out' } });
    expect(JSON.stringify(revoked)).not.toContain('xox');
    fake.refuse = () => 'account_inactive';
    expect(await run(fake, s, { now: NOW + 2 * HOUR })).toMatchObject({ read: 0, removed: 0, stopped: { reason: 'signed_out' } });
    expect(s.pages).toEqual(before);
  });

  test('a conversation he left is not read again, and its pages stay', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    fake.channels[2]!.member = false;
    fake.channels[2]!.messages = [];
    fake.calls.length = 0;
    expect(await run(fake, s, { now: NOW + 30 * HOUR })).toMatchObject({ removed: 0, problems: [], stopped: null });
    expect(fake.calls.filter(c => c.includes('CPRIVATE01'))).toEqual([]);
    expect(s.pages.has(page('CPRIVATE01', 1))).toBe(true);
  });

  test('one conversation Slack refuses does not hold up the others; a missing permission is named', async () => {
    const fake = workspace({ refuse: (_method, channel) => channel === 'DALICE0001' ? 'access_denied' : undefined });
    const s = shelf();
    expect(await run(fake, s)).toMatchObject({ saved: 3, stopped: null, problems: [{ chat: 'DALICE0001' }] });
    fake.refuse = undefined;
    await run(fake, s, { now: NOW + 3 * HOUR });
    expect(s.pages.has(page('DALICE0001', 1))).toBe(true);
    const missing = await run(workspace({ missingScope: ['users.conversations'] }), shelf());
    expect(missing.stopped).toMatchObject({ reason: 'permission_missing' });
    expect(missing.stopped!.message).toContain('users:read');
  });

  test('a cancelled run keeps its position', async () => {
    const stop = new AbortController();
    const s = shelf();
    const savePage = s.savePage;
    s.savePage = async p => { stop.abort(); return savePage(p); };
    expect((await run(workspace(), s, { signal: stop.signal })).stopped).toMatchObject({ reason: 'cancelled' });
    expect(await s.position()).not.toBeNull();
  });
});

describe('only the owner, only his own', () => {
  test('nothing is asked of Slack when others could read the pages', async () => {
    const fake = workspace();
    const s = shelf({ assertOwnerOnly: async () => { throw new Error('others can read this source'); } });
    await expect(run(fake, s)).rejects.toThrow('others can read');
    expect(fake.calls).toEqual([]);
  });

  test('another person, another workspace and a bot are refused before anything is read', async () => {
    const s = shelf();
    await run(workspace(), s, { client: { maxRequests: 1 } });
    for (const [other, code] of [[workspace({ person: 'UOTHER0001' }), 'connector_account_changed'], [workspace({ teamId: 'TOTHER0001' }), 'connector_account_changed'], [workspace({ person: undefined }), 'connector_bot_token']] as const) {
      await expect(run(other, s)).rejects.toMatchObject({ code });
      expect(other.calls).toEqual(['auth.test']);
    }
    expect(s.pages.size).toBe(0);
  });
});

describe('when a page cannot be saved', () => {
  test('that day is tried again and the rest goes on, also for a day in the older history', async () => {
    const fake = workspace();
    fake.channels[0]!.messages.push(say(at(80, 9), 'Ages ago.'));
    const s = shelf();
    const savePage = s.savePage;
    let isBroken = true;
    s.savePage = async p => {
      if (isBroken && p.path.includes('DALICE')) throw new OperationError('request_too_large', 'too large');
      return savePage(p);
    };
    const first = await run(fake, s);
    expect(first.stopped).toBeNull();
    expect(first.problems.map(p => p.day).sort()).toEqual([dayOf(80), dayOf(1)].sort());
    expect(s.pages.size).toBe(3);
    isBroken = false;
    await run(fake, s, { now: NOW + 25 * HOUR });
    expect(s.pages.get(page('DALICE0001', 1))).toContain('Lunch');
    expect(s.pages.get(page('DALICE0001', 80))).toContain('Ages ago.');
  });

  test('after months without a run, the last day read keeps what Slack no longer shows and gets what is new', async () => {
    const fake = workspace();
    fake.channels[0]!.messages = [say(at(0, 9), 'Morning.'), say(at(0, 11), 'Before noon.')];
    const s = shelf();
    await run(fake, s);
    fake.channels[0]!.messages.push(say(at(0, 15), 'Afternoon.'), say(at(0, 16), 'Later.'), say(at(-1, 9), 'The day after.'));
    fake.hiddenBefore = at(0, 10) / 1000;
    await run(fake, s, { now: NOW + 90 * DAY });
    await run(fake, s, { now: NOW + 92 * DAY });
    const text = s.pages.get(page('DALICE0001', 0))!;
    expect(['Morning.', 'Before noon.', 'Afternoon.', 'Later.'].map(t => text.split(t).length - 1)).toEqual([1, 1, 1, 1]);
    expect(s.pages.get(page('DALICE0001', -1))).toContain('The day after.');
  });

  test('a workspace that deletes messages by age never shortens a saved page, whatever the age and the hour', async () => {
    for (const age of [30, 60, 61, 62, 90]) {
      const fake = workspace();
      const dm = fake.channels[0]!;
      fake.channels = [dm];
      dm.messages = [4, 3, 2, 1].flatMap(d => [0, 5, 9, 14, 20, 23].map(hour => say(at(d, hour), `At ${hour}.`)));
      for (let d = 0; d < 100; d += 3) dm.messages.push(say(NOW + d * DAY - HOUR, `Day ${d}.`));
      const all = dm.messages;
      const s = shelf();
      for (let now = NOW; now < NOW + (age + 3) * DAY; now += 11 * HOUR) {
        dm.messages = all.filter(m => Number(m.ts) * 1000 < now && Number(m.ts) * 1000 >= now - age * DAY);
        await run(fake, s, { now });
      }
      expect([age, ...[4, 3, 2, 1].map(d => parseMarkdown(s.pages.get(page('DALICE0001', d))!).frontmatter.messages)]).toEqual([age, 6, 6, 6, 6]);
    }
  });

  test('an old day whose first message was deleted still takes late replies when the next older message is far back', async () => {
    const fake = workspace();
    const second = say(at(30, 10), 'Second.');
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [say(at(200, 9), 'Long ago.'), say(at(30, 9), 'First.'), second] }];
    const s = shelf();
    await run(fake, s);
    fake.channels[0]!.messages.splice(1, 1);
    second.replies = [say(NOW + DAY, 'A late answer.', { user: 'UBOB000001' })];
    await run(fake, s, { now: NOW + 35 * DAY });
    expect(s.pages.get(page('CGENERAL01', 30))).toContain('A late answer.');
    expect(s.pages.get(page('CGENERAL01', 30))).not.toContain('First.');
  });

  test('a thread whose first message was deleted before the first run still takes its late replies', async () => {
    const fake = workspace();
    const gone = say(at(20, 9), 'This message was deleted.', { subtype: 'tombstone', replies: [say(at(20, 10), 'One.')] });
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [gone] }];
    const s = shelf();
    await run(fake, s);
    gone.replies!.push(say(NOW + HOUR, 'Two.'));
    await run(fake, s, { now: NOW + 2 * DAY });
    expect(s.pages.get(page('CGENERAL01', 20))).toContain('Two.');
  });

  test('a thread whose first message aged out and left only its place keeps the page, and so does the day after it', async () => {
    const fake = workspace();
    const replies = [say(at(2, 9), 'Still talking.')];
    const messages = [say(at(31, 9), 'The question.', { replies }), say(at(30, 9), 'Next morning.'), say(at(30, 15), 'Next afternoon.')];
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages }];
    const s = shelf();
    await run(fake, s);
    const before = new Map(s.pages);
    fake.channels[0]!.messages = [{ ...messages[0]!, subtype: 'tombstone', text: 'This message was deleted.' }, messages[2]!];
    for (const days of [1, 2]) await run(fake, s, { now: NOW + days * DAY });
    for (const day of [31, 30]) expect(s.pages.get(page('CGENERAL01', day))).toBe(before.get(page('CGENERAL01', day))!);
  });

  test('replies to a deleted first message stay when it and then the next message age out', async () => {
    const gone = say(at(5, 9), 'This message was deleted.', { subtype: 'tombstone', replies: [say(at(5, 10), 'Notes.')] });
    const next = say(at(5, 14), 'Next.', { replies: [say(at(5, 15), 'More.')] });
    for (const [first, then] of [[[gone], []], [[gone, next], [next]], [[gone, next], [{ ...next, subtype: 'tombstone' }]], [[gone, next], []]]) {
      const fake = workspace();
      fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: first! }];
      const s = shelf();
      await run(fake, s);
      const before = s.pages.get(page('CGENERAL01', 5))!;
      expect(before).toContain('Notes.');
      fake.channels[0]!.messages = then!;
      for (const days of [1, 2]) await run(fake, s, { now: NOW + days * DAY });
      expect(s.pages.get(page('CGENERAL01', 5))).toBe(before);
    }
  });

  test('a page keeps the replies that age out of a thread whose first message was deleted', async () => {
    const thread = (hour: number, ...replies: FakeSlackMessage[]) => say(at(6, hour), 'This message was deleted.', { subtype: 'tombstone', replies });
    const late = say(at(2, 10), 'Later.');
    const afternoon = say(at(6, 14), 'Afternoon.');
    for (const [first, then] of [
      [[thread(9, say(at(6, 10), 'Early.'), late)], [thread(9, late)]],
      [[thread(9, say(at(6, 10), 'Early.'), late), afternoon], [thread(9, late), afternoon]],
      [[thread(9, late), thread(11, say(at(6, 12), 'Early.'))], [thread(9, late)]],
    ]) {
      const fake = workspace();
      fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: first! }];
      const s = shelf();
      await run(fake, s);
      const before = s.pages.get(page('CGENERAL01', 6))!;
      expect(before).toContain('Early.');
      fake.channels[0]!.messages = then!;
      for (const days of [1, 2]) await run(fake, s, { now: NOW + days * DAY });
      expect(s.pages.get(page('CGENERAL01', 6))).toBe(before);
    }
  });

  test('a page stays whole when Slack counts the age of a thread from its deleted first message', async () => {
    const thread = (...replies: FakeSlackMessage[]) => say(at(9, 9), 'This message was deleted.', { subtype: 'tombstone', replies });
    for (const [first, then] of [
      [[thread(say(at(9, 15), 'Decided.')), say(at(9, 11), 'Lunch?')], [say(at(9, 11), 'Lunch?')]],
      [[thread(say(at(7, 10), 'Decided.')), say(at(8, 9), 'Next day.')], [say(at(8, 9), 'Next day.')]],
      [[thread(say(NOW - HOUR, 'Decided.'))], []],
    ]) {
      const fake = workspace();
      fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: first! }];
      const s = shelf();
      await run(fake, s);
      const before = s.pages.get(page('CGENERAL01', 9))!;
      expect(before).toContain('Decided.');
      fake.channels[0]!.messages = then!;
      for (const hours of [1, 26, 52]) await run(fake, s, { now: NOW + hours * HOUR });
      expect(s.pages.get(page('CGENERAL01', 9))).toBe(before);
    }
  });

  test('a reply also sent to the channel, or one left out, doesn\'t hold up its thread\'s page when it goes', async () => {
    for (const subtype of ['thread_broadcast', 'bot_message']) {
      const fake = workspace();
      const extra = say(at(5, 10), 'Extra.', { subtype });
      const gone = say(at(6, 9), 'This message was deleted.', { subtype: 'tombstone', replies: [extra, say(at(4, 10), 'Normal.')] });
      fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [gone] }];
      const s = shelf();
      await run(fake, s, { settings: { skip: ['bot_message'] } });
      gone.replies = [gone.replies![1]!, say(NOW + HOUR, 'Newer.')];
      await run(fake, s, { now: NOW + 2 * HOUR, settings: { skip: ['bot_message'] } });
      expect(s.pages.get(page('CGENERAL01', 6))).toContain('Newer.');
    }
  });

  test('a run that ends at the question whether a message aged out doesn\'t hold up what comes after', async () => {
    const fake = workspace();
    const dm = fake.channels[0]!;
    fake.channels = [dm];
    dm.messages = [say(at(3, 9), 'First.'), say(at(2, 9), 'Oops.'), say(at(2, 10), 'Second.')];
    const s = shelf();
    await run(fake, s);
    dm.messages.splice(1, 1);
    for (let i = 1; i <= 4; i++) await run(fake, s, { now: NOW + i * HOUR, client: { maxRequests: 3 } });
    dm.messages.push(say(NOW + 5 * HOUR, 'What is new.'));
    for (let i = 6; i <= 8; i++) await run(fake, s, { now: NOW + i * HOUR, client: { maxRequests: 3 } });
    expect([...s.pages.values()].join()).toContain('What is new.');
  });

  test('a run that ends at the name of a conversation doesn\'t hold up the others', async () => {
    const fake = workspace({ pageSize: 1 });
    const [dm, , , general] = fake.channels;
    fake.channels = [dm!, general!];
    dm!.messages = [say(at(1, 9), 'Before.'), ...Array.from({ length: 4 }, (_, i) => say(at(0, 9, i), `Message ${i}.`))];
    general!.messages = [say(at(0, 10), 'In the channel.')];
    const s = shelf();
    for (let i = 0; i < 4; i++) await run(fake, s, { now: NOW + i * HOUR, client: { maxRequests: 8 }, settings: { start: at(5, 0) } });
    expect([...s.pages.keys()].some(path => path.includes('CGENERAL01'))).toBe(true);
  });

  test('one large day doesn\'t hold up the other conversations when every run is cancelled', async () => {
    const fake = workspace();
    const [dm, , , general] = fake.channels;
    fake.channels = [dm!, general!];
    dm!.messages = Array.from({ length: 30 }, (_, i) => say(at(0, 9, i), `Thread ${i}.`, { replies: [say(at(0, 10, i), 'Reply.')] }));
    const s = shelf();
    for (let i = 0; i < 4; i++) {
      const stop = new AbortController();
      const answer = slackFetch(fake);
      let calls = 0;
      const fetchImpl: typeof answer = (url, init) => { if (++calls > 20) stop.abort(); stop.signal.throwIfAborted(); return answer(url, init); };
      const { stopped } = await run(fake, s, { now: NOW + i * HOUR, signal: stop.signal, client: { fetchImpl } });
      if (i === 0) expect(stopped?.reason).toBe('cancelled');
    }
    expect([...s.pages.keys()].some(path => path.includes('CGENERAL01'))).toBe(true);
  });

  test('the first day of a channel goes on after a message below a deleted one was deleted too', async () => {
    const fake = workspace();
    const gone = say(at(0, 1), 'This message was deleted.', { subtype: 'tombstone', replies: [say(at(0, 2), 'Notes.')] });
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [gone, say(at(0, 11), 'Oops.')] }];
    const s = shelf();
    await run(fake, s);
    fake.channels[0]!.messages = [gone, say(at(0, 13), 'What I meant.')];
    await run(fake, s, { now: at(0, 2) + DAY + HOUR });
    expect(s.pages.get(page('CGENERAL01', 0))).toContain('What I meant.');
    expect(s.pages.get(page('CGENERAL01', 0))).not.toContain('Oops.');
  });

  test('the first day of a channel goes on after its first message was deleted, because Slack still shows who joined', async () => {
    const fake = workspace();
    const second = say(at(0, 11), 'Second.');
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [say(at(0, 9), 'joined', { subtype: 'channel_join' }), say(at(0, 10), 'First.'), second] }];
    const s = shelf();
    await run(fake, s);
    fake.channels[0]!.messages.splice(1, 1);
    second.replies = [say(NOW + DAY, 'An answer.')];
    await run(fake, s, { now: NOW + 2 * DAY });
    expect(s.pages.get(page('CGENERAL01', 0))).toContain('An answer.');
    expect(s.pages.get(page('CGENERAL01', 0))).not.toContain('First.');
  });

  test('a workspace that deletes its messages after a few days leaves every page whole', async () => {
    for (const age of [2, 3, 7, 8, 30]) {
      const fake = workspace();
      const dm = fake.channels[0]!;
      fake.channels = [dm];
      const all = Array.from({ length: 40 }, (_, d) => [1, 9, 22].map(hour => say(at(-d, hour), `Day ${d} at ${hour}.`))).flat();
      const s = shelf();
      for (let now = NOW; now < NOW + 41 * DAY; now += 5 * HOUR) {
        dm.messages = all.filter(m => Number(m.ts) * 1000 < now && Number(m.ts) * 1000 >= now - age * DAY);
        await run(fake, s, { now });
      }
      expect([age, s.pages.size, [...s.pages.values()].filter(text => parseMarkdown(text).frontmatter.messages !== 3).length]).toEqual([age, 40, 0]);
    }
  });

  test('however many days aged out, one request settles them', async () => {
    const fake = workspace();
    const dm = fake.channels[0]!;
    fake.channels = [dm];
    dm.messages = Array.from({ length: 40 }, (_, d) => say(at(d, 9), `Day ${d}.`));
    const s = shelf();
    await run(fake, s);
    dm.messages = dm.messages.filter(m => Number(m.ts) * 1000 >= at(5, 0));
    fake.calls.length = 0;
    await run(fake, s, { now: NOW + 2 * DAY });
    expect(asked(fake, 'conversations.history')).toHaveLength(2);
    expect(s.pages.size).toBe(40);
  });

  test('a new conversation goes on after its very first message was taken back', async () => {
    const fake = workspace();
    const dm = fake.channels[0]!;
    fake.channels = [dm];
    dm.messages = [say(at(0, 9), 'Oops.')];
    const s = shelf();
    await run(fake, s);
    dm.messages = [say(at(0, 13), 'What I meant.')];
    await run(fake, s, { now: at(0, 14) });
    expect(s.pages.get(page('DALICE0001', 0))).toContain('What I meant.');
    expect(s.pages.get(page('DALICE0001', 0))).not.toContain('Oops.');
  });

  test('a day finished only months after its first part keeps all of it when Slack soon shows less', async () => {
    const fake = workspace();
    fake.channels = [fake.channels[0]!];
    fake.channels[0]!.messages = [say(at(0, 9), 'Morning.')];
    const s = shelf();
    await run(fake, s, { now: at(0, 10) });
    fake.channels[0]!.messages.push(say(at(0, 11), 'Before noon.', { replies: [say(at(0, 11, 5), 'Yes.')] }));
    expect((await run(fake, s, { client: { maxRequests: 3 } })).stopped?.reason).toBe('run_limit');
    await run(fake, s, { now: NOW + 89 * DAY });
    const whole = s.pages.get(page('DALICE0001', 0))!;
    expect(whole).toContain('Morning.');
    expect(whole).toContain('Before noon.');
    fake.hiddenBefore = at(0, 10) / 1000;
    await run(fake, s, { now: NOW + 90 * DAY });
    await run(fake, s, { now: NOW + 91 * DAY });
    expect(s.pages.get(page('DALICE0001', 0))).toBe(whole);
  });

  test('sixty days after a day of twenty-five hours, its page is still kept when Slack shows only part of it', async () => {
    const fake = workspace();
    const la = { settings: { timezone: 'America/Los_Angeles' } };
    const time = Date.parse;
    fake.channels[0]!.messages = [say(time('2026-11-01T07:15:00Z'), 'Just after midnight.'), say(time('2026-11-01T10:00:00Z'), 'Later.'), say(time('2026-12-30T12:00:00Z'), 'Lately.')];
    const s = shelf();
    const path = 'slack/DALICE0001/2026-11-01.md';
    for (const now of ['2026-11-02T12:00:00Z', '2026-12-31T07:30:00Z', '2027-01-01T07:10:00Z']) await run(fake, s, { now: time(now), ...la });
    const before = s.pages.get(path)!;
    expect(before).toContain('Just after midnight.');
    fake.channels[0]!.messages.shift();
    await run(fake, s, { now: time('2027-01-01T07:40:00Z'), ...la });
    expect(s.pages.get(path)).toBe(before);
  });

  test('an old day that could not be updated keeps what Slack no longer shows and gets its late reply', async () => {
    const fake = workspace();
    const old = [say(at(55, 9), 'Morning of that day.'), say(at(55, 15), 'Afternoon of that day.')];
    fake.channels[0]!.messages.push(...old);
    const s = shelf();
    await run(fake, s);
    const savePage = s.savePage;
    s.savePage = async p => { if (p.path === page('DALICE0001', 55)) throw new OperationError('request_too_large', 'too large'); return savePage(p); };
    old[1]!.replies = [say(NOW + HOUR, 'Late.')];
    expect((await run(fake, s, { now: NOW + 25 * HOUR })).problems).toHaveLength(1);
    s.savePage = savePage;
    fake.hiddenBefore = at(55, 12) / 1000;
    await run(fake, s, { now: NOW + 40 * DAY });
    await run(fake, s, { now: NOW + 42 * DAY });
    const text = s.pages.get(page('DALICE0001', 55))!;
    expect(['Morning of that day.', 'Afternoon of that day.', 'Late.'].map(t => text.split(t).length - 1)).toEqual([1, 1, 1]);
  });

  test('a database that is away ends the run with its error, and five unexplained failures in a row end it too', async () => {
    const away = shelf({ savePage: async () => { throw new OperationError('owner_unavailable', 'the database is away'); } });
    await expect(run(workspace(), away)).rejects.toMatchObject({ code: 'owner_unavailable' });
    const fake = workspace();
    fake.channels = Array.from({ length: 9 }, (_, i) => ({ id: `CMANY0000${i}`, name: `c${i}`, messages: [say(at(1, 9), 'x')] }));
    const broken = await run(fake, shelf({ savePage: async () => { throw new Error('something odd'); } }));
    expect(broken.stopped).toMatchObject({ reason: 'failing' });
    expect(broken.problems).toHaveLength(5);
  });

  test('Slack\'s own trouble ends the run as well and isn\'t put down to one conversation after the other', async () => {
    const fake = workspace();
    fake.channels = Array.from({ length: 9 }, (_, i) => ({ id: `CMANY0000${i}`, name: `c${i}`, messages: [say(at(1, 9), 'x')] }));
    for (const [answer, asked] of [['internal_error', 5], ['channel_not_found', 9]] as const) {
      fake.refuse = method => method === 'conversations.history' ? answer : undefined;
      const broken = await run(fake, shelf());
      expect(broken.problems).toHaveLength(asked);
      expect(broken.stopped?.reason).toBe(asked === 5 ? 'failing' : undefined);
    }
  });

  test('other settings before the first page hold for every conversation, also when the next run is killed after its first page', async () => {
    const fake = workspace(), history = [say(at(40, 9), 'Long ago.'), say(at(1, 9), 'Yesterday.')];
    fake.channels = ['CFIRST0001', 'CSECOND001', 'CTHIRD0001'].map(id => ({ id, name: id.toLowerCase(), messages: [...history] }));
    const parts = new Map<string, string>();
    let isKilled = false;
    const s = shelf({
      position: async () => {
        const rest = parts.get('');
        return rest === undefined ? null : { ...JSON.parse(rest), chats: Object.fromEntries((JSON.parse(rest).chats as string[]).map(id => [id, JSON.parse(parts.get(id)!)])) };
      },
      savePosition: async (p, chat) => {
        if (isKilled) throw Object.assign(new Error('killed'), { name: 'AbortError' });
        for (const id of chat === undefined ? Object.keys(p.chats) : [chat]) parts.set(id, JSON.stringify(p.chats[id] ?? null));
        parts.set('', JSON.stringify({ ...p, chats: Object.keys(p.chats).filter(id => parts.has(id)) }));
        if (chat !== undefined && killAfterPage) isKilled = true;
      },
    });
    let killAfterPage = false;
    await run(fake, s, { settings: { start: NOW } });
    expect(s.pages.size).toBe(0);
    killAfterPage = true;
    await run(fake, s, { now: NOW + HOUR, settings: { timezone: 'Asia/Tokyo' } }).catch(() => {});
    expect(s.pages.size).toBeGreaterThan(0);
    killAfterPage = isKilled = false;
    await run(fake, s, { now: NOW + 2 * HOUR, settings: { timezone: 'Asia/Tokyo' } });
    for (const { id } of fake.channels) for (const daysAgo of [40, 1]) expect([...s.pages.keys()]).toContain(page(id, daysAgo));
  });

  test('a conversation that was read to its end isn\'t called missing for ever when the run stops before it says so', async () => {
    const fake = workspace(), told = new Set<string>();
    let isOver = false;
    const s = shelf({ setAside: async (_error, chat) => { told.add(chat); }, toldOf: () => [...told].map(chat => ({ chat })),
      readAgain: async chat => { if (isOver) throw Object.assign(new Error('over'), { name: 'AbortError' }); told.delete(chat); } });
    const id = fake.channels[0]!.id;
    fake.refuse = (method, channel) => method === 'conversations.history' && channel === id ? 'access_denied' : undefined;
    await run(fake, s);
    expect([...told]).toEqual([id]);
    fake.refuse = undefined;
    const position = (await s.position())!;
    Object.assign(position.chats[id]!, { recent: null, older: [], failed: 'older', failed_until: 0 });
    await s.savePosition(position);
    isOver = true;
    await run(fake, s, { now: NOW + DAY }).catch(() => {});
    isOver = false;
    for (const days of [1, 2]) await run(fake, s, { now: NOW + days * DAY + HOUR });
    expect([...told]).toEqual([]);
  });
});

describe('names and what a run says', () => {
  test('someone Slack no longer shows keeps the name, and a lookup that fails holds up no page', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    const before = s.pages.get(page('DALICE0001', 1));
    const { UALICE0001: alice } = fake.users;
    delete fake.users.UALICE0001;
    await run(fake, s, { now: NOW + 8 * DAY });
    expect(s.pages.get(page('DALICE0001', 1))).toBe(before);
    fake.channels[0]!.messages.push(say(NOW + 16 * DAY - HOUR, 'Still me.'));
    fake.refuse = method => method === 'users.info' ? 'internal_error' : undefined;
    await run(fake, s, { now: NOW + 16 * DAY });
    expect(s.pages.get(page('DALICE0001', -16))).toContain('Slack DM with Alice Example');
    fake.refuse = undefined;
    fake.users.UALICE0001 = { ...alice!, name: 'Alice Newname' };
    fake.channels[0]!.messages.push(say(NOW + 16 * DAY + HOUR, 'With a new name.'));
    await run(fake, s, { now: NOW + 16 * DAY + 4 * HOUR });
    expect(s.pages.get(page('DALICE0001', -16))).toContain('Slack DM with Alice Newname');
  });

  test('a run that ends before it knows the conversations says that something is missing', async () => {
    for (const calls of [0, 1]) {
      const fake = workspace({ limitAfter: { calls, retryAfter: 3600 } });
      expect(await run(fake, shelf())).toMatchObject({ moreHistory: true, stopped: { reason: 'rate_limited' } });
    }
    const offline = { fetchImpl: async () => { throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' }); } };
    expect(await run(workspace(), shelf(), { client: offline })).toMatchObject({ moreHistory: true, stopped: { reason: 'failing' } });
  });

  test('each saved day is in the position at once, so that a run that is killed can\'t lose what Slack drops before the next', async () => {
    const fake = workspace();
    const s = shelf();
    await run(fake, s);
    for (const [i, entry] of s.log.entries()) if (entry !== 'position') expect(s.log[i + 1]).toBe('position');
  });
});
