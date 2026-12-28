/**
 * Lane 3 PR 2: the portable profile in and out of ChatGPT and Grok, on repo-less keyless PGLite (no git, no embedding
 * provider: a transport that fails on any call is installed, so a model call fails the test).
 *
 * 1. Protects: ChatGPT's undated memory list and the custom-instructions boxes parse into profile facts, the "how to
 *    respond" box into the instruction facet; --from picks a format and refuses a conflicting --format; the preset
 *    joins the preview hash only when passed; custom-instructions exports fill each product's boxes by facet priority
 *    up to its limit and name what they leave out; a selective export previews exactly what would leave; piped stdin is
 *    bound to its preview, so the printed apply and resume work after stdin is gone (R2-M), without echoing the input.
 * 2. Fails when: plain bullets are read as ChatGPT's; an instruction lands in another facet; a box passes its limit; a
 *    private fact leaves without --include or --include-private; a member's export carries the owner's profile; an
 *    interrupted piped import cannot resume, or resumes onto other text.
 * 3. Real seams: operation handlers for the local CLI, OAuth client-credentials tokens through MCP dispatch (remote),
 *    and the real CLI in a subprocess with piped and absent stdin.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { codeEntry } from '../src/core/error-catalogue.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { canonicalFacet } from '../src/core/profile/facets.ts';
import { planImport, previewHash, resolveImportFormat, sniffFormat } from '../src/core/profile/import.ts';
import { newReceipt, runImport, type ImportCall } from '../src/core/profile/import-run.ts';
import { boxChars, CHATGPT_INSTRUCTIONS_LIMIT, GROK_INSTRUCTIONS_LIMIT, renderCustomInstructions, renderMemoryText, selectFacts } from '../src/core/profile/export.ts';
import type { ProfileBlock, ProfileFact } from '../src/core/profile/read.ts';
import { IMPORT_PROMPTS, inputPath, parseImportArgs, runProfileImport } from '../src/commands/profile-import.ts';
import { parseExportArgs, runProfileExport } from '../src/commands/profile-export.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { runCli } from './helpers/cli-spawn.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const localCtx = (engine: BrainEngine): OperationContext =>
  ({ engine, config: { engine: engine.kind } as never, logger: quiet, dryRun: false, remote: false, sourceId: 'default' } as OperationContext);
const localCall = (engine: BrainEngine): ImportCall => async (tool, p) => await operationsByName[tool]!.handler(localCtx(engine), p) as R;
const refusal = async (fn: () => unknown): Promise<R> => { try { await fn(); } catch (e) { return e as R; } throw new Error('not refused'); };
const TARGET = { principal: 'local:test', profile: 'memory/owner' };
/** A token-shaped string built at run time, so no literal credential sits in the repository. */
const SAMPLE_LEAK = 'ghp_' + 'Zq7Rk2Lm9Xw4'.repeat(3);

/** Runs a command in process; returns stdout, stderr and the exit code it set. */
async function capture(fn: () => Promise<void>): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ') + '\n'); });
  const error = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ') + '\n'); });
  const write = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as never);
  _resetCliExitVerdictForTests();
  try {
    await fn();
    return { out: out.join(''), err: err.join(''), code: currentExitCode() };
  } finally { log.mockRestore(); error.mockRestore(); write.mockRestore(); _resetCliExitVerdictForTests(); process.exitCode = 0; }
}
const importCli = (args: string[], call: ImportCall, home: string, stdin: string | null = null) =>
  capture(() => runProfileImport(args, call, async () => TARGET, home, [], () => stdin));
const exportCli = (args: string[], call: ImportCall) => capture(() => runProfileExport(args, call));

beforeAll(() => { __setEmbedTransportForTests((async () => { throw new Error('profile import and export make no model call'); }) as never); });
afterAll(() => { __setEmbedTransportForTests(null); });

const CHATGPT_MEMORIES = [
  'Is vegetarian canarygptveg',
  '- Shoe size 10 US canarygptshoe',
  'Allergic to sesame canarygptsesame',
  '',
  `Uses the token ${SAMPLE_LEAK} for scripts`,
  '2. Has a dog named Biscuit canarygptdog',
].join('\n');

const CUSTOM = [
  'What would you like ChatGPT to know about you to provide better responses?',
  'I work as a nurse on night shifts canarycinurse',
  '## Food',
  '- Eats no pork canarycipork',
  '',
  'How would you like ChatGPT to respond?',
  '- Answer in short paragraphs canaryciterse',
  'Use metric units canarycimetric',
].join('\n');

describe('parsers', () => {
  test('chatgpt-memories: one undated memory per line or bullet; a credential line is dropped and never printed', () => {
    const plan = planImport(CHATGPT_MEMORIES, 'chatgpt-memories');
    expect(plan.format).toBe('chatgpt-memories');
    expect(plan.items.map(i => [i.line, i.facet, i.valid_from])).toEqual([[1, 'other', undefined], [2, 'size.shoe', undefined], [3, 'allergy', undefined], [6, 'other', undefined]]);
    expect(plan.dropped).toEqual([{ line: 5, reason: expect.stringContaining('credential-shaped') }]);
    expect(JSON.stringify(plan)).not.toContain(SAMPLE_LEAK);
  });

  test('custom-instructions: the about box becomes profile facts, the respond box the instruction facet', () => {
    const plan = planImport(CUSTOM, 'custom-instructions');
    expect(plan.items.map(i => [i.line, i.facet, i.fact])).toEqual([
      [2, 'other', 'I work as a nurse on night shifts canarycinurse'], [4, 'diet', 'Eats no pork canarycipork'],
      [7, 'instruction', 'Answer in short paragraphs canaryciterse'], [8, 'instruction', 'Use metric units canarycimetric']]);
    expect(planImport('Be blunt canarygrokblunt\nSkip the pleasantries', 'custom-instructions').items.map(i => i.facet)).toEqual(['instruction', 'instruction']);
    expect(planImport('**About me:**\n- Lives near the coast\n**How to respond:**\n- Cite sources', 'custom-instructions').items.map(i => i.facet)).toEqual(['other', 'instruction']);
    expect(canonicalFacet('instruction')).toBe('instruction');
  });

  test('auto picks a format, never a product: plain bullets stay muse-memory; box headings read as custom-instructions', () => {
    expect(sniffFormat('- Is vegetarian\n- Likes tea')).toBe('muse-memory');
    expect(sniffFormat(CUSTOM)).toBe('custom-instructions');
    expect(sniffFormat('# Memory\n## About me\n- Likes tea')).toBe('muse-memory');
    for (const notes of ['# About me\n- Likes tea', '## About Me\n- Likes tea', '**About you**\n- Likes tea']) expect(sniffFormat(notes)).toBe('muse-memory');
    expect(sniffFormat('About me:\n- Likes tea')).toBe('custom-instructions');
    expect(sniffFormat('## About me\n- Likes tea\n## How to respond\n- Be brief')).toBe('custom-instructions');
  });

  test('an older brain that refuses the instruction facet fails only that line; the rest of the batch is saved', async () => {
    const plan = planImport(CUSTOM, 'custom-instructions');
    const receipt = newReceipt(plan, previewHash(plan, TARGET), '/tmp/x.txt', TARGET, 'imported');
    const sent: number[] = [];
    const older: ImportCall = async (tool, p) => {
      const items = (p as R).items as R[];
      const bad = items.findIndex(i => i.facet === 'instruction');
      if (bad >= 0) throw Object.assign(new Error(`items[${bad}]: remember: facet "instruction" is not a profile facet; nothing was saved.`), { code: 'profile_facet_unknown' });
      sent.push(items.length);
      return { items: items.map((_, index) => ({ index, request_id: `r${index}`, status: 'inserted', id: String(index) })) };
    };
    await runImport(plan, receipt, older, () => {});
    const b = receipt.batches[0]!;
    expect(b.state).toBe('partial');
    expect(b.items.filter(i => i.status === 'inserted').length).toBe(2);
    expect(b.items.filter(i => i.status === 'failed').map(i => i.error?.code)).toEqual(['profile_facet_unknown', 'profile_facet_unknown']);
    expect(sent).toEqual([2]);
  });

  test('an instruction exported as a memory-text line reads back as an instruction', () => {
    const f: ProfileFact = { fact_id: '7', source_id: 'default', facet: 'instruction', claim: 'Answer briefly', provenance: null, content_origin: 'user_said',
      valid_from: '2026-11-01T00:00:00.000Z', visibility: 'world', confidence: 1 };
    const text = renderMemoryText([f]);
    expect(text).toBe('[2026-11-01] - How to respond: Answer briefly\n');
    expect(planImport(text, 'auto').items).toEqual([{ line: 1, fact: 'Answer briefly', facet: 'instruction', valid_from: '2026-11-01' }]);
  });
});

describe('presets', () => {
  test('--from picks the product format, accepts the others it gives, and refuses a conflicting --format', async () => {
    expect(resolveImportFormat('chatgpt', 'auto')).toBe('chatgpt-memories');
    expect(resolveImportFormat('grok', 'auto')).toBe('custom-instructions');
    expect(resolveImportFormat('chatgpt', 'custom-instructions')).toBe('custom-instructions');
    expect(resolveImportFormat(undefined, 'auto')).toBe('auto');
    const conflict = await refusal(() => resolveImportFormat('muse', 'claude-memories'));
    expect([conflict.code, conflict.canonical]).toEqual(['invalid_params', 'profile_flag_conflict']);
    expect(conflict.message).toContain('--from muse reads muse-memory');
    const home = mkdtempSync(join(tmpdir(), 'gbrain-profile-preset-'));
    try {
      const unknown = await refusal(() => importCli(['x.md', '--from', 'gemini-example'], async () => ({}), home));
      expect([unknown.code, unknown.canonical]).toEqual(['invalid_params', 'profile_format_unknown']);
      const viaCli = await refusal(() => importCli(['x.md', '--from', 'grok', '--format', 'chatgpt-memories'], async () => ({}), home));
      expect(viaCli.canonical).toBe('profile_flag_conflict');
    } finally { rmSync(home, { recursive: true, force: true }); }
    expect(parseImportArgs([])).toHaveProperty('error');
    expect(parseImportArgs(['--from', 'chatgpt'])).toMatchObject({ preset: 'chatgpt', format: 'auto', yes: false });
  });

  test('the preset joins the preview hash only when passed, so a preview taken before presets still applies', () => {
    const plan = planImport('- Likes tea', 'muse-memory');
    const v1 = createHash('sha256').update(JSON.stringify({ v: 1, plan, target: TARGET })).digest('hex').slice(0, 16);
    expect(previewHash(plan, TARGET)).toBe(v1);
    expect(previewHash(plan, TARGET, 'muse')).not.toBe(v1);
  });

  test.each(['profile_flag_conflict', 'profile_format_unknown'])('%s is registered with a docs anchor in the profile guide', (code) => {
    const entry = codeEntry(code)!;
    expect(entry).toMatchObject({ class: 'caller', legacy_error: 'invalid_params', exit: 2 });
    expect(entry.docs).toBe('docs/guides/profile.md#presets');
    expect(readFileSync(join(import.meta.dir, '..', 'docs', 'guides', 'profile.md'), 'utf8')).toMatch(/^## Presets$/m);
  });

  test('export flags: --for sets the format, a conflicting --format and an unknown product are refused', async () => {
    expect(parseExportArgs(['--for', 'grok'])).toMatchObject({ preset: 'grok', format: 'custom-instructions' });
    expect(parseExportArgs(['--for', 'claude'])).toMatchObject({ format: 'memory-text' });
    expect(parseExportArgs(['--for', 'grok', '--format', 'markdown'])).toMatchObject({ code: 'profile_flag_conflict' });
    expect(parseExportArgs(['--for', 'gemini-example'])).toMatchObject({ code: 'profile_format_unknown' });
    expect(parseExportArgs(['--for', 'grok', '--box', 'about'])).toHaveProperty('error');
    expect(parseExportArgs(['--format', 'markdown', '--max-chars', '100'])).toHaveProperty('error');
    expect(parseExportArgs(['--for', 'chatgpt', '--facets', 'mood'])).toHaveProperty('error');
    const refused = await refusal(() => exportCli(['--for', 'grok', '--format', 'markdown'], async () => ({})));
    expect([refused.code, refused.canonical]).toEqual(['invalid_params', 'profile_flag_conflict']);
  });
});

const fact = (over: Partial<ProfileFact>): ProfileFact => ({ fact_id: '1', source_id: 'default', facet: 'other', claim: 'x', provenance: 'told me',
  content_origin: 'user_said', valid_from: '2026-11-01T00:00:00.000Z', visibility: 'world', confidence: 1, ...over });

describe('custom-instructions export', () => {
  const facts = [
    fact({ fact_id: '1', facet: 'other', claim: 'Has a dog' }), fact({ fact_id: '2', facet: 'diet', claim: 'Eats vegetarian' }),
    fact({ fact_id: '3', facet: 'allergy', claim: 'Allergic to sesame' }), fact({ fact_id: '4', facet: 'size.shoe', claim: '10 US' }),
    fact({ fact_id: '5', facet: 'instruction', claim: 'Answer briefly', confidence: 0.5 }), fact({ fact_id: '6', facet: 'instruction', claim: 'Use metric units' }),
  ];
  test('ChatGPT gets two boxes, filled by facet priority (and instructions by confidence)', () => {
    const out = renderCustomInstructions(facts, 'chatgpt');
    expect(out.boxes.map(b => [b.name, b.limit, b.fact_ids])).toEqual([['about', 1500, ['3', '2', '4', '1']], ['instructions', CHATGPT_INSTRUCTIONS_LIMIT, ['6', '5']]]);
    expect(out.boxes[0]!.text).toBe('## Allergies\n- Allergic to sesame\n## Diet\n- Eats vegetarian\n## Sizes\n- shoe size: 10 US\n## Other\n- Has a dog');
    expect(out.boxes[1]!.text).toBe('- Use metric units\n- Answer briefly');
    expect(out.omitted).toEqual([]);
  });

  test('Grok gets one box with both headings; it reads back as the same facts and facets', () => {
    const out = renderCustomInstructions(facts, 'grok');
    expect(out.boxes).toHaveLength(1);
    expect(out.boxes[0]!.limit).toBe(GROK_INSTRUCTIONS_LIMIT);
    const back = planImport(out.boxes[0]!.text, 'auto');
    expect(back.format).toBe('custom-instructions');
    expect(back.items.map(i => [i.facet, i.fact])).toEqual([['allergy', 'Allergic to sesame'], ['diet', 'Eats vegetarian'], ['size.shoe', 'shoe size: 10 US'], ['other', 'Has a dog'],
      ['instruction', 'Use metric units'], ['instruction', 'Answer briefly']]);
  });

  test('no box passes its limit; what does not fit is named, instructions fill first in a one-box product', () => {
    const many = Array.from({ length: 60 }, (_, i) => fact({ fact_id: String(100 + i), facet: 'other', claim: `Fact number ${i} ${'é'.repeat(40)}` }));
    const chat = renderCustomInstructions(many, 'chatgpt');
    expect(chat.boxes[0]!.chars).toBeLessThanOrEqual(1500);
    expect(chat.boxes[0]!.chars).toBe(boxChars(chat.boxes[0]!.text));
    expect(chat.omitted.length).toBeGreaterThan(0);
    expect(new Set([...chat.boxes[0]!.fact_ids, ...chat.omitted])).toEqual(new Set(many.map(f => f.fact_id)));
    const tight = renderCustomInstructions([...many.slice(0, 3), fact({ fact_id: '9', facet: 'instruction', claim: 'Be brief' })], 'grok', 60);
    expect(tight.boxes[0]!.text.startsWith('How to respond:\n- Be brief')).toBe(true);
    expect(tight.boxes[0]!.chars).toBeLessThanOrEqual(60);
    expect(renderCustomInstructions(many, 'chatgpt', 5000).omitted).toEqual([]);
  });

  test('selection: --facets narrows, --include adds one private fact, the rest stay home and are listed', () => {
    const block: ProfileBlock = { entity: { slug: 'memory/owner', basis: 'reserved_page' }, constraints: [fact({ fact_id: '3', facet: 'allergy', claim: 'Allergic to sesame', visibility: 'private' }),
      fact({ fact_id: '8', facet: 'constraint', claim: 'No red-eye flights', visibility: 'private' })], facets: [fact({ fact_id: '2', facet: 'diet', claim: 'Eats vegetarian' })],
    preferences: [], relationships: [], withheld: 0 };
    const sel = selectFacts(block, false, { include: new Set(['8']) });
    expect(sel.facts.map(f => f.fact_id)).toEqual(['8', '2']);
    expect(sel.left_out.map(f => f.fact_id)).toEqual(['3']);
    expect(selectFacts(block, true, { facets: ['diet'] }).facts.map(f => f.fact_id)).toEqual(['2']);
  });
});

describe('end to end on a repo-less keyless brain: import from ChatGPT, read, export for Grok', () => {
  let engine: BrainEngine;
  let home: string;
  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    home = mkdtempSync(join(tmpdir(), 'gbrain-profile-gpt-'));
    await localCall(engine)('remember', { fact: 'Prefers aisle seats canaryworldpref', facet: 'style', visibility: 'world', provenance: 'told me, 2026-11-20' });
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

  test('facts keep provenance and origin; the export carries the world preference, leaves the private ones home and adds one by id', async () => {
    const file = join(home, 'memories.txt');
    writeFileSync(file, CHATGPT_MEMORIES);
    const p = JSON.parse((await importCli([file, '--from', 'chatgpt', '--json'], localCall(engine), home)).out);
    expect(p).toMatchObject({ format: 'chatgpt-memories', from: 'chatgpt', items: 4 });
    expect((await importCli(p.apply_argv.slice(3), localCall(engine), home)).code).toBe(0);
    const ci = join(home, 'custom.txt');
    writeFileSync(ci, CUSTOM);
    const c = JSON.parse((await importCli([ci, '--from', 'chatgpt', '--format', 'custom-instructions', '--json'], localCall(engine), home)).out);
    expect((await importCli(c.apply_argv.slice(3), localCall(engine), home)).code).toBe(0);

    const block = (await localCall(engine)('context_pack', { profile: true })).profile as ProfileBlock;
    const all = [...block.constraints, ...block.facets, ...block.preferences];
    const sesame = all.find(f => f.claim.includes('canarygptsesame'))!;
    expect(sesame).toMatchObject({ facet: 'allergy', visibility: 'private', content_origin: 'inferred' });
    expect(sesame.provenance).toBe(`imported from memories.txt (chatgpt-memories, from chatgpt), preview ${p.preview}`);
    const terse = all.find(f => f.claim.includes('canaryciterse'))!;
    expect(terse).toMatchObject({ facet: 'instruction', content_origin: 'inferred' });

    const plain = await exportCli(['--for', 'grok', '--json'], localCall(engine));
    const doc = JSON.parse(plain.out);
    expect(doc.boxes[0].text).toContain('canaryworldpref');
    expect(doc.boxes[0].text).not.toContain('canarygptsesame');
    expect(doc.private_left_out_ids).toContain(sesame.fact_id);
    expect(plain.err).toContain('private fact(s) left out');
    const picked = JSON.parse((await exportCli(['--for', 'grok', '--include', terse.fact_id, '--json'], localCall(engine))).out);
    expect(picked.boxes[0].text).toContain('How to respond:\n- Answer in short paragraphs canaryciterse');
    expect(picked.boxes[0].text).not.toContain('canarygptsesame');
    const missing = await refusal(() => exportCli(['--for', 'grok', '--include', '999999'], localCall(engine)));
    expect(missing.code).toBe('invalid_params');

    const preview = await exportCli(['--for', 'chatgpt', '--preview'], localCall(engine));
    expect(preview.out).toContain('nothing was written');
    expect(preview.out).toContain('More about you (ChatGPT: Settings → Personalization → More about you)');
    expect(preview.out).toMatch(new RegExp(`fact ${sesame.fact_id} \\[allergy, private\\]`));
    const onlyAbout = await exportCli(['--for', 'chatgpt', '--box', 'about', '--include-private'], localCall(engine));
    expect(onlyAbout.out).toContain('canarygptsesame');
    expect(onlyAbout.out).not.toContain('canaryciterse');
    expect(onlyAbout.out).not.toContain('-----');
    const grokBox = await exportCli(['--for', 'grok', '--include-private'], localCall(engine));
    expect(grokBox.out).toBe(JSON.parse((await exportCli(['--for', 'grok', '--include-private', '--json'], localCall(engine))).out).boxes[0].text);
    expect(grokBox.err).toContain('Custom Instructions');
    const narrowed = JSON.parse((await exportCli(['--for', 'chatgpt', '--facets', 'diet', '--include-private', '--json'], localCall(engine))).out);
    expect(narrowed.boxes.flatMap((b: R) => b.fact_ids)).toHaveLength(1);
    expect(narrowed.boxes[0].text).toContain('canarycipork');
  }, 120_000);
});

describe('piped stdin is bound to its preview (R2-M)', () => {
  let engine: BrainEngine;
  let home: string;
  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    home = mkdtempSync(join(tmpdir(), 'gbrain-profile-stdin-'));
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

  const PIPED = Array.from({ length: 25 }, (_, i) => `Memory ${i} canarypiped${i}`).join('\n');

  test('an interrupted piped import resumes from its receipt with nothing piped, and no output echoes the input', async () => {
    const preview = await importCli(['--from', 'chatgpt', '--json'], localCall(engine), home, PIPED);
    const p = JSON.parse(preview.out);
    expect(p).toMatchObject({ input: 'stdin', from: 'chatgpt', format: 'chatgpt-memories', items: 25 });
    expect(p.apply_argv).toEqual(['gbrain', 'profile', 'import', '--from', 'chatgpt', '--format', 'chatgpt-memories', '--yes', '--preview', p.preview]);
    const copy = inputPath(home, p.preview);
    expect(readFileSync(copy, 'utf8')).toBe(PIPED);
    expect(existsSync(copy)).toBe(true);
    expect(statSync(copy).mode & 0o777).toBe(0o600);

    let calls = 0;
    const flaky: ImportCall = async (tool, params) => {
      if (tool === 'remember' && ++calls === 2) throw Object.assign(new Error('brain went away'), { code: 'unavailable' });
      return localCall(engine)(tool, params);
    };
    const stopped = await importCli([...p.apply_argv.slice(3), '--json'], flaky, home, null);
    expect(stopped.code).toBe(1);
    const s = JSON.parse(stopped.out);
    expect(s).toMatchObject({ complete: false, items: { inserted: 20 } });
    expect(s.resume_argv.slice(3)).toEqual(['--resume', s.receipt]);
    const receipt = readFileSync(s.receipt, 'utf8');
    expect(JSON.parse(receipt)).toMatchObject({ input: 'stdin', preset: 'chatgpt', file: copy });

    const resumed = await importCli([...s.resume_argv.slice(3), '--json'], localCall(engine), home, 'something else piped later');
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.out)).toMatchObject({ complete: true, items: { inserted: 25 } });
    const n = await engine.executeRaw<R>("SELECT COUNT(*) AS n FROM facts WHERE fact LIKE '%canarypiped%'");
    expect(Number(n[0]!.n)).toBe(25);
    for (const text of [stopped.out, stopped.err, resumed.out, resumed.err, receipt]) expect(text).not.toContain('canarypiped');
    expect(existsSync(copy)).toBe(false);
    const again = await importCli([...p.apply_argv.slice(3), '--json'], localCall(engine), home, null);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.out)).toMatchObject({ receipt: s.receipt, complete: true, items: { inserted: 25 } });
  }, 120_000);

  test('the kept copy has its credential lines blanked, and the apply still matches the preview', async () => {
    const p = JSON.parse((await importCli(['--from', 'chatgpt', '--json'], localCall(engine), home, CHATGPT_MEMORIES)).out);
    expect(p.dropped).toEqual([{ line: 5, reason: expect.stringContaining('credential-shaped') }]);
    expect(p.items).toBe(4);
    const copy = readFileSync(inputPath(home, p.preview), 'utf8');
    expect(copy).not.toContain(SAMPLE_LEAK.slice(4));
    expect(copy.split('\n')[4]).toBe('');
    expect(copy).toContain('canarygptdog');
    const applied = await importCli([...p.apply_argv.slice(3), '--json'], localCall(engine), home, null);
    expect(JSON.parse(applied.out)).toMatchObject({ complete: true, items: { inserted: 4 } });
  }, 60_000);

  test('a piped Claude export is kept with its credential values emptied; a file and a pipe of the same text preview apart', async () => {
    const json = JSON.stringify([{ content: 'Likes plums canarypipedplum' }, { content: `Deploy key ${SAMPLE_LEAK}` }], null, 2);
    const p = JSON.parse((await importCli(['--from', 'claude', '--format', 'claude-memories', '--json'], localCall(engine), home, json)).out);
    expect(p.items).toBe(1);
    expect(p.dropped[0].reason).toContain('credential-shaped');
    const copy = readFileSync(inputPath(home, p.preview), 'utf8');
    expect(copy).not.toContain(SAMPLE_LEAK.slice(4));
    expect(copy).toContain('canarypipedplum');
    const file = join(home, 'memories.json');
    writeFileSync(file, json);
    const viaFile = JSON.parse((await importCli([file, '--from', 'claude', '--format', 'claude-memories', '--json'], localCall(engine), home, null)).out);
    expect(viaFile.preview).not.toBe(p.preview);
    const applied = await importCli([...p.apply_argv.slice(3), '--json'], localCall(engine), home, null);
    expect(JSON.parse(applied.out)).toMatchObject({ complete: true, items: { inserted: 1 } });
    const elsewhere = await refusal(() => capture(() => runProfileImport(p.apply_argv.slice(3), localCall(engine), async () => ({ ...TARGET, profile: 'memory/other' }), home, [], () => null)));
    expect(elsewhere.message).toContain('copy of the piped text');
  }, 60_000);

  test('the apply refuses when the kept copy changed or is gone, and never reads stdin for it', async () => {
    const text = '- Likes figs canarypipedfig';
    const p = JSON.parse((await importCli(['-', '--json'], localCall(engine), home, text)).out);
    expect(p.apply_argv).toEqual(['gbrain', 'profile', 'import', '--format', 'muse-memory', '--yes', '--preview', p.preview]);
    writeFileSync(inputPath(home, p.preview), '- Likes dates canarypipeddate', { mode: 0o600 });
    const changed = await refusal(() => importCli(p.apply_argv.slice(3), localCall(engine), home, text));
    expect(changed.code).toBe('preview_changed');
    rmSync(inputPath(home, p.preview));
    const gone = await refusal(() => importCli(p.apply_argv.slice(3), localCall(engine), home, text));
    expect(gone.message).toContain('copy of the piped text');
  }, 60_000);

  test('with nothing piped, --from prints the copy steps and the prompt, and saves nothing', async () => {
    const out = await importCli(['--from', 'grok', '--json'], localCall(engine), home, null);
    expect(out.code).toBe(0);
    const doc = JSON.parse(out.out);
    expect(doc).toMatchObject({ from: 'grok', format: 'custom-instructions', prompt: IMPORT_PROMPTS['custom-instructions'] });
    expect(doc.steps[0]).toContain('Grok');
    const text = await importCli(['--from', 'chatgpt'], localCall(engine), home, null);
    expect(text.out.trim()).toBe(IMPORT_PROMPTS['chatgpt-memories']!);
    expect(text.err).toContain('1. Open a new chat in ChatGPT');
  }, 60_000);
});

describe('remote callers export only what they may read', () => {
  let engine: BrainEngine;
  let bare: BrainEngine;
  const tokens: Record<string, string> = {};
  const provider = (e: BrainEngine) => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), transaction: fn => e.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const remote = (e: BrainEngine, who: string): ImportCall => async (tool, params) => {
    const out = await dispatchToolCall(e, tool, params, { remote: true, transport: 'http', sourceId: 'default',
      auth: await provider(e).verifyAccessToken(tokens[who]!) as unknown as AuthInfo });
    const text = out.content.map(c => c.text).join('\n');
    if (out.isError) throw Object.assign(new Error(text), { code: /"code"\s*:\s*"([a-z_]+)"/.exec(text)?.[1] ?? 'error' });
    return JSON.parse(out.content[0]!.text) as R;
  };
  const token = async (e: BrainEngine, name: string, member?: string) => {
    const c = await provider(e).registerClientManual('p2-' + name + '-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], 'default');
    if (member) await bindCredential(e, { kind: 'client', id: c.clientId }, { member });
    tokens[name] = (await provider(e).exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
  };

  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    bare = new PGLiteEngine(); await bare.connect({ engine: 'pglite' } as never); await bare.initSchema();
    __resetPrivateVisibilityCacheForTests();
    for (const id of ['alice-example', 'owner-example']) await addMember(engine, id);
    await setOwner(engine, 'owner-example');
    await token(engine, 'alice', 'alice-example');
    await token(bare, 'unbound');
    await localCall(engine)('remember', { fact: 'Owner answers tersely canaryownerinstr', facet: 'instruction', visibility: 'world', provenance: 'told me' });
    await remote(engine, 'alice')('remember', { fact: 'Keep replies warm canaryaliceinstr', facet: 'instruction', provenance: 'told me' });
    await localCall(bare)('remember', { fact: 'Eats vegetarian canarybareworld', facet: 'diet', visibility: 'world', provenance: 'told me' });
    await localCall(bare)('remember', { fact: 'Allergic to sesame canarybareprivate', facet: 'allergy', provenance: 'told me' });
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await bare.disconnect(); });

  test('a member exports its own instructions for Grok and none of the owner\'s', async () => {
    const doc = JSON.parse((await exportCli(['--for', 'grok', '--include-private', '--json'], remote(engine, 'alice'))).out);
    expect(doc.profile).toBe('memory/members/alice-example');
    expect(doc.boxes[0].text).toContain('canaryaliceinstr');
    expect(doc.boxes[0].text).not.toContain('canaryownerinstr');
  }, 60_000);

  test('an unbound remote credential exports world facts only, and the private ones it cannot read are counted, not exported', async () => {
    const out = await exportCli(['--for', 'chatgpt', '--include-private', '--json'], remote(bare, 'unbound'));
    const doc = JSON.parse(out.out);
    expect(doc.boxes[0].text).toContain('canarybareworld');
    expect(JSON.stringify(doc)).not.toContain('canarybareprivate');
    expect(doc.withheld).toBe(1);
    expect(out.err).toContain('cannot read were not exported');
  }, 60_000);
});

describe('the real CLI with piped and absent stdin', () => {
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-profile-gpt-cli-'));
    const init = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home });
    if (init.exitCode !== 0) throw new Error(`init failed: ${init.stdout}\n${init.stderr}`);
  }, 180_000);
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('a piped preview prints an apply that works with stdin gone; nothing piped prints the steps, exit 0', async () => {
    const steps = await runCli(['profile', 'import', '--from', 'chatgpt', '--json'], { home });
    expect(steps.exitCode).toBe(0);
    expect(JSON.parse(steps.stdout)).toMatchObject({ from: 'chatgpt', format: 'chatgpt-memories', prompt: IMPORT_PROMPTS['chatgpt-memories'] });
    const preview = await runCli(['profile', 'import', '--from', 'chatgpt', '--json'], { home, stdin: 'Is vegetarian canaryclipiped\nAllergic to kiwi canaryclipiped\n' });
    expect(preview.exitCode).toBe(0);
    const p = JSON.parse(preview.stdout);
    expect(p).toMatchObject({ input: 'stdin', items: 2 });
    const applied = await runCli([...p.apply_argv.slice(1), '--json'], { home });
    expect(applied.exitCode).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ complete: true, items: { inserted: 2 } });
    expect(applied.stdout + applied.stderr).not.toContain('canaryclipiped');
    expect(existsSync(inputPath(join(home, '.gbrain'), p.preview))).toBe(false);
    const exported = await runCli(['profile', 'export', '--for', 'grok', '--include-private', '--json'], { home });
    expect(exported.exitCode).toBe(0);
    expect(JSON.parse(exported.stdout).boxes[0].text).toContain('Allergic to kiwi canaryclipiped');
  }, 240_000);

  test('an open stdin pipe nobody writes to prints the steps instead of hanging', async () => {
    const t0 = Date.now();
    const steps = await runCli(['profile', 'import', '--from', 'chatgpt', '--json'], { home, stdin: null, timeoutMs: 20_000 });
    expect(steps.exitCode).toBe(0);
    expect(JSON.parse(steps.stdout)).toMatchObject({ from: 'chatgpt', format: 'chatgpt-memories' });
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 60_000);
});
