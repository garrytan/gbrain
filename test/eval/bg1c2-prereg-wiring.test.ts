/**
 * BG1-C2 preregistration, disjoint sealed custody namespace (bg1-101..bg1-166), cell/reread/launch wiring,
 * confirm/pilot scoring across 4 readers (1 live Opus + 3 frozen-context rereads), and R138 blind 3-family
 * model-panel calibration. Strictly keyless and offline: every subprocess blanks provider keys, and HTTP tests
 * hit only an ephemeral loopback server.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BG1_CUSTODY_MARKER, PUBLIC_PHRASING } from '../../eval/generators/changing-facts-gen.ts';
import { bg1c2WorldIdOf, worldIdOf } from '../../eval/custody/bg1/render.ts';
import {
  CONFIRM_COMPARISONS, CONFIRM_LOOK_N, CONFIRM_N, CONFIRM_PILOT_QUESTIONS, CONFIRM_PILOT_WORLD,
  CONFIRM2_CONVERSATIONS, CONFIRM2_GATING_JUDGES, CONFIRM2_LIVE_READERS, CONFIRM2_MANIFEST_REL, CONFIRM2_NEON,
  CONFIRM2_PANEL_EXCLUDE_FAMILIES, CONFIRM2_PANEL_MIN_DRAWN, CONFIRM2_PANEL_SCHEMA, CONFIRM2_PLANNED_EFFECTS,
  CONFIRM2_READERS, CONFIRM2_REREAD_READERS, CONFIRM2_SYSTEM_ARMS, CONFIRM2_TABLE_READERS,
  confirmKeptProblems, confirmLook, confirmOutcome,
} from '../../eval/runner/bg1/confirm.ts';
import { bg1LaunchProblems } from '../../eval/runner/bg1/launch.ts';
import {
  assertSealedOutSafe, BG1_PANEL_TASK, defaultReadersForJudge, drawBg1Items, loadExternalVoter,
  main as panelMain, requiredExcludeFamiliesForJudge, verifyPaidSourceReceipts, verifyRegisteredVoters,
} from '../../eval/runner/bg1/panel-check.ts';
import {
  BG1_CONVERSATIONS, BG1_STRATA, BG1C_CONVERSATIONS, BG1C2_CAMPAIGN, BG1C2_CONVERSATIONS, BG1C2_DATASET,
  BG1C2_FIRST_SLOT, BG1C2_LAST_SLOT, BG1C2_N_FINAL, type Bg1Stratum,
} from '../../eval/runner/bg1/types.ts';
import {
  analyzeConfirm, bg1c2PanelProblems, confirmPilot, loadInput, lookConfirm, main as verdictMain,
  type WorldPlan,
} from '../../eval/runner/bg1/verdict.ts';
import {
  BG1C2_MANIFEST, BG1C2_SET, loadBg1c2, verifyBg1Custody, type Bg1Manifest, type MemoryQuestion,
} from '../../eval/runner/memory-qa/corpus.ts';
import { instrumentFor } from '../../eval/runner/memory-qa/instruments.ts';
import { answerId } from '../../eval/runner/memory-qa/records.ts';
import { loadManifest } from '../../eval/runner/prereg.ts';
import { checkEntry, checkModels, type PracticeEntry } from '../../eval/runner/prereg-practices.ts';
import { bg1CampaignManifest, frontierInstrumentId, loadCellManifest, runConfigText } from '../../eval/runner/q1/cell.ts';
import { OPUS, PARTICLE } from '../../eval/runner/q1/cells/bg1.ts';
import { BG1C_SOL } from '../../eval/runner/q1/cells/bg1c.ts';
import { BG1C_CAMPAIGN } from '../../eval/runner/memory-qa/bg1-names.ts';
import {
  BG1C2_ALL_READERS, BG1C2_GBRAIN_BUILD, BG1C2_PREREGISTRATION, BG1C2_READERS, BG1C2_REREAD_READERS,
  bg1c2ManifestText, bg1c2RereadPlans, buildBG1C2Manifest,
} from '../../eval/runner/q1/cells/bg1c2.ts';
import {
  ALL_SETS, BG1C2_JUDGE_BY_READER, BG1C2_SETS, bg1c2JudgeOf, definitionProblems, isBg1Benchmark,
  PER_READER_JUDGE_SETTINGS, type CellDefinition,
} from '../../eval/runner/q1/cells/definitions.ts';
import { rereadCellId, rereadKeys, rereadRouteCaps } from '../../eval/runner/q1/reread-cell.ts';
import { familyOf, PANEL_DISCLOSURE, panelFor, panelPrompt } from '../../eval/runner/stats/panel.ts';

const REPO = resolve(import.meta.dir, '../..');
const KINDS = new Set((JSON.parse(readFileSync(join(REPO, 'eval/systems/kinds.json'), 'utf8')) as { kinds: Array<{ id: string }> }).kinds.map(k => k.id));
const MINT = join(REPO, 'eval/custody/bg1/mint.sh');
const VALIDATE = join(REPO, 'eval/custody/bg1/validate.ts');
const FILL = join(REPO, 'eval/custody/bg1/fill-manifest.ts');
const SUPPLY = join(REPO, 'eval/custody/bg1/supply.ts');
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');

const roots: string[] = [];
const scratch = (name: string) => { const d = mkdtempSync(join(tmpdir(), `bg1c2-test-${name}-`)); roots.push(d); return d; };
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

function runBlanked(cmd: string, args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      GEMINI_API_KEY: '',
      PARTICLE_API_KEY: '',
      BG1_GEMINI_API_KEY: '',
      VOYAGE_API_KEY: '',
      EXA_API_KEY: '',
      ...extraEnv,
    },
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

// ─── 1. Preregistration, registry, and R79 hygiene ───────────────────

describe('BG1-C2 preregistration and registry', () => {
  test('preregistration registry validates cleanly and pins gbrain v0.60.809.0', () => {
    const entries = loadManifest(REPO);
    const entry = entries.find(e => e.id === '2026-12-06-bg1-c2-v060809') as PracticeEntry | undefined;
    expect(entry).toBeDefined();
    expect(checkEntry(entry!, REPO)).toEqual([]);
    expect(checkModels(entry!)).toEqual([]);
    expect(entry!.preregistration).toBe(BG1C2_PREREGISTRATION);
    expect(entry!.paid_tier).toBe('over-500');
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { dependencies?: { gbrain?: string } };
    expect(pkg.dependencies?.gbrain).toContain(BG1C2_GBRAIN_BUILD.commit);
    const chosenModels = ((entry!.models ?? []) as Array<{ model: string; role?: string }>).filter(m => m.role !== 'system-internal').map(m => m.model);
    for (const m of chosenModels) expect(m).not.toMatch(/gpt-4o|gpt-5\.4-mini/);
    for (const req of ['anthropic:claude-opus-5-5', 'particle:particle-1', 'openai:gpt-6.2-sol', 'gemini:gemini-4-neon', 'openai:gpt-6.2-astra', 'gemini:gemini-4-carbon', 'xai:grok-4.7']) {
      expect(chosenModels).toContain(req);
    }
  });

  const BG1C2_REGISTRY = 'docs/benchmarks/preregistrations.d/bg1-c2-v060809.json';
  const BG1C2_CHANGELOG_FRAGMENT = 'changelog.d/bg1-c2-v060809-preregistration.md';

  function readBg1c2ChangelogText(repoRoot: string): string {
    const fragmentPath = join(repoRoot, BG1C2_CHANGELOG_FRAGMENT);
    if (existsSync(fragmentPath)) return readFileSync(fragmentPath, 'utf8');
    const changelogPath = join(repoRoot, 'CHANGELOG.md');
    if (existsSync(changelogPath)) {
      const sections = readFileSync(changelogPath, 'utf8').split(/^(?=#{2,3}\s)/m);
      const folded =
        sections.find(s => /^###\s+Preregister BG1-C2\b/.test(s) && s.includes(BG1C2_PREREGISTRATION))
        ?? sections.findLast(s => s.includes(BG1C2_PREREGISTRATION) && s.includes(BG1C2_REGISTRY));
      if (folded) return folded;
    }
    throw new Error(`BG1-C2 changelog entry not found in ${BG1C2_CHANGELOG_FRAGMENT} or CHANGELOG.md`);
  }

  function assertNoSpend(text: string) {
    expect(text).not.toMatch(/\$\s*\d/);
    expect(text).not.toMatch(/\b\d[\d,]*(?:\.\d+)?\s*(?:USD|dollars)\b/i);
  }

  test('public preregistration doc, registry fragment, and changelog fragment (or folded CHANGELOG.md entry) contain zero dollar totals or caps (R79)', () => {
    for (const rel of [BG1C2_PREREGISTRATION, BG1C2_REGISTRY]) {
      assertNoSpend(readFileSync(join(REPO, rel), 'utf8'));
    }
    assertNoSpend(readBg1c2ChangelogText(REPO));
  });

  test('changelog R79 lookup falls back to folded CHANGELOG.md entry once fragment is released', () => {
    const entryText = readBg1c2ChangelogText(REPO);
    const dir = scratch('changelog-fallback');
    writeFileSync(
      join(dir, 'CHANGELOG.md'),
      [
        '# Changelog',
        '',
        '## [0.10.295] - 2026-12-10',
        '',
        '### Publish BG1-C2 results',
        '',
        `- Results for [${BG1C2_PREREGISTRATION}](${BG1C2_PREREGISTRATION}) at $0.45 per correct answer.`,
        '',
        '## [0.10.292] - 2026-12-06',
        '',
        entryText.trim(),
        '',
        '## [0.10.291] - 2026-12-05',
        '',
        '- Prior release cost per correct ($0.42 vs $1.19).',
        '',
      ].join('\n'),
    );
    const folded = readBg1c2ChangelogText(dir);
    expect(folded).toContain(BG1C2_PREREGISTRATION);
    expect(folded).toContain(BG1C2_REGISTRY);
    expect(folded).not.toContain('$0.45');
    expect(folded).not.toContain('$0.42');
    assertNoSpend(folded);

    const reheadedDir = scratch('changelog-reheaded');
    writeFileSync(
      join(reheadedDir, 'CHANGELOG.md'),
      [
        '# Changelog',
        '',
        '## [0.10.292] - 2026-12-06',
        '',
        '### Added',
        '',
        `- Adds ${BG1C2_PREREGISTRATION} and ${BG1C2_REGISTRY}.`,
        '',
      ].join('\n'),
    );
    const reheaded = readBg1c2ChangelogText(reheadedDir);
    expect(reheaded).toContain(BG1C2_PREREGISTRATION);
    assertNoSpend(reheaded);

    mkdirSync(join(dir, 'changelog.d'), { recursive: true });
    writeFileSync(join(dir, BG1C2_CHANGELOG_FRAGMENT), '### Preregister BG1-C2\n\n- Fragment preferred when present.\n');
    expect(readBg1c2ChangelogText(dir)).toContain('Fragment preferred when present.');

    const emptyDir = scratch('changelog-missing');
    writeFileSync(join(emptyDir, 'CHANGELOG.md'), '# Changelog\n\n## [0.10.291] - 2026-12-05\n\n- Unrelated.\n');
    expect(() => readBg1c2ChangelogText(emptyDir)).toThrow('BG1-C2 changelog entry not found');
  });
});

// ─── 2. Disjoint sealed slot namespace and custody pipeline ──────────

describe('BG1-C2 disjoint slot namespace (bg1-101..bg1-166) and keyless custody', () => {
  test('slot ranges for BG1, BG1-C, and BG1-C2 are strictly disjoint', () => {
    expect([BG1C2_FIRST_SLOT, BG1C2_LAST_SLOT, BG1C2_N_FINAL]).toEqual([101, 166, 40]);
    expect(BG1C2_CONVERSATIONS).toHaveLength(66);
    expect(BG1C2_CONVERSATIONS[0]).toBe('bg1-101');
    expect(BG1C2_CONVERSATIONS.at(-1)).toBe('bg1-166');
    const prior = new Set([...BG1_CONVERSATIONS, ...BG1C_CONVERSATIONS]);
    for (const id of BG1C2_CONVERSATIONS) expect(prior.has(id)).toBe(false);
    expect([1, 30, 31, 96].map(worldIdOf)).toEqual(['bg1-001', 'bg1-030', 'bg1-031', 'bg1-096']);
    expect(() => worldIdOf(101)).toThrow('--slot must be a whole number from 1 to 96');
    expect([101, 140, 166].map(bg1c2WorldIdOf)).toEqual(['bg1-101', 'bg1-140', 'bg1-166']);
    for (const bad of [0, 1, 96, 100, 167, 101.5]) expect(() => bg1c2WorldIdOf(bad)).toThrow('--slot must be a whole number from 101 to 166');
  });

  test('committed bg1c2 manifest template and split are unfilled and distinct from BG1-C', () => {
    const manifest = JSON.parse(readFileSync(join(REPO, BG1C2_MANIFEST), 'utf8')) as Bg1Manifest;
    expect(manifest.status).toBe('unfilled');
    expect(manifest.dataset).toBe(BG1C2_DATASET);
    expect(manifest.files).toEqual([]);
    expect(manifest.filled_at).toBeNull();
    const split = JSON.parse(readFileSync(join(REPO, 'eval/decisions/splits/bg1c2.json'), 'utf8')) as { sealed: string[]; benchmark: string };
    expect(split.benchmark).toBe('bg1c2');
    expect(split.sealed).toEqual([...BG1C2_CONVERSATIONS]);
  });

  test('mint.sh --bg1c2 refuses cross-set slots and runs fake mint + validate + fill-manifest + supply + loadBg1c2 cleanly', () => {
    const dir = scratch('custody');
    const seed = join(dir, 'test.bg1-seed');
    const phrasing = join(dir, 'test.bg1-phrasing.json');
    writeFileSync(seed, ['bg1', 'seed', 'v1'].join('-') + ':' + sha('bg1c2-test-seed') + '\n');
    writeFileSync(phrasing, JSON.stringify({ ...PUBLIC_PHRASING, custody: BG1_CUSTODY_MARKER }));
    chmodSync(seed, 0o600);
    chmodSync(phrasing, 0o600);
    const badOut = join(dir, 'bad-custody');
    const bad1 = runBlanked('bash', [MINT, '--out', badOut, '--seed-file', seed, '--phrasing', phrasing, '--bg1c2', '--fake', '--start', '96', '--count', '2']);
    expect(bad1.code).toBe(2);
    expect(bad1.err).toContain('101');
    const bad2 = runBlanked('bash', [MINT, '--out', badOut, '--seed-file', seed, '--phrasing', phrasing, '--bg1c', '--bg1c2', '--fake']);
    expect(bad2.code).toBe(2);
    expect(bad2.err).toContain('name different sealed sets');
    const bad3 = runBlanked('bash', [MINT, '--out', badOut, '--seed-file', seed, '--phrasing', phrasing, '--fake', '--start', '101', '--count', '1']);
    expect(bad3.code).toBe(2);
    expect(bad3.err).toContain('--bg1c2');
    expect(existsSync(badOut)).toBe(false);

    const custodyRoot = join(dir, 'bg1-custody-c2');
    const mintRes = runBlanked('bash', [
      MINT, '--out', custodyRoot, '--seed-file', seed, '--phrasing', phrasing,
      '--bg1c2', '--fake', '--target-tokens', '30000', '--tolerance', '0.25',
      '--start', '101', '--count', '5',
    ]);
    expect(mintRes.code).toBe(0);
    const reportPath = join(dir, 'bg1c2-validation.json');
    const valRes = runBlanked('bun', [
      VALIDATE, '--bg1c2', '--set', join(custodyRoot, 'set'), '--seed-file', seed, '--phrasing', phrasing,
      '--report', reportPath, '--target-tokens', '30000', '--tolerance', '0.25', '--fake',
    ]);
    expect(valRes.code).toBe(0);
    // fill-manifest --bg1c2 refuses a partial (<40 kept) report
    const shortFill = runBlanked('bun', [
      FILL, '--bg1c2', '--root', join(custodyRoot, 'set'), '--report', reportPath,
      '--target-tokens', '30000', '--tolerance', '0.25', '--fake',
    ]);
    expect(shortFill.code).toBe(2);
    expect(shortFill.err).toContain('a BG1-C2 fill needs the report\'s n_final to be 40');
    // supply.ts --bg1c2 passes on the first 5 minted slots (bg1-101..bg1-105)
    const supRes = runBlanked('bun', [SUPPLY, '--bg1c2', '--out', custodyRoot]);
    expect(supRes.code).toBe(0);
    // Construct a filled drill manifest pinning the 5 fake-minted worlds (for loader/custody verification)
    const files = ['bg1-101', 'bg1-102', 'bg1-103', 'bg1-104', 'bg1-105'].flatMap(id =>
      ['world.json', 'questions.json'].map(f => {
        const p = `worlds/${id}/${f}`;
        return { path: p, sha256: sha(readFileSync(join(custodyRoot, 'set', p))) };
      }),
    );
    const template = JSON.parse(readFileSync(join(REPO, BG1C2_MANIFEST), 'utf8')) as Bg1Manifest;
    const filledPath = join(custodyRoot, 'set', 'bg1c2-manifest.filled.json');
    writeFileSync(filledPath, JSON.stringify({ ...template, status: 'filled', files, kept: ['bg1-101', 'bg1-102', 'bg1-103', 'bg1-104', 'bg1-105'], filled_at: '2026-12-06T00:00:00.000Z', drill: true }, null, 2));
    const prevSrc = process.env.GBRAIN_EVALS_BG1C2_SOURCE;
    const prevMan = process.env.GBRAIN_EVALS_BG1C2_MANIFEST;
    process.env.GBRAIN_EVALS_BG1C2_SOURCE = join(custodyRoot, 'set');
    process.env.GBRAIN_EVALS_BG1C2_MANIFEST = filledPath;
    let corpus;
    try {
      expect(verifyBg1Custody(() => {}, BG1C2_SET, { keyless: true })).toBe(10);
      corpus = loadBg1c2(
        { log: join(dir, 'custody-access.jsonl'), decisionId: 'bg1c2-drill', purpose: 'keyless-test' },
        { only: new Set(['bg1-101']), keyless: true, worldEnd: '2026-12-06' },
      );
    } finally {
      if (prevSrc === undefined) delete process.env.GBRAIN_EVALS_BG1C2_SOURCE;
      else process.env.GBRAIN_EVALS_BG1C2_SOURCE = prevSrc;
      if (prevMan === undefined) delete process.env.GBRAIN_EVALS_BG1C2_MANIFEST;
      else process.env.GBRAIN_EVALS_BG1C2_MANIFEST = prevMan;
    }
    expect(corpus.questions).toHaveLength(64);
    expect(corpus.questions.every(q => q.conversation === 'bg1-101')).toBe(true);
  }, 60_000);
});

// ─── 3. Cell manifest, reread plans, keys, caps, and launch gate ─────

describe('BG1-C2 cell definitions, reread wiring, and launch gate', () => {
  const m = buildBG1C2Manifest();

  test('buildBG1C2Manifest builds 3 counted cells, 3 smoke cells, and 27 reread plans with valid definitions', () => {
    expect(m.campaign_id).toBe(BG1C2_CAMPAIGN);
    expect(m.gbrain_build).toEqual(BG1C2_GBRAIN_BUILD);
    expect(m.cells).toHaveLength(3);
    expect(m.smoke_cells).toHaveLength(3);
    expect(m.reread_plans).toHaveLength(27);
    expect(m.halves.first).toHaveLength(12);
    expect(m.halves.second).toHaveLength(12);
    expect(ALL_SETS.BG1C2).toBe(BG1C2_SETS.BG1C2);
    expect(ALL_SETS['BG1C2-dev1']).toBe(BG1C2_SETS['BG1C2-dev1']);
    expect(isBg1Benchmark('bg1c2')).toBe(true);
    expect(loadCellManifest('bg1c2').cells.map(c => c.id)).toEqual(m.cells.map(c => c.id));
    for (const c of [...m.cells, ...m.smoke_cells]) {
      expect(definitionProblems(c, KINDS)).toEqual([]);
      expect(c.descriptive_view).toBe(false);
      expect(c.arms[0].readers).toEqual([...BG1C2_READERS]);
      expect(c.arms[0].mode).toBe('packed');
      expect(c.arms[0].budget).toBe(8000);
    }
    const gb = m.cells.find(c => c.system === 'gbrain-defaults')!;
    expect(gb.launch?.env).toMatchObject({ GBRAIN_F6: '1', GBRAIN_SHA: BG1C2_GBRAIN_BUILD.commit });
    // Deterministic manifest hash pin: detects unintended drift in leases, commands, or cell definitions.
    expect(sha(bg1c2ManifestText(m))).toBe('d642a339cbab0e4538e2ef8f0104ad9e39cd6db9d8bb6f53b035f4cd86dc6ee9');
  });

  test('cross-family gating judge map, BG1_GEMINI_API_KEY enforcement, and route caps', () => {
    expect(BG1C2_ALL_READERS).toEqual([OPUS, PARTICLE, BG1C_SOL, CONFIRM2_NEON]);
    expect(CONFIRM2_TABLE_READERS).toEqual([OPUS, PARTICLE, BG1C_SOL, CONFIRM2_NEON]);
    expect(BG1C2_JUDGE_BY_READER).toEqual({
      [OPUS]: 'openai:gpt-6.2-astra',
      [PARTICLE]: 'openai:gpt-6.2-astra',
      [BG1C_SOL]: OPUS,
      [CONFIRM2_NEON]: 'openai:gpt-6.2-astra',
    });
    for (const r of BG1C2_ALL_READERS) expect(familyOf(bg1c2JudgeOf(r))).not.toBe(familyOf(r));
    const cell = m.cells[0]!;
    const bg1cCell = loadCellManifest('bg1c').cells[0]!;
    const fakeEnv = { GEMINI_API_KEY: 'shell-key-never-used', BG1_GEMINI_API_KEY: 'bg1-custody-key', OPENAI_API_KEY: 'test-oai', ANTHROPIC_API_KEY: 'test-ant', PARTICLE_API_KEY: 'test-par' };
    expect(rereadKeys(cell, false, fakeEnv, PARTICLE).GEMINI_API_KEY).toBeUndefined();
    expect(rereadKeys(cell, false, fakeEnv, BG1C_SOL).GEMINI_API_KEY).toBeUndefined();
    // BG1-C2 gemini reader strictly uses BG1_GEMINI_API_KEY (never shell GEMINI_API_KEY) and fails closed if unset
    expect(rereadKeys(cell, false, fakeEnv, CONFIRM2_NEON).GEMINI_API_KEY).toBe('bg1-custody-key');
    expect(() => rereadKeys(cell, false, { GEMINI_API_KEY: 'shell-only' }, CONFIRM2_NEON)).toThrow('BG1_GEMINI_API_KEY');
    // BG1-C never passes Gemini key even if given a gemini: reader
    expect(rereadKeys(bg1cCell, false, fakeEnv, CONFIRM2_NEON).GEMINI_API_KEY).toBeUndefined();
    expect(rereadKeys(cell, true, fakeEnv, CONFIRM2_NEON).GEMINI_API_KEY).toBe('keyless-not-a-provider-key');
    const capsSol = rereadRouteCaps({ arm: cell.arms[0]!, gating: null, reader: BG1C_SOL });
    expect(capsSol[`judge@${OPUS}`]).toBe(PER_READER_JUDGE_SETTINGS.max_tokens);
    const capsNeon = rereadRouteCaps({ arm: cell.arms[0]!, gating: null, reader: CONFIRM2_NEON });
    expect(capsNeon['judge@openai:gpt-6.2-astra']).toBe(PER_READER_JUDGE_SETTINGS.max_tokens);
  });

  test('bg1CampaignManifest and bg1LaunchProblems accept BG1-C2 and reject mixing with BG1-C', () => {
    const prevEnd = process.env.GBRAIN_EVALS_BG1_WORLD_END;
    process.env.GBRAIN_EVALS_BG1_WORLD_END = '2026-12-06';
    try {
      const camp = bg1CampaignManifest(m, {
        smoke: false,
        units: { campaign_id: BG1C2_CAMPAIGN, paid_window: 'bg1c2-unit-win', cap_usd: 2000, units: [`${m.cells[0]!.id}.c0`] },
      });
      expect(bg1LaunchProblems(camp)).toEqual([]);
      const bg1cM = loadCellManifest('bg1c');
      const bg1cCamp = bg1CampaignManifest(bg1cM, {
        smoke: false,
        units: { campaign_id: BG1C_CAMPAIGN, paid_window: 'bg1c-unit-win', cap_usd: 2000, units: [`${bg1cM.cells[0]!.id}.c0`] },
      });
      const mixed = { ...camp, cells: [...camp.cells, bg1cCamp.cells[0]!] };
      expect(bg1LaunchProblems(mixed).length).toBeGreaterThan(0);
    } finally {
      if (prevEnd === undefined) delete process.env.GBRAIN_EVALS_BG1_WORLD_END;
      else process.env.GBRAIN_EVALS_BG1_WORLD_END = prevEnd;
    }
  });
});

// ─── 4. BG1-C2 confirm verdict, Half-1 look, and pilot ───────────────

function makeQuestions(worlds: readonly string[]): MemoryQuestion[] {
  const out: MemoryQuestion[] = [];
  for (const w of worlds) {
    for (let i = 0; i < 64; i++) {
      const stratum = BG1_STRATA[i % 8] as Bg1Stratum;
      out.push({
        id: `${w}-q${String(i + 1).padStart(2, '0')}`,
        conversation: w,
        question: `Question ${i + 1} in ${w}?`,
        answer: `gold-${i}`,
        category: stratum,
        gold: [],
        abstention: false,
        bg1: {
          stratum,
          family: stratum.startsWith('s6') || stratum.startsWith('s7') || stratum.startsWith('s8') ? 'secondary' : 'primary',
          form: 'exact',
          slot: `e0.s${i % 4}`,
          gold_values: [`gold-${i}`],
          stale_values: [`stale-${i}`],
          decoy_values: [],
          ordered: stratum === 's8_history',
        },
      });
    }
  }
  return out;
}

function writeSyntheticUnit(
  root: string,
  def: CellDefinition,
  questions: readonly MemoryQuestion[],
  dataset: Record<string, unknown>,
  scoreFor: (system: string, reader: string, q: MemoryQuestion) => number,
  opts: { keylessReread?: boolean; skipRereadReader?: string; half?: 1 | 2 | null } = {},
) {
  const arm = def.arms[0]!;
  const instrument = instrumentFor(def.canonical_instrument);
  const configText = runConfigText(def, arm, { instrument, dataset: dataset as never, scheduledSha: sha('sched'), limit: null });
  const configSha = sha(configText);
  const worlds = [...new Set(questions.map(q => q.conversation))];
  const cellDir = join(root, 'cells', arm.cell_id);
  const runDir = join(root, 'runs', def.id);
  mkdirSync(cellDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(cellDir, 'run-config.json'), configText);
  const rowsLines: string[] = [];
  const ctxLines: string[] = [];
  const liveAnsLines: string[] = [];
  const liveJudgLines: string[] = [];
  const meterLines: string[] = [];
  const ctxShaByQ = new Map<string, string>();
  for (const q of questions) {
    const prompt = `Evidence:\n${q.answer}\n\nQuestion: ${q.question}`;
    const cSha = sha(`${def.id}|${q.id}`);
    ctxShaByQ.set(q.id, cSha);
    rowsLines.push(JSON.stringify({ id: q.id, conversation: q.conversation, fill_rate: 1.0 }));
    ctxLines.push(JSON.stringify({ meta: { context_sha256: cSha }, prompt }));
    const aId = answerId(arm.cell_id, q.id, OPUS, 0);
    const sc = scoreFor(def.system, OPUS, q);
    liveAnsLines.push(JSON.stringify({
      answer_id: aId, cell_id: arm.cell_id, realization_id: `real|${q.conversation}`, question_id: q.id, conversation: q.conversation,
      system: def.system, arm: arm.id, reader: OPUS, replicate: 0, effort: 'medium', context_sha256: cSha,
      text: sc >= 1 ? q.answer : 'wrong', provider_input_tokens: 1200, latency_ms: 150, outcome: 'scored',
      usage: { input: 1200, output: 20, cache_read: 0, cache_write: 0 },
    }));
    const j = bg1c2JudgeOf(OPUS);
    liveJudgLines.push(JSON.stringify({
      answer_id: aId, instrument_id: frontierInstrumentId(instrument.id, j), instrument_sha256: instrument.sha256,
      judge: j, judge_replicate: 0, temperature: 0, score: sc, parse_ok: true, raw_sha256: sha(JSON.stringify([`{"correct":${sc}}`])),
      view: 'gating', outcome: 'scored', settings: PER_READER_JUDGE_SETTINGS, judge_versions: ['gpt-6.2-astra-2026-12'],
    }));
    meterLines.push(JSON.stringify({ phase: 'reader', key: `read:${aId.slice(0, 16)}`, usd: 0.05 }));
  }
  writeFileSync(join(cellDir, 'rows.ndjson'), rowsLines.join('\n') + '\n');
  writeFileSync(join(runDir, 'contexts.ndjson'), ctxLines.join('\n') + '\n');
  writeFileSync(join(cellDir, 'answers.ndjson'), liveAnsLines.join('\n') + '\n');
  writeFileSync(join(cellDir, 'judgments.ndjson'), liveJudgLines.join('\n') + '\n');
  writeFileSync(join(runDir, 'meters.ndjson'), meterLines.join('\n') + '\n');
  writeFileSync(join(cellDir, 'receipt.json'), JSON.stringify({
    schema: 'gbrain-evals/q1-cell-receipt/v1',
    cell_id: arm.cell_id,
    run_cell: def.id,
    benchmark: def.benchmark,
    block: def.block,
    system: { kind: def.system, configuration: def.configuration },
    upstream: { keyless: opts.keylessReread ? true : false, paid_window: opts.keylessReread ? null : 'test-win' },
    config_sha256: configSha,
    run_status: 'complete',
    instrument: { id: instrument.id, sha256: instrument.sha256 },
    realizations: worlds.map(w => ({ conversation: w })),
    ingest: { wall_ms: { total: 600_000 * worlds.length } },
    spend: { total_usd: 2.0 * worlds.length, usd: { ingest: 1.0 * worlds.length, retrieval: 0.2 * worlds.length, background_tail: 0 } },
  }, null, 2));

  // Write the 3 frozen-context re-reads (particle-1, gpt-6.2-sol, gemini-4-neon)
  const plans = def.kept_units ? bg1c2RereadPlans([def]) : [];
  for (const reader of BG1C2_REREAD_READERS) {
    if (opts.skipRereadReader === reader) continue;
    const plan = def.kept_units ? plans.find(p => p.reader === reader && p.half === (opts.half ?? 1))! : null;
    const rrId = plan ? plan.id : rereadCellId(arm.cell_id, reader);
    const rrDir = join(root, 'cells', rrId);
    mkdirSync(rrDir, { recursive: true });
    const ansLines: string[] = [];
    const judgLines: string[] = [];
    const j = bg1c2JudgeOf(reader);
    for (const q of questions) {
      const cSha = ctxShaByQ.get(q.id)!;
      const aId = answerId(rrId, q.id, reader, 0);
      const sc = scoreFor(def.system, reader, q);
      ansLines.push(JSON.stringify({
        answer_id: aId, cell_id: rrId, realization_id: `real|${q.conversation}`, question_id: q.id, conversation: q.conversation,
        system: def.system, arm: arm.id, reader, replicate: 0, effort: 'medium', context_sha256: cSha,
        text: sc >= 1 ? q.answer : 'wrong', provider_input_tokens: 1200, latency_ms: 150, outcome: 'scored',
        usage: { input: 1200, output: 20, cache_read: 0, cache_write: 0 },
      }));
      judgLines.push(JSON.stringify({
        answer_id: aId, instrument_id: frontierInstrumentId(instrument.id, j), instrument_sha256: instrument.sha256,
        judge: j, judge_replicate: 0, temperature: 0, score: sc, parse_ok: true, raw_sha256: sha(JSON.stringify([`{"correct":${sc}}`])),
        view: 'gating', outcome: 'scored', settings: PER_READER_JUDGE_SETTINGS, judge_versions: [`${j.split(':')[1]}-2026-12`],
      }));
    }
    writeFileSync(join(rrDir, 'answers.ndjson'), ansLines.join('\n') + '\n');
    writeFileSync(join(rrDir, 'judgments.ndjson'), judgLines.join('\n') + '\n');
    writeFileSync(join(rrDir, 'receipt.json'), JSON.stringify({
      schema: 'gbrain-evals/q1-reread-receipt/v1',
      cell_id: rrId,
      benchmark: def.benchmark,
      block: def.block,
      system: { kind: def.system, configuration: def.configuration },
      reader,
      keyless: opts.keylessReread ? true : false,
      run_status: 'complete',
      dataset,
      source: { cell_id: arm.cell_id, system: def.system, config_sha256s: [configSha] },
      ...(plan ? { half: { plan: plan.id, half: plan.half, units: plan.units } } : {}),
      instrument: { id: instrument.id, sha256: instrument.sha256 },
      spend: { reader_usd: 0.4 * worlds.length, judge_usd: 0.2 * worlds.length },
    }, null, 2));
  }
}

describe('BG1-C2 confirm verdict, Half-1 look, and pilot', () => {
  const m = buildBG1C2Manifest();
  const kept40 = CONFIRM2_CONVERSATIONS.slice(0, CONFIRM_N);
  const manifestObj = { status: 'filled', dataset: BG1C2_DATASET, files: [], kept: kept40, n_final: CONFIRM_N };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2));
  const manifestSha = sha(manifestBytes);
  const dataset = { revision: 'filled', files: [{ path: CONFIRM2_MANIFEST_REL, sha256: manifestSha }] };
  const qs40 = makeQuestions(kept40);
  const plans40 = new Map<string, WorldPlan>(kept40.map(w => [w, { entities: [{ id: 'e0', name: 'Entity Zero' }] }]));

  test('confirmKeptProblems accepts bg1-101..bg1-140 for BG1-C2 and rejects BG1-C slots', () => {
    expect(confirmKeptProblems({ kept: kept40, n_final: 40 }, CONFIRM2_CONVERSATIONS, 'BG1-C2')).toEqual([]);
    const bad = confirmKeptProblems({ kept: BG1C_CONVERSATIONS.slice(0, 40), n_final: 40 }, CONFIRM2_CONVERSATIONS, 'BG1-C2');
    expect(bad.join(' ')).toContain('outside BG1-C2');
  });

  test('Half-1 look and final 40-world analysis score all 4 readers with BG1-C2 schema, Table 1 order, and planned effects', () => {
    const dir = scratch('confirm');
    const h1Dir = join(dir, 'h1');
    const h2Dir = join(dir, 'h2');
    const half1 = qs40.filter(q => kept40.slice(0, CONFIRM_LOOK_N).includes(q.conversation));
    const half2 = qs40.filter(q => kept40.slice(CONFIRM_LOOK_N).includes(q.conversation));
    // Give gbrain a clean +12pp lead on Half 1 & Half 2 with slight variance across worlds so paired t is finite.
    const scoreFor = (sys: string, _reader: string, q: MemoryQuestion) => {
      const idx = Number(q.id.slice(-2));
      const wIdx = kept40.indexOf(q.conversation);
      if (sys === 'gbrain-defaults') return idx <= 60 + (wIdx % 4) ? 1 : 0;
      return idx <= 52 + (wIdx % 4) ? 1 : 0;
    };
    for (const c of m.cells) {
      writeSyntheticUnit(h1Dir, c, half1, dataset, scoreFor, { half: 1 });
      writeSyntheticUnit(h2Dir, c, half2, dataset, scoreFor, { half: 2 });
    }

    const makePassingPanel = (judge: string) => {
      const exclude_families = [...(CONFIRM2_PANEL_EXCLUDE_FAMILIES[judge] ?? [])];
      const voters = panelFor(judge, 'family', { excludeFamilies: exclude_families, minFamilies: 3 }).map(v => v.model);
      return {
        report: {
          schema: CONFIRM2_PANEL_SCHEMA,
          preregistration: BG1C2_PREREGISTRATION,
          benchmark: 'bg1c2',
          source_fingerprint: sha(`bg1c2-receipts-${judge}`),
          keyless: false,
          judge,
          readers: defaultReadersForJudge(judge),
          exclude_families,
          voters,
          items: CONFIRM2_PANEL_MIN_DRAWN,
          failed_votes: Object.fromEntries(voters.map(v => [v, 0])),
          per_arm: Object.fromEntries(CONFIRM2_SYSTEM_ARMS.map(a => [a, { n: 40 }])),
          check: { passes: true, counted: 120, drop_rate: 0.04, kappa: { kappa: 0.82 } },
        },
        upstream: { keyless: false },
      };
    };
    const passingJudgeChecks = CONFIRM2_GATING_JUDGES.map(makePassingPanel);

    const inputH1 = loadInput([h1Dir], { set: 'BG1-C2', look: true }, { questions: qs40, manifestBytes, plans: plans40 });
    expect(inputH1.set).toBe('BG1-C2');
    expect(inputH1.manifest_sha256).toBe(manifestSha);
    const look = lookConfirm(inputH1, { release: BG1C2_GBRAIN_BUILD.release, judgeChecks: passingJudgeChecks });
    expect(look.schema).toBe('gbrain-evals/bg1c2-look/v1');
    expect(look.manifest_sha256).toBe(manifestSha);
    expect(look.worlds).toBe(20);
    expect(look.comparisons).toHaveLength(4);

    // Without passing R138 judge panel checks, analyzeConfirm MUST force Row 1 (Incomplete) with headline: null
    const inputAll = loadInput([h1Dir, h2Dir], { set: 'BG1-C2' }, { questions: qs40, manifestBytes, plans: plans40 });
    const unchecked = analyzeConfirm(inputAll, { release: BG1C2_GBRAIN_BUILD.release });
    expect(unchecked.outcome.row).toBe(1);
    expect(unchecked.outcome.headline).toBeNull();
    expect(unchecked.outcome.readme.line).toContain('R138 judge panel check failed');
    expect(unchecked.outcome.readme.bg1_rows).toContain('Prior BG1-C and BG1');

    // With passing R138 panel checks for both gating judges, final analysis reaches Row 3
    const final = analyzeConfirm(inputAll, { release: BG1C2_GBRAIN_BUILD.release, judgeChecks: passingJudgeChecks });
    expect(final.schema).toBe('gbrain-evals/bg1c2-verdict/v1');
    expect(final.worlds).toBe(40);
    expect(final.outcome.row).toBe(3);
    expect(final.outcome.readme.label).toBe('gbrain v0.60.809.0, BG1-C2');
    expect(final.outcome.readme.bg1_rows).toContain('v0.60.753.0');
    expect(final.per_reader.map(r => r.reader)).toEqual([...CONFIRM2_READERS]);
    expect(final.cost_per_correct.table.map(r => r.reader)).toEqual([...CONFIRM2_TABLE_READERS]);

    // CLI confirm refuses a BG1-C look.json (wrong schema/release) from unlocking BG1-C2 final analysis
    const staleOut = join(dir, 'stale-look-out');
    mkdirSync(staleOut, { recursive: true });
    writeFileSync(join(staleOut, 'look.json'), JSON.stringify({ schema: 'gbrain-evals/bg1c-look/v1', release: 'v0.60.753.0', decision: 'continue', left_out: [] }));
    const staleCode = verdictMain(
      ['confirm', '--set', 'BG1-C2', '--receipts', h1Dir, '--receipts', h2Dir, '--out', staleOut],
      { questions: qs40, manifestBytes, plans: plans40 },
    );
    expect(staleCode).toBe(2);

    // Refuses when any of the 3 re-read readers (e.g., gemini-4-neon) is missing
    const missDir = join(dir, 'miss-neon');
    for (const c of m.cells) writeSyntheticUnit(missDir, c, half1, dataset, scoreFor, { half: 1, skipRereadReader: CONFIRM2_NEON });
    expect(() => loadInput([missDir], { set: 'BG1-C2', look: true }, { questions: qs40, manifestBytes, plans: plans40 })).toThrow('missing gemini-4-neon re-read');

    // confirmLook uses CONFIRM2_PLANNED_EFFECTS cleanly
    const mockTests = CONFIRM_COMPARISONS.map(c => ({ key: c.key, test: { n: 20, df: 19, mean: -3.0, sd: 2.0, se: 2.0 / Math.sqrt(20), t: -6.7, p_ahead: 1, p_behind: 1e-6, ci95: [-3.9, -2.1] as [number, number] } }));
    expect(confirmLook(mockTests, CONFIRM2_PLANNED_EFFECTS).comparisons.every(c => c.status === 'crossed')).toBe(true);
    const outcome = confirmOutcome(
      CONFIRM_COMPARISONS.map(c => ({ key: c.key, word: 'ahead', descriptive: null, mean: 4.0, ci95: [2.0, 6.0] })),
      { release: 'v0.60.809.0', set: 'BG1-C2' },
    );
    expect(outcome.readme.label).toBe('gbrain v0.60.809.0, BG1-C2');
    expect(outcome.readme.bg1_rows).toContain('v0.60.753.0');
  }, 30_000);

  test('BG1-C2 pilot passes with all 4 readers + paid R138 panel checks for both gating judges and refuses keyless/missing checks', () => {
    const dir = scratch('pilot');
    const smokeDir = join(dir, 'smoke');
    const qsDev1 = makeQuestions([CONFIRM_PILOT_WORLD]);
    const devDataset = { revision: 'dev', files: [] };
    for (const c of m.smoke_cells) writeSyntheticUnit(smokeDir, c, qsDev1, devDataset, () => 1);
    const makePanelReport = (judge: string, overrides: Record<string, unknown> = {}) => {
      const exclude_families = [...(CONFIRM2_PANEL_EXCLUDE_FAMILIES[judge] ?? [])];
      const voters = (overrides.voters as string[] | undefined)
        ?? panelFor(judge, 'family', { excludeFamilies: exclude_families, minFamilies: 3 }).map(v => v.model);
      const keyless = (overrides.keyless as boolean | undefined) ?? false;
      return {
        report: {
          schema: CONFIRM2_PANEL_SCHEMA,
          preregistration: BG1C2_PREREGISTRATION,
          benchmark: 'bg1-dev',
          source_fingerprint: sha(`bg1c2-pilot-${judge}`),
          keyless,
          judge,
          readers: defaultReadersForJudge(judge),
          exclude_families,
          voters,
          items: CONFIRM2_PANEL_MIN_DRAWN,
          failed_votes: Object.fromEntries(voters.map(v => [v, 0])),
          per_arm: Object.fromEntries(CONFIRM2_SYSTEM_ARMS.map(a => [a, { n: 40 }])),
          check: { passes: true, counted: 120, drop_rate: 0.04, kappa: { kappa: 0.82 } },
          ...overrides,
        },
        upstream: { keyless },
      };
    };
    const validMintRate = {
      slots: CONFIRM2_CONVERSATIONS.slice(0, 5).map(world => ({ world, kept: true, requests: 320 })),
      gemini_requests: 1600,
      kept: 5,
      per_kept_world: 320,
      limit: 504,
      status: 'pass',
    };
    const ok = confirmPilot([smokeDir], {
      set: 'BG1-C2',
      brainCounts: { tagged_facts: 120, slotted_facts: 95, changing_slots: 40 },
      memoryCounts: { 'memory-bank': 80, 'extract-first': 90 },
      mintRate: validMintRate,
      judgeChecks: CONFIRM2_GATING_JUDGES.map(j => makePanelReport(j)),
    });
    expect(ok.schema).toBe('gbrain-evals/bg1c2-pilot/v1');
    expect(ok.pass).toBe(true);
    expect(ok.rows.every(r => r.pass)).toBe(true);

    // Fails if one gating judge's panel check is keyless or missing
    const keylessFail = confirmPilot([smokeDir], {
      set: 'BG1-C2',
      brainCounts: { tagged_facts: 120, slotted_facts: 95, changing_slots: 40 },
      memoryCounts: { 'memory-bank': 80, 'extract-first': 90 },
      mintRate: validMintRate,
      judgeChecks: [makePanelReport('openai:gpt-6.2-astra', { keyless: true }), makePanelReport(OPUS)],
    });
    expect(keylessFail.pass).toBe(false);

    // Fails if Astra panel does not exclude Google (seating Neon/Carbon on Neon answers)
    const wrongExclFail = confirmPilot([smokeDir], {
      set: 'BG1-C2',
      brainCounts: { tagged_facts: 120, slotted_facts: 95, changing_slots: 40 },
      memoryCounts: { 'memory-bank': 80, 'extract-first': 90 },
      mintRate: validMintRate,
      judgeChecks: [
        makePanelReport('openai:gpt-6.2-astra', { exclude_families: [], voters: ['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', OPUS, 'xai:grok-4.7'] }),
        makePanelReport(OPUS),
      ],
    });
    expect(wrongExclFail.pass).toBe(false);
    expect(bg1c2PanelProblems([makePanelReport('openai:gpt-6.2-astra', { items: 100 }), makePanelReport(OPUS)]).join(' ')).toContain('below 120');
    expect(bg1c2PanelProblems([makePanelReport('openai:gpt-6.2-astra', { preregistration: 'docs/benchmarks/other.md' }), makePanelReport(OPUS)]).join(' ')).toContain('preregistration');

    // Fails if supply.json carries BG1-C slots (bg1-031..bg1-035) instead of BG1-C2 (bg1-101..bg1-105)
    const wrongSlotsMint = confirmPilot([smokeDir], {
      set: 'BG1-C2',
      brainCounts: { tagged_facts: 120, slotted_facts: 95, changing_slots: 40 },
      memoryCounts: { 'memory-bank': 80, 'extract-first': 90 },
      mintRate: { slots: BG1C_CONVERSATIONS.slice(0, 5).map(world => ({ world, kept: true, requests: 300 })), per_kept_world: 300 },
      judgeChecks: CONFIRM2_GATING_JUDGES.map(j => makePanelReport(j)),
    });
    expect(wrongSlotsMint.pass).toBe(false);
    expect(wrongSlotsMint.mint.pass).toBe(false);

    // CLI mode accepts --set BG1-C2
    const outCli = join(dir, 'pilot-cli-out');
    const brainPath = join(dir, 'brain.json'), memPath = join(dir, 'mem.json'), mintPath = join(dir, 'mint.json');
    const j1Path = join(dir, 'j1.json'), j2Path = join(dir, 'j2.json');
    writeFileSync(brainPath, JSON.stringify({ tagged_facts: 120, slotted_facts: 95, changing_slots: 40 }));
    writeFileSync(memPath, JSON.stringify({ 'memory-bank': 80, 'extract-first': 90 }));
    writeFileSync(mintPath, JSON.stringify(validMintRate));
    writeFileSync(j1Path, JSON.stringify(makePanelReport('openai:gpt-6.2-astra').report));
    writeFileSync(j2Path, JSON.stringify(makePanelReport(OPUS).report));
    const code = verdictMain([
      'pilot', '--set', 'BG1-C2', '--receipts', smokeDir,
      '--brain-counts', brainPath, '--memory-counts', memPath, '--mint-rate', mintPath,
      '--judge-check', j1Path, '--judge-check', j2Path, '--out', outCli,
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(outCli, 'pilot.json'), 'utf8')).pass).toBe(true);
  });
});

// ─── 5. R138 blind 3-family model-panel check (panel-check.ts) ───────

describe('BG1-C2 R138 blind 3-family panel-check.ts (keyless loopback + external votes)', () => {
  async function startMockUpstream(): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ content: string }>;
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const prompt = body.messages?.[0]?.content ?? body.contents?.[0]?.parts?.[0]?.text ?? '';
        const isCorrect = !prompt.includes('Answer to label:\nwrong');
        const reply = JSON.stringify({ label: isCorrect ? 'correct' : 'not_correct', reason: 'Matches reference answer check.' });
        res.setHeader('content-type', 'application/json');
        if (req.url?.includes('/v1/messages')) {
          res.end(JSON.stringify({ content: [{ type: 'text', text: reply }], usage: { input_tokens: 100, output_tokens: 20 } }));
        } else if (req.url?.includes('generateContent')) {
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } }));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
        }
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    return { server, url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>(r => server.close(() => r())) };
  }

  test('draws 120 blind items and labels both gating judges with >=3 families passing R138 gates', async () => {
    const dir = scratch('panel');
    const receiptsDir = join(dir, 'receipts');
    const m = buildBG1C2Manifest();
    const devWorlds = ['bg1-dev-01', 'bg1-dev-02', 'bg1-dev-03'];
    const qs = makeQuestions(devWorlds);
    const devDataset = { revision: 'dev', files: [] };
    // Mix correct and wrong answers (~65% correct, ~35% wrong) so both classes have plenty of items for kappa.
    const scoreFor = (_sys: string, _reader: string, q: MemoryQuestion) => (Number(q.id.slice(-2)) % 3 === 0 ? 0 : 1);
    for (const c of m.smoke_cells) writeSyntheticUnit(receiptsDir, c, qs, devDataset, scoreFor);

    const mock = await startMockUpstream();
    try {
      for (const judge of CONFIRM2_GATING_JUDGES) {
        const reqExcl = [...requiredExcludeFamiliesForJudge(judge)];
        const voters = panelFor(judge, 'family', { excludeFamilies: reqExcl, minFamilies: 3 });
        expect(new Set(voters.map(v => v.family)).size).toBe(3);
        expect(voters.some(v => v.family === familyOf(judge))).toBe(false);
        for (const ex of reqExcl) expect(voters.some(v => v.family === ex)).toBe(false);
        expect(() => verifyRegisteredVoters(BG1C2_PREREGISTRATION, voters)).not.toThrow();

        const slug = judge.replace(/[^a-z0-9]+/gi, '-');
        const outDir = join(dir, `out-${slug}`);
        await panelMain(['items', '--receipts', receiptsDir, '--judge', judge, '--total', '120', '--out', outDir], { questions: qs });
        const promptsPath = join(outDir, 'prompts.local.jsonl');
        const promptRows = readFileSync(promptsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; source_fingerprint: string; prompt_sha256: string; prompt: string });
        expect(promptRows).toHaveLength(120);
        // Blinding check: no prompt leaks arm name, reader name, or judge verdict
        for (const pr of promptRows) {
          expect(pr.prompt).not.toContain('gbrain-defaults');
          expect(pr.prompt).not.toContain('ext-memory-bank');
          expect(pr.prompt).not.toContain('ext-extract-first');
          expect(pr.prompt).not.toContain('claude-opus-5-5');
          expect(pr.prompt).not.toContain('gpt-6.2-astra');
        }

        // Write external votes for ALL seated non-API voters (xai:grok-4.7 & deepseek:deepseek-v4-pro)
        const extModels = voters.filter(v => !['google', 'openai', 'anthropic'].includes(v.family)).map(v => v.model);
        expect(extModels).toEqual(['xai:grok-4.7', 'deepseek:deepseek-v4-pro']);
        const extPath = join(dir, `ext-${slug}.jsonl`);
        writeFileSync(extPath, extModels.flatMap(extModel => promptRows.map(pr => {
          const isCorrect = !pr.prompt.includes('Answer to label:\nwrong');
          return JSON.stringify({ id: pr.id, model: extModel, prompt_sha256: pr.prompt_sha256, source_fingerprint: pr.source_fingerprint, label: isCorrect ? 'correct' : 'not_correct', reason: 'External voter matches reference.' });
        })).join('\n') + '\n');

        const ledger = join(dir, `ledger-${slug}.jsonl`);
        await panelMain([
          'label', '--receipts', receiptsDir, '--judge', judge, '--total', '120', '--out', outDir,
          '--budget-ledger', ledger, '--budget-usd', '10',
          '--keyless-upstream', mock.url, '--external-votes', extPath,
        ], { questions: qs });

        const summary = JSON.parse(readFileSync(join(outDir, 'summary.keyless.json'), 'utf8'));
        expect(summary.schema).toBe(CONFIRM2_PANEL_SCHEMA);
        expect(summary.disclosure).toBe(PANEL_DISCLOSURE);
        expect(summary.keyless).toBe(true);
        expect(summary.exclude_families).toEqual(reqExcl);
        expect(summary.voters).toEqual(voters.map(v => v.model));
        expect(summary.check.passes).toBe(true);
        expect(summary.check.counted).toBe(120);
        expect(summary.check.drop_rate).toBe(0);
        expect(summary.check.kappa.kappa).toBe(1);
        expect(Object.keys(summary.per_arm).sort()).toEqual(['ext-extract-first', 'ext-memory-bank', 'gbrain-defaults']);
        // Balanced arm & reader draw: every arm gets exactly 40 of 120 items (never skewed against gbrain-defaults)
        for (const arm of CONFIRM2_SYSTEM_ARMS) expect(summary.per_arm[arm].n).toBe(40);
        for (const r of defaultReadersForJudge(judge)) expect(summary.per_reader[r].n).toBe(Math.floor(120 / defaultReadersForJudge(judge).length));
        expect(Object.keys(summary.per_stratum)).toHaveLength(8);
        if (judge === 'openai:gpt-6.2-astra') {
          expect(summary.opus_self_vote_excluded).toBeDefined();
          expect(summary.opus_self_vote_excluded.excluded_voter).toBe(OPUS);
          expect(summary.opus_self_vote_excluded.active_voters).toEqual(['xai:grok-4.7', 'deepseek:deepseek-v4-pro']);
          expect(summary.opus_self_vote_excluded.decided).toBeGreaterThan(0);
          expect(summary.opus_self_vote_excluded.kappa).toBe(1);
        }
      }

      // Guard checks: same-family reader, undersized draw (<120), sealed --out inside repo, keyless source on paid run, loadExternalVoter refusals
      expect(() => drawBg1Items({ receiptDirs: [receiptsDir], judge: OPUS, readers: [OPUS], questions: qs, total: 120 })).toThrow('shares judge');
      expect(() => drawBg1Items({ receiptDirs: [receiptsDir], judge: OPUS, questions: qs, total: 100 })).toThrow('at least 120');
      expect(() => assertSealedOutSafe(join(REPO, 'docs', 'leak-panel'), 'bg1c2', REPO)).toThrow('outside the repository checkout');
      expect(() => assertSealedOutSafe(join(dir, 'outside-repo-panel'), 'bg1c2', REPO)).not.toThrow();

      // Paid source receipt verification refuses keyless rehearsal receipts and benchmark mismatches
      const keylessDir = join(dir, 'keyless-receipts');
      for (const c of m.smoke_cells) writeSyntheticUnit(keylessDir, c, qs, devDataset, scoreFor, { keylessReread: true });
      expect(() => verifyPaidSourceReceipts([keylessDir], 'openai:gpt-6.2-astra', defaultReadersForJudge('openai:gpt-6.2-astra'), 'bg1-dev')).toThrow('keyless');
      expect(() => verifyPaidSourceReceipts([receiptsDir], 'openai:gpt-6.2-astra', defaultReadersForJudge('openai:gpt-6.2-astra'), 'bg1c2')).toThrow('benchmark=bg1-dev');
      expect(() => verifyPaidSourceReceipts([receiptsDir], 'openai:gpt-6.2-astra', defaultReadersForJudge('openai:gpt-6.2-astra'), 'bg1-dev')).not.toThrow();

      // loadExternalVoter negative tests: duplicate (model, id), prompt_sha256 mismatch, missing source_fingerprint on paid run, invalid JSON reply, >1% error cap
      const sampleDrawn = drawBg1Items({ receiptDirs: [receiptsDir], judge: OPUS, questions: qs, total: 120 });
      const sampleItem = sampleDrawn.items[0]!;
      const samplePromptSha = sha(panelPrompt(BG1_PANEL_TASK, sampleItem));
      const goodFp = sha('fp-good');
      const dupFile = join(dir, 'ext-dup.jsonl');
      const dupLine = JSON.stringify({ id: sampleItem.id, model: 'xai:grok-4.7', prompt_sha256: samplePromptSha, source_fingerprint: goodFp, label: 'correct', reason: 'ok' });
      writeFileSync(dupFile, dupLine + '\n' + dupLine + '\n');
      expect(() => loadExternalVoter(dupFile, ['xai:grok-4.7'])).toThrow('duplicates');

      const badHashFile = join(dir, 'ext-badhash.jsonl');
      writeFileSync(badHashFile, JSON.stringify({ id: sampleItem.id, model: 'xai:grok-4.7', prompt_sha256: sha('wrong'), source_fingerprint: goodFp, label: 'correct', reason: 'ok' }) + '\n');
      expect(() => loadExternalVoter(badHashFile, ['xai:grok-4.7']).verifyCoverage([sampleItem], goodFp, true)).toThrow('prompt_sha256 mismatch');

      const noFpFile = join(dir, 'ext-nofp.jsonl');
      writeFileSync(noFpFile, JSON.stringify({ id: sampleItem.id, model: 'xai:grok-4.7', prompt_sha256: samplePromptSha, label: 'correct', reason: 'ok' }) + '\n');
      expect(() => loadExternalVoter(noFpFile, ['xai:grok-4.7']).verifyCoverage([sampleItem], goodFp, true)).toThrow('must include source_fingerprint');

      const badReplyFile = join(dir, 'ext-badreply.jsonl');
      writeFileSync(badReplyFile, JSON.stringify({ id: sampleItem.id, model: 'xai:grok-4.7', prompt_sha256: samplePromptSha, source_fingerprint: goodFp, text: 'not json at all' }) + '\n');
      expect(() => loadExternalVoter(badReplyFile, ['xai:grok-4.7']).verifyCoverage([sampleItem], goodFp, true)).toThrow('breaks the JSON panel contract');

      const errCapFile = join(dir, 'ext-errcap.jsonl');
      writeFileSync(errCapFile, JSON.stringify({ id: sampleItem.id, model: 'xai:grok-4.7', prompt_sha256: samplePromptSha, source_fingerprint: goodFp, error: 'timeout' }) + '\n');
      expect(() => loadExternalVoter(errCapFile, ['xai:grok-4.7']).verifyCoverage([sampleItem], goodFp, true)).toThrow('failed votes');
    } finally {
      await mock.close();
    }
  });
});
