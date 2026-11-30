import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { CORE_COMMAND, ownerMessages, pasteKey, proposeJobs, taskKey, transcriptSignals, type ConversationRow, type TranscriptHit } from '../src/core/onboard/propose.ts';
import { answerProposal } from '../src/core/onboard/propose-accept.ts';

const NOW = new Date('2026-11-20T12:00:00.000Z');
const DAY = '2026-11-18';
const user = (t: string, d = DAY) => `**User** (${d} 10:00): ${t}`;
const assistant = (t: string, d = DAY) => `**Assistant** (${d} 10:01): ${t}`;
const paste = (t: string, id = 1) => `<pasted_content id="${id}">\n${t}\n</pasted_content id="${id}">`;
const row = (slug: string, body: string[], o: Partial<ConversationRow> = {}): ConversationRow =>
  ({ source_id: 'default', slug, harness: 'claude-code', conversation: slug, day: DAY, owner_label: 'User', body: body.join('\n\n'), ...o });

describe('owner messages in an archived conversation', () => {
  test('a message keeps its continuation lines, drops harness bookkeeping and slash commands, and holds pastes apart', () => {
    const body = [
      user('Fix the flaky upload tests.\nThey fail on the second retry.'),
      assistant('On it.'),
      user('<command-name>/clear</command-name><command-message>clear</command-message>'),
      user('/review the flaky upload tests'),
      user('<system-reminder>The harness said this.</system-reminder>'),
      user(`Here is the log:\n${paste('line one\nline two')}`),
    ].join('\n\n');
    expect(ownerMessages(body, 'User')).toEqual([
      { text: 'Fix the flaky upload tests.\nThey fail on the second retry.', pastes: [] },
      { text: 'Here is the log:', pastes: ['\nline one\nline two\n'] },
    ]);
  });

  test('another speaker\'s lines are never the owner\'s, and the owner label comes from the page', () => {
    const body = [user('Deploy the acme-example docs site tonight please.'), '**Alice Example** (2026-11-18 10:02): Deploy the acme-example docs site tonight please.'].join('\n\n');
    expect(ownerMessages(body, 'Alice Example').map(m => m.text)).toEqual(['Deploy the acme-example docs site tonight please.']);
  });

  test('a task key ignores case, punctuation, word order and stop words; a question or a short line is no task', () => {
    expect(taskKey('Please fix the flaky upload tests in the web repo.')).toBe(taskKey('fix flaky upload TESTS in web repo, please'));
    expect(taskKey('Can you fix the flaky upload tests in the web repo?')).toBeNull();
    expect(taskKey('ok go on')).toBeNull();
    expect(pasteKey('x'.repeat(199))).toBeNull();
    expect(pasteKey(`  ${'Abc '.repeat(60)}`)).toBe(pasteKey('abc '.repeat(60)));
  });
});

// ── Precision bar: a generic synthetic fixture set with near misses (written here, so it bounds the detector's logic,
//    not its precision on real sessions). Each group is one labelled case; slugs carry the group id.
const TASKS = ['rebase the payments branch onto main and fix conflicts', 'write release notes for the mobile app build', 'summarize open pull requests waiting on review today',
  'refactor the invoice export job into smaller functions', 'update the onboarding email copy for new users', 'triage new crash reports from the nightly build',
  'migrate the staging database schema to the latest version', 'draft the weekly status update for the platform team', 'clean up unused feature flags in the web client',
  'regenerate the API client after the schema change', 'profile the slow search endpoint and suggest fixes', 'review the security headers on the marketing site'];
const NEAR = ['archive the old analytics dashboards nobody opens', 'rotate the signing keys for the build agents', 'merge the duplicate customer records in the crm',
  'translate the help center articles into spanish', 'tune the autoscaling limits for the worker pool', 'audit the access list for the shared drive folders'];
const BLOCKS = TASKS.map((t, i) => `Context block ${i}: ${t}. `.repeat(6));
const NEAR_BLOCKS = NEAR.map((t, i) => `Near block ${i}: ${t}. `.repeat(6));

interface Case { group: string; positive: boolean; rows: ConversationRow[] }
function taskCases(): Case[] {
  const cases: Case[] = [];
  const conv = (g: string, i: number, body: string[], o: Partial<ConversationRow> = {}) => row(`conversations/${g}-${i}`, body, { conversation: `${g}-${i}`, ...o });
  TASKS.forEach((t, k) => {
    const variants = [`${t}.`, `Please ${t}`, `${t.toUpperCase()}! Thanks.`];
    cases.push({ group: `tp${k}`, positive: true, rows: variants.map((v, i) => conv(`tp${k}`, i, [user(v), assistant('Done.')], { harness: i === 2 ? 'codex' : 'claude-code' })) });
  });
  NEAR.forEach((t, k) => {
    // Near misses: seen in only two conversations; one content word differs each time; asked as a question; said
    // later in the conversation, not as its opening; sent as a slash command; said by the assistant.
    cases.push({ group: `two${k}`, positive: false, rows: [0, 1].map(i => conv(`two${k}`, i, [user(`${t}.`)])) });
    cases.push({ group: `word${k}`, positive: false, rows: ['alpha', 'beta', 'gamma'].map((w, i) => conv(`word${k}`, i, [user(`${t} for ${w}.`)])) });
    cases.push({ group: `ask${k}`, positive: false, rows: [0, 1, 2].map(i => conv(`ask${k}`, i, [user(`Could you ${t}?`)])) });
    cases.push({ group: `late${k}`, positive: false, rows: [0, 1, 2].map(i => conv(`late${k}`, i, [user(`Morning, a different thing first number ${k * 3 + i}.`), user(`${t}.`)])) });
    cases.push({ group: `slash${k}`, positive: false, rows: [0, 1, 2].map(i => conv(`slash${k}`, i, [user(`/${t}`)])) });
    cases.push({ group: `asst${k}`, positive: false, rows: [0, 1, 2].map(i => conv(`asst${k}`, i, [assistant(`${t}.`)])) });
  });
  // One conversation over three days repeats its opening each morning: one conversation, not three.
  cases.push({ group: 'oneconv', positive: false, rows: ['2026-11-16', '2026-11-17', '2026-11-18'].map((d, i) => row(`conversations/oneconv-${i}`, [user('Prepare the quarterly board deck outline from last notes.', d)], { conversation: 'oneconv', day: d })) });
  return cases;
}
function pasteCases(): Case[] {
  const cases: Case[] = [];
  const conv = (g: string, i: number, body: string[], o: Partial<ConversationRow> = {}) => row(`conversations/${g}-${i}`, body, { conversation: `${g}-${i}`, ...o });
  BLOCKS.forEach((b, k) => {
    cases.push({ group: `pp${k}`, positive: true, rows: [conv(`pp${k}`, 0, [user(`Use this:\n${paste(b, 3)}`)]), conv(`pp${k}`, 1, [user(`Again:\n${paste(b.toUpperCase().replace(/ /g, '  '), 9)}`)])] });
  });
  NEAR_BLOCKS.forEach((near, k) => {
    // Near misses: pasted once; under the length floor; one sentence changed; typed rather than pasted; pasted by
    // the assistant; pasted twice into the same conversation. Each case has its own block, so no two cases share one.
    const v = (g: string) => `${near}Case ${g}.`;
    cases.push({ group: `once${k}`, positive: false, rows: [conv(`once${k}`, 0, [user(paste(v('once')))])] });
    cases.push({ group: `short${k}`, positive: false, rows: [0, 1].map(i => conv(`short${k}`, i, [user(paste(v('short').slice(0, 150)))])) });
    cases.push({ group: `edit${k}`, positive: false, rows: [0, 1].map(i => conv(`edit${k}`, i, [user(paste(`${v('edit')} Version ${i === 0 ? 'one' : 'two'} applies.`))])) });
    cases.push({ group: `typed${k}`, positive: false, rows: [0, 1].map(i => conv(`typed${k}`, i, [user(`Typed ${v('typed')}`)])) });
    cases.push({ group: `apaste${k}`, positive: false, rows: [0, 1].map(i => conv(`apaste${k}`, i, [assistant(paste(v('apaste')))])) });
    cases.push({ group: `same${k}`, positive: false, rows: [0, 1].map(i => row(`conversations/same${k}-${i}`, [user(paste(v('same')))], { conversation: `same${k}`, day: `2026-11-1${7 + i}` })) });
  });
  return cases;
}

function score(cases: Case[], hits: (s: ReturnType<typeof transcriptSignals>) => TranscriptHit[]) {
  const s = transcriptSignals(cases.flatMap(c => c.rows));
  const groupOf = (slug: string) => slug.replace(/^conversations\//, '').replace(/-\d+$/, '');
  let tp = 0, fp = 0;
  const found = new Set<string>();
  for (const h of hits(s)) {
    const groups = new Set([...h.conversations.values()].map(c => groupOf(c.slug)));
    const g = [...groups][0]!;
    if (groups.size === 1 && cases.find(c => c.group === g)!.positive) { tp++; found.add(g); } else fp++;
  }
  const positives = cases.filter(c => c.positive).length;
  return { cases: cases.length, positives, negatives: cases.length - positives, tp, fp, precision: tp / Math.max(tp + fp, 1), recall: found.size / positives };
}

describe('precision bar (synthetic fixtures with near misses)', () => {
  test('repeat_task: precision at least 90% and recall at least 80% over 12 positive and 37 near-miss cases', () => {
    const r = score(taskCases(), s => s.repeat_task);
    expect({ cases: r.cases, positives: r.positives }).toEqual({ cases: 49, positives: 12 });
    expect(r.precision).toBeGreaterThanOrEqual(0.9);
    expect(r.recall).toBeGreaterThanOrEqual(0.8);
  });

  test('repasted_context: precision at least 90% and recall at least 80% over 12 positive and 36 near-miss cases', () => {
    const r = score(pasteCases(), s => s.repasted_context);
    expect({ cases: r.cases, positives: r.positives }).toEqual({ cases: 48, positives: 12 });
    expect(r.precision).toBeGreaterThanOrEqual(0.9);
    expect(r.recall).toBeGreaterThanOrEqual(0.8);
  });

  test('an opening request phrased as a question counts once, as a repeated question, never also as a repeated task', () => {
    const rows = ['claude-code', 'codex', 'claude-code'].map((h, i) => row(`conversations/q-${i}`, [user('How do I rotate the staging database password?')], { harness: h, conversation: `q-${i}` }));
    const s = transcriptSignals(rows);
    expect(s.repeat_question).toHaveLength(1);
    expect(s.repeat_task).toHaveLength(0);
  });
});

describe('the transcript jobs end to end (repo-less PGLite)', () => {
  let engine: BrainEngine;
  const page = async (slug: string, harness: string, conversation: string, day: string, lines: string[]) => {
    const fm = { type: 'conversation', title: `${harness} chat ${day}`, date: day, transcript_archive: { layout: 'day', harness, day, conversation_key_hash: conversation }, speaker_owner: { label: 'User', basis: 'harness_role', turns: lines.length } };
    const yaml = Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n');
    await importFromContent(engine, slug, `---\n${yaml}\n---\n${lines.map(l => user(l, day)).join('\n\n')}\n`, { sourceId: 'default', noEmbed: true });
  };
  const block = 'Release checklist for acme-example: run the migrations on staging first, confirm the smoke suite passes, tag the release, post the changelog link in the team channel, then watch the error dashboard for thirty minutes.';
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await page('conversations/a', 'claude-code', 'c-a', '2026-11-17', ['Fix the flaky upload tests in the acme-example web repo.']);
    await page('conversations/b', 'codex', 'c-b', '2026-11-18', ['please fix the flaky upload tests in the acme-example web repo']);
    await page('conversations/c', 'claude-code', 'c-c', '2026-11-19', ['Fix the flaky upload tests in the acme-example web repo!', `And the release steps:\n${paste(block)}`]);
    await page('conversations/d', 'claude-code', 'c-d', '2026-11-19', [`Ship it with this:\n${paste(block, 5)}`]);
    // The same conversation on a second day: one more page, not one more conversation.
    await page('conversations/d-2', 'claude-code', 'c-d', '2026-11-20', [`Ship it with this:\n${paste(block, 6)}`]);
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('both jobs are found with counts, the conversations read, cited pages and an estimate, and no page text', async () => {
    const r = await proposeJobs(engine, { days: 7, now: NOW, maxJobs: 7 });
    const by = Object.fromEntries(r.jobs.map(j => [j.signal, j]));
    expect(by.repeat_task).toMatchObject({ count: 1, estimate: { units: 2, kind: 'weekly' } });
    expect(by.repeat_task.sentence).toBe('You started 1 task the same way in 3 or more of the 4 conversations read; a saved skill could do it for you.');
    expect(by.repasted_context).toMatchObject({ count: 1, estimate: { units: 1 } });
    expect(by.repasted_context.cites.map(c => c.slug).sort()).toEqual(['conversations/c', 'conversations/d']);
    expect(JSON.stringify(r)).not.toMatch(/checklist|flaky|migrations/i);
  });

  test('accepting either job returns a first-unit brief of page references with its preview action', async () => {
    for (const signal of ['repeat_task', 'repasted_context'] as const) {
      const a = await answerProposal(engine, { signal, decision: 'accepted', by: 'cli', now: NOW });
      expect(a.verified).toBe(true);
      expect(a.brief!.action.length).toBeGreaterThan(20);
      expect(a.brief!.items.length).toBeGreaterThan(0);
      for (const item of a.brief!.items) expect(Object.keys(item).sort()).toEqual(['slug', 'source_id']);
      expect(JSON.stringify(a.brief)).not.toMatch(/checklist|flaky|migrations/i);
    }
  });

  test('a decision on either job comes back on the listed job, and a later answer replaces it', async () => {
    for (const signal of ['repeat_task', 'repasted_context'] as const) {
      for (const decision of ['declined', 'accepted'] as const) {
        await answerProposal(engine, { signal, decision, by: 'cli', now: NOW });
        const job = (await proposeJobs(engine, { days: 7, now: NOW, maxJobs: 7 })).jobs.find(j => j.signal === signal);
        expect(job?.decision).toBe(decision);
      }
    }
  });

  test('the repasted_context command only reads: it never writes the paste or puts it in a shell argument', () => {
    expect(CORE_COMMAND.repasted_context).toBe('gbrain get <a page from the brief>');
    expect(CORE_COMMAND.repasted_context).not.toMatch(/"|--|capture|remember/);
  });
});
