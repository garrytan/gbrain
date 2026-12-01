import { describe, expect, test, beforeAll, afterAll, spyOn } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { CORE_COMMAND, ownerMessages, ownerMessagesWithCarry, pasteKey, proposeJobs, taskKey, transcriptSignals, type ConversationRow, type TranscriptHit } from '../src/core/onboard/propose.ts';
import { answerProposal, resolveProposeTarget } from '../src/core/onboard/propose-accept.ts';
import { FIRST_SESSION_KEY, writeProposeListReceipt } from '../src/core/onboard/first-session.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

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

describe('owner messages read the archive as it was written', () => {
  test('an indented or quoted anchor-like line inside a reply stays in that reply, and an anchor with an empty first line keeps the next speaker apart', () => {
    const body = [
      assistant('Here is the earlier chat you asked about:\n  **User** (2026-11-18 9:00): Rewrite the whole billing module in rust today.'),
      `**User** (${DAY} 10:02): \nShip the docs update for the acme-example site.`,
      assistant('Shipped.'),
    ].join('\n\n');
    expect(ownerMessages(body, 'User').map(m => m.text)).toEqual(['Ship the docs update for the acme-example site.']);
  });

  test('blocks the renderer split from one long message are one message again, so a paste across them is never the owner\'s words', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `log line ${i}: why did the worker restart at step ${i}?`);
    const fragment = (t: string) => `**User** (${DAY} 10:00): ${t}`;
    const body = [fragment(`Here:\n<pasted_content id="4">\n${lines.slice(0, 20).join('\n')}`), fragment(`${lines.slice(20).join('\n')}\n</pasted_content id="4">\nThanks.`)].join('\n\n');
    const [m] = ownerMessages(body, 'User');
    expect(m!.text.replace(/\s+/g, ' ')).toBe('Here: Thanks.');
    expect(m!.pastes).toHaveLength(1);
  });

  test('a paste the renderer carried onto the next page continues as paste there, up to its closing tag', () => {
    const anchor = `**User** (${DAY} 10:00): `;
    const first = ownerMessagesWithCarry(`${anchor}Here:\n<pasted_content id="4">\nwhy did the worker restart?`, 'User');
    expect(first.messages.map(m => m.text)).toEqual(['Here:']);
    const middle = ownerMessagesWithCarry(`${anchor}why did the cache miss again?`, 'User', first.carry);
    expect(middle.messages).toEqual([]);
    const last = ownerMessagesWithCarry(`${anchor}why is the queue stuck?\n</pasted_content id="4">\nThanks for looking.`, 'User', middle.carry);
    expect(last.messages.map(m => m.text)).toEqual(['Thanks for looking.']);
  });

  test('a paste cut off before its closing tag is never evidence of a repeated paste', () => {
    // Two different long pastes whose visible parts match, because the read clipped both before they differ.
    const clipped = `<pasted_content id="2">\n${'Shared opening of a long log. '.repeat(20)}`;
    const rows = [0, 1].map(i => row(`conversations/cut-${i}`, [user(`Look:\n${clipped}`)], { conversation: `cut-${i}` }));
    expect(transcriptSignals(rows).repasted_context).toHaveLength(0);
  });

  test('a task key reads the whole opening message: a wrapped request keeps its words, and a question on its second line is a question', () => {
    expect(taskKey('Fix the flaky upload tests\nin the acme-example web repo.')).toBe(taskKey('Fix the flaky upload tests in the acme-example web repo.'));
    expect(taskKey('Fix the flaky upload tests\nin the acme-example web repo, or should we drop them?')).toBeNull();
    expect(taskKey('Update the release notes\nfor the mobile build.')).not.toBe(taskKey('Update the release notes\nfor the billing service.'));
  });

  test('a page with no verified owner is read as nobody\'s', () => {
    const rows = [0, 1, 2].map(i => row(`conversations/x-${i}`, [user('Run the nightly export job for acme-example now.')], { conversation: `x-${i}`, owner_label: null }));
    expect(transcriptSignals(rows)).toMatchObject({ conversations: 0, repeat_task: [] });
  });

  test('the same conversation archived into two sources is one conversation', () => {
    const block = 'Deploy runbook for acme-example: drain the queue, run the migrations, restart the workers, then watch the dashboard for ten minutes before you announce the release in the team channel.';
    const rows = ['source-a', 'source-b'].map(s => ({ ...row('conversations/c-1', [user(`Use:\n${paste(block)}`)], { conversation: 'hash-1' }), source_id: s }));
    expect(transcriptSignals(rows)).toMatchObject({ conversations: 1, repasted_context: [] });
  });
});

describe('the transcript jobs end to end (repo-less PGLite, written by the real archive)', () => {
  let engine: PGLiteEngine;
  const block = 'Release checklist for acme-example: run the migrations on staging first, confirm the smoke suite passes, tag the release, post the changelog link in the team channel, then watch the error dashboard for thirty minutes.';
  const at = (d: string, m: number) => `${d}T10:${String(m).padStart(2, '0')}:00.000Z`;
  const owned = (key: string, turns: Turn[]) => {
    const c = conversation('claude-code', key, turns);
    return { ...c, session: { ...c.session, meta: { ...c.session.meta, ownerBasis: 'session_user' as const } } };
  };
  const bigPaste = Array.from({ length: 1500 }, (_, i) => `trace ${i}: why did the acme-example worker restart during step ${i}?`).join('\n');
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const convs = [
      owned('c-a', [['user', at('2026-11-18', 5), 'Fix the flaky upload tests in the acme-example web repo.'], ['assistant', at('2026-11-18', 6), 'Done.']]),
      owned('c-b', [['user', at('2026-11-18', 0), 'please fix the flaky upload tests in the acme-example web repo'], ['assistant', at('2026-11-18', 1), 'Done.']]),
      owned('c-c', [['user', at('2026-11-19', 0), 'Fix the flaky upload tests in the acme-example web repo!'], ['user', at('2026-11-19', 2), `And the release steps:\n${paste(block)}`]]),
      // The same conversation on a second day: one more page, not one more conversation.
      owned('c-d', [['user', at('2026-11-19', 3), `Ship it with this:\n${paste(block, 5)}`], ['user', at('2026-11-20', 4), `Ship it with this:\n${paste(block, 6)}`]]),
      // A headless run the importer could not tie to the owner: the same request, never the owner's.
      ...['h-1', 'h-2', 'h-3'].map((k, i) => conversation('claude-code', k, [['user', at('2026-11-18', 10 + i), 'Run the nightly export job for the acme-example billing team.'], ['assistant', at('2026-11-18', 20 + i), 'Exported.']])),
      // One huge paste the renderer splits across parts, in three conversations: its lines are never an opening request or a question.
      ...['p-1', 'p-2', 'p-3'].map((k, i) => owned(k, [['user', at('2026-11-19', 30 + i), `<pasted_content id="9">\n${bigPaste}\n</pasted_content id="9">\nThanks.`], ['assistant', at('2026-11-19', 40 + i), 'Looked.']])),
    ];
    await runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', () => convs)], now: NOW });
  }, 240_000);
  afterAll(async () => { await engine.disconnect(); });

  test('both jobs are found with counts, the conversations read, cited pages and an estimate, and no page text', async () => {
    const r = await proposeJobs(engine, { days: 7, now: NOW, maxJobs: 7 });
    const by = Object.fromEntries(r.jobs.map(j => [j.signal, j]));
    expect(by.repeat_task).toMatchObject({ count: 1, estimate: { units: 2, kind: 'weekly' } });
    expect(by.repeat_task.sentence).toBe('You started 1 task the same way in 3 or more of the 7 conversations read; a saved skill could do it for you.');
    expect(by.repasted_context).toMatchObject({ count: 1, estimate: { units: 1 } });
    expect(by.repasted_context.cites).toHaveLength(2);
    expect(by.repeat_question).toBeUndefined();
    expect(JSON.stringify(r)).not.toMatch(/checklist|flaky|migrations|nightly|trace/i);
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
    expect((await answerProposal(engine, { signal: 'repasted_context', decision: 'accepted', by: 'cli', now: NOW })).brief!.action).toMatch(/readable_by/);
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

  test('a job listed past the display cap is bound to its listed count: turned off or changed since, the accept records nothing', async () => {
    await engine.executeRaw('DELETE FROM config WHERE key = $1', [FIRST_SESSION_KEY]);
    const filler = ['waiting_on_you', 'owe_reply', 'meeting_prep', 'repeat_question', 'bulk_senders'].map(signal => ({ signal, estimate: null, items: null }));
    const list = async (count: number) => {
      await writeProposeListReceipt(engine, { list_id: 'ab12cd34', at: NOW.toISOString(), days: 7, entries: [...filler, { signal: 'repasted_context', estimate: null, items: null, count }] });
      const t = await resolveProposeTarget(engine, '6', 'repasted_context@ab12cd34', NOW);
      if (!t.ok) throw new Error(t.message);
      return answerProposal(engine, { signal: t.signal, decision: 'accepted', by: 'cli', rank: t.rank, days: t.days, estimate: t.estimate, items: t.items, count: t.count, now: NOW });
    };
    await expect(list(2)).rejects.toMatchObject({ why: 'count' });
    await engine.setConfig('propose.signals.off', 'repasted_context');
    await expect(list(1)).rejects.toMatchObject({ why: 'off' });
    await engine.executeRaw('DELETE FROM config WHERE key = $1', ['propose.signals.off']);
    expect((await list(1)).verified).toBe(true);
  });

  test('the repasted_context command only reads: it never writes the paste or puts it in a shell argument', () => {
    expect(CORE_COMMAND.repasted_context).toBe('gbrain get <a page from the brief>');
    expect(CORE_COMMAND.repasted_context).not.toMatch(/"|--|capture|remember/);
  });

  test('the repeat_task command runs as printed, as a preview that writes nothing', () => {
    const home = mkdtempSync(join(tmpdir(), 'propose-skillify-'));
    try {
      mkdirSync(join(home, 'skills'));
      writeFileSync(join(home, 'skills', 'RESOLVER.md'), '# Resolver\n');
      const argv = CORE_COMMAND.repeat_task.replace('<name>', 'upload-test-fixer').replace('<what the task does>', 'Fixes the flaky upload tests').split(/ (?=(?:[^"]*"[^"]*")*[^"]*$)/).map(a => a.replace(/^"|"$/g, '')).slice(1);
      const r = spawnSync('bun', ['run', join(import.meta.dir, '..', 'src', 'cli.ts'), ...argv, '--skills-dir', join(home, 'skills')], { cwd: home, encoding: 'utf8', env: { ...process.env, GBRAIN_HOME: home } });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('--dry-run');
      expect(existsSync(join(home, 'skills', 'upload-test-fixer'))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 60_000);
});

describe('the read stays inside its byte budget', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const body = `**User** (${DAY} 10:00): ${'x'.repeat(60 * 1024)}`;
    for (let i = 0; i < 150; i++) {
      await importFromContent(engine, `conversations/big-${String(i).padStart(3, '0')}`, `---\ntype: conversation\ntitle: big ${i}\ntranscript_archive: {"layout":"day","harness":"claude-code","day":"${DAY}","conversation_key_hash":"big-${i}"}\n---\n${body}\n`, { sourceId: 'default', noEmbed: true });
    }
  }, 600_000);
  afterAll(async () => { await engine.disconnect(); });

  test('rows past the byte ceiling never leave the database', async () => {
    let bodyBytes = 0;
    const raw = engine.executeRaw.bind(engine);
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, params?: unknown[]) => {
      const rows = await raw(sql, params);
      if (/transcript_archive/.test(sql)) for (const r of rows as Array<{ body?: string }>) bodyBytes += Buffer.byteLength(r.body ?? '', 'utf8');
      return rows;
    }) as never);
    try {
      const r = await proposeJobs(engine, { days: 7, now: NOW, maxJobs: 7 });
      expect(bodyBytes).toBeGreaterThan(0);
      expect(bodyBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(r.jobs.filter(j => j.signal === 'repeat_task')).toEqual([]);
    } finally { spy.mockRestore(); }
  });
});
