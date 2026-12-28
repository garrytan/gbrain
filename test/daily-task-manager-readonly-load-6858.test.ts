/**
 * GST-6858 (SR-16): Separate read-only Load from authorized initialization in
 * daily-task-manager while preserving the #11257 [0, 4096) BM25F prefix lock.
 *
 * Authoring gate:
 * 1. Protects:
 *    - Locked #11257 BM25F frontmatter and first-4 KB boundBody SHA-256 pins
 *      stay byte-identical, and all 3 local skill trees (skills/, plugin/skills/,
 *      plugin-variants/gbrain-daily/skills/) + skills.lock.json + embedded
 *      bundled-skills.generated.ts stay in exact parity.
 *    - Every production skill loader (gbrain bundled-skill CLI, MCP get_skill /
 *      getSkillDetail local + remote, brain-resident getResidentSkillDetail,
 *      and shared-skills getLegacySharedSkill) automatically inlines
 *      daily-task-manager/hardening.md with section-scoped read-only Load and
 *      post-validation / post-authorization single-write initialization rules.
 *    - Section-scoped contract invariants hold independently in each phase
 *      (Override Banner, Phase 1 Load, Phase 2 Validate, Phase 3 Parse,
 *      Phase 4 Confirm, Phase 5 Save, and full multi-line Edge Cases First run
 *      bullet) so top-level summary prose cannot mask a reverted phase.
 * 2. Fails when: hardening_docs is removed from SKILL.md, the post-4096 note or
 *    any section of hardening.md regresses (including wrapped multi-line Edge
 *    Cases text or reverted Phases 1/2/4/5), or any mirror diverges.
 * 3. Privacy: synthetic examples only (example-pack).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { boundBody, parseSkillDoc } from '@gskills/core/resolver/frontmatter';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';
import { getSkillDetail } from '../src/core/skill-catalog.ts';
import {
  bundledSkillHardeningDocs,
  bundledSkillText,
  findBundledSkill,
} from '../src/core/skills/bundled.ts';
import { runInitBrainPack } from '../src/core/skillpack/init-brain-pack.ts';
import { getResidentSkillDetail } from '../src/core/skillpack/brain-resident-locate.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { getSharedSkillPolicy, setSharedSkillPolicy } from '../src/core/shared-skills/policy.ts';
import { getLegacySharedSkill } from '../src/core/shared-skills/compatibility.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withoutLoadSentence } from './helpers/plugin-skill-copy.ts';

const ROOT = resolve(import.meta.dir, '..');
const SKILL_DIR = join(ROOT, 'skills', 'daily-task-manager');
const SKILL_MD = join(SKILL_DIR, 'SKILL.md');
const HARDENING_MD = join(SKILL_DIR, 'hardening.md');

const BODY_CAP_BYTES = 4096;
const SKILL_SIZE_CAP_BYTES = 16_384;
const CLI_INLINE_HARDENING_CAP_BYTES = 32_768;

const PINNED_BM25_FM_SHA256 = '673230f31a57525e21702d70c90bbb12df9e2a059511572d39bdc6fff72b95a0';
const PINNED_BOUND_BODY_SHA256 = '8d28dd37f6603a2048d5e23bb93487915bf1e0afa677203cffcf90a9ccbb3e25';

const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function trimmedBody(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
}

function bodyAfterFrontmatter(text: string): string {
  const end = text.indexOf('\n---\n', 4);
  return end === -1 ? text : text.slice(end);
}

function sliceSection(doc: string, startMarker: string, endMarker: string): string {
  const start = doc.indexOf(startMarker);
  if (start === -1) return '';
  const end = doc.indexOf(endMarker, start + startMarker.length);
  return end === -1 ? doc.slice(start) : doc.slice(start, end);
}

function sliceEdgeCasesFirstRunBullet(doc: string): string {
  const edgeCases = sliceSection(doc, '\n## Edge Cases\n', '\n## ');
  const match = (edgeCases + '\n').match(/(?:^|\n)(- \*\*First run[\s\S]*?)(?=\n- \*\*|\n## |\n$)/);
  return match?.[1] ?? '';
}

interface SectionAuditResult {
  ok: boolean;
  failures: string[];
}

/**
 * Validate every phase of an auto-inlined daily-task-manager payload strictly
 * within its own section slice so top-level summary prose cannot mask a
 * reverted phase or a wrapped multi-line Edge Cases regression.
 */
function auditLoadedHardeningContract(loadedText: string, inlineMarker: string): SectionAuditResult {
  const failures: string[] = [];
  const inlineIdx = loadedText.indexOf(inlineMarker);
  if (inlineIdx === -1) {
    return { ok: false, failures: [`missing auto-inlined hardening marker (${inlineMarker})`] };
  }

  const hardening = loadedText.slice(inlineIdx);
  const banner = sliceSection(hardening, '## Authoritative Override', '## Contract');
  const toolInterface = sliceSection(hardening, '## Tool Interface', '## Action Routing');
  const phase1 = sliceSection(hardening, '1. **Load.**', '\n2. **Validate');
  const phase2 = sliceSection(hardening, '2. **Validate', '\n3. **Parse');
  const phase3 = sliceSection(hardening, '3. **Parse', '\n4. **Confirm');
  const phase4 = sliceSection(hardening, '4. **Confirm', '\n5. **Save');
  const phase5 = sliceSection(hardening, '5. **Save.**', '\n6. **Audit');
  const phase6 = sliceSection(hardening, '6. **Audit', '\n## Edge Cases');
  const edgeFirstRun = sliceEdgeCasesFirstRunBullet(hardening);

  // Override banner: heading-based citations (no brittle line-number drift) + consistent legacy read vs write split.
  if (!/supersedes\s+`?SKILL\.md`?\s+`?## Phases`?\s+Step 1\s*\(`?Load`?\)/i.test(banner)) {
    failures.push('banner: must supersede SKILL.md ## Phases Step 1 (Load) by heading');
  }
  if (!/`?## Edge Cases`?\s*\(`?First run`?\)/i.test(banner)) {
    failures.push('banner: must reference ## Edge Cases (First run) by heading');
  }
  if (!/Review:\s*Read-only\.\s*Never mutates\./i.test(banner)) {
    failures.push('banner: must reconcile with Review: Read-only. Never mutates.');
  }
  if (/\bline\s*(?:60|68|73)\b/i.test(banner)) {
    failures.push('banner: must not hardcode frontmatter-sensitive line numbers (60/68/73)');
  }
  if (!/Step 2 input validation[\s\S]*inspect legacy `ops\/tasks\.md` read-only[\s\S]*include_content: true, body: "full", source_id: "__all__"/i.test(banner)) {
    failures.push('banner: must state read-only ops/tasks.md inspection with full/all params runs after Step 2 validation');
  }
  if (!/Only after Step 4 authorization[\s\S]*exactly one\*\*\s+`put_page\("ops\/tasks"/i.test(banner)) {
    failures.push('banner: must state single-write ops/tasks initialization runs only after Step 4 authorization');
  }
  if (!/unconditionally pass[\s\S]*legacy page's exact `source_id`[\s\S]*even when `"default"`/i.test(banner) || /when non-default/i.test(banner)) {
    failures.push('banner: must unconditionally pass legacy page exact source_id (even when "default") without "when non-default" fallback');
  }
  if (!/full\s+`content`[\s\S]*visibility[\s\S]*readers/i.test(banner)) {
    failures.push('banner: legacy carryover must preserve full content including visibility/readers frontmatter');
  }
  if (!/bound\s+write\s+source/i.test(toolInterface) || /target\s+the\s+default\s+source/i.test(toolInterface) || /lives\s+in\s+a\s+non-default\s+source/i.test(toolInterface)) {
    failures.push('toolInterface: multi-source timeline note must target connection bound write source (ctx.sourceId ?? default), not literal default');
  }

  // Phase 1 (Load): strictly read-only, zero writes, no template creation or legacy copy.
  if (!/Strictly read-only/i.test(phase1)) {
    failures.push('phase1: Load must declare strictly read-only behavior');
  }
  if (!/\*\*never\*\* call\s+\n?\s*`put_page`/i.test(phase1) || !/\*\*never\*\* create\s+`ops\/tasks`/i.test(phase1)) {
    failures.push('phase1: Load must forbid put_page and template creation');
  }
  if (!/\*\*never\*\* copy or\s+\n?\s*migrate `ops\/tasks\.md` during `Load`/i.test(phase1)) {
    failures.push('phase1: Load must forbid copying or migrating ops/tasks.md during Load');
  }

  // Phase 2 (Validate): read-only review (with or without legacy), absent-page non-add -> not_found,
  // invalid add (blank description, invalid priority P0-P3, invalid ISO due date) -> zero writes before init,
  // valid add -> read-only legacy ops/tasks.md check with full/__all__.
  if (!/For read-only `review` \/ `list`: strictly read-only[\s\S]*zero writes[\s\S]*saved: false/i.test(phase2)) {
    failures.push('phase2: review/list must stay strictly read-only with saved: false and zero writes');
  }
  if (!/whether or not legacy `ops\/tasks\.md` exists[\s\S]*do NOT request page creation or\s+\n?\s*legacy copy/i.test(phase2)) {
    failures.push('phase2: absent-page review must not request page creation or legacy copy even when ops/tasks.md exists');
  }
  if (!/For `complete`, `defer`, `reprioritize`, or `remove`[\s\S]*On absent `ops\/tasks`[\s\S]*status: not_found, saved: false[\s\S]*zero writes[\s\S]*never\s+\n?\s*initialize/i.test(phase2)) {
    failures.push('phase2: complete/defer/reprioritize/remove on absent ops/tasks must return not_found with zero writes');
  }
  if (!/require a non-empty task description, valid priority\s+\n?\s*\(`P0`–`P3`\) if supplied, and valid ISO `YYYY-MM-DD` due date if supplied/i.test(phase2)) {
    failures.push('phase2: add validation must cover non-empty description, valid P0-P3 priority, and ISO YYYY-MM-DD due date');
  }
  if (!/An invalid `add` MUST fail validation with `saved: false` and \*\*zero\s+\n?\s*writes\*\* before any initialization/i.test(phase2)) {
    failures.push('phase2: invalid add must fail with saved: false and zero writes before any initialization');
  }
  if (!/read-only `get_page` of legacy `ops\/tasks\.md` using\s+\n?\s*`\{ slug: "ops\/tasks\.md", include_content: true, body: "full", source_id: "__all__" \}`/i.test(phase2)) {
    failures.push('phase2: valid add legacy check must read ops/tasks.md read-only with include_content/body:full/source_id:__all__');
  }

  // Phase 3 (Parse): monotonic IDs scanned read-only across full ops/tasks or full legacy ops/tasks.md on validated add.
  if (!/validated mutating actions only/i.test(phase3) || !/legacy `ops\/tasks\.md` read read-only in\s+\n?\s*Step 2/i.test(phase3)) {
    failures.push('phase3: Parse must stay scoped to validated mutating actions using full read-only legacy scan');
  }

  // Phase 4 (Confirm): reached only for validated mutating actions, discloses legacy carryover, returns needs_confirmation with zero writes.
  if (!/Reached ONLY for a validated mutating action/i.test(phase4) || !/invalid `add`/i.test(phase4)) {
    failures.push('phase4: Confirm must run only for validated mutating actions (never review/not_found/invalid add)');
  }
  if (!/status: needs_confirmation, saved: false[\s\S]*zero\s+\n?\s*writes/i.test(phase4)) {
    failures.push('phase4: Confirm must return needs_confirmation and saved: false with zero writes until authorized');
  }
  if (!/leaving `ops\/tasks\.md` in place[\s\S]*always\s+naming its exact `source_id`\s+\(even when `"default"`\)/i.test(phase4) || /when non-default/i.test(phase4)) {
    failures.push('phase4: Confirm must unconditionally disclose legacy ops/tasks.md carryover and its exact source_id (even when "default")');
  }

  // Phase 5 (Save): authorized valid add initializes in exactly one put_page write (legacy-preserving OR template-only),
  // unconditionally propagating legacy page exact source_id (even when "default") so named ctx.sourceId sessions fail closed.
  if (!/Authorized valid `add` when canonical `ops\/tasks` is absent/i.test(phase5)) {
    failures.push('phase5: Save must scope first-run initialization to authorized valid add');
  }
  const phase5Create = sliceSection(phase5, 'Authorized valid `add`', '**Updating an existing');
  const phase5Update = sliceSection(phase5, '**Updating an existing', 'On `revision_conflict`');
  if (!/full\s+`content`\s+of\s+legacy\s+`ops\/tasks\.md`[\s\S]*visibility[\s\S]*readers[\s\S]*tags[\s\S]*leaving\s+`ops\/tasks\.md`\s+in\s+place[\s\S]*Output Format template otherwise/i.test(phase5Create)) {
    failures.push('phase5: Save creation must start from legacy ops/tasks.md full content preserving visibility/readers/tags frontmatter and non-task sections, or Output Format template otherwise');
  }
  if (!/\*\*exactly one\*\*\s+`put_page\("ops\/tasks"/i.test(phase5Create) || !/Never issue a\s+separate\s+blank-template\s+write/i.test(phase5Create)) {
    failures.push('phase5: Save must persist initial ops/tasks + validated task in exactly one put_page write');
  }
  if (!/unconditionally\s+pass\s+that\s+legacy\s+page's\s+exact\s+`source_id`\s+\(even\s+when\s+`"default"`\)\s+on\s+the\s+initial\s+`put_page\("ops\/tasks",\s+\.\.\.\)`\s+write[\s\S]*failing\s+closed\s+without\s+falling\s+back\s+to\s+`ctx\.sourceId`/i.test(phase5Create) || /when non-default/i.test(phase5Create)) {
    failures.push('phase5: Save creation must unconditionally pass legacy exact source_id (even when "default") and fail closed without falling back to ctx.sourceId');
  }
  if (!/unconditionally\s+pass\s+the\s+loaded\s+page's\s+exact\s+`source_id`\s+\(even\s+when\s+`"default"`\)/i.test(phase5Update) || /if non-default/i.test(phase5Update)) {
    failures.push('phase5: Save existing-page update must unconditionally pass loaded page exact source_id (even when "default")');
  }

  // Phase 6 (Audit): only when saved source_id equals connection's bound write source; treat permission_denied, page_not_found, and revision_conflict as non-fatal skips without creating a second page.
  if (!/confirmed\s+to\s+equal\s+the\s+connection's\s+bound\s+write\s+source/i.test(phase6) || !/`permission_denied`[\s\S]*`page_not_found`[\s\S]*`revision_conflict`[\s\S]*non-fatal\s+audit\s+skip/i.test(phase6)) {
    failures.push('phase6: Audit must require confirmed write-source match and treat permission_denied/page_not_found/revision_conflict as non-fatal audit skips');
  }

  // Edge Cases (full multi-line First run bullet block): no "before acting", zero writes on review/not_found/invalid add, single-write init post Step 2 + Step 4.
  if (!edgeFirstRun) {
    failures.push('edgeCases: missing - **First run bullet block');
  } else {
    if (/before acting/i.test(edgeFirstRun)) {
      failures.push('edgeCases: First run bullet must not instruct unconditional initialization "before acting"');
    }
    if (!/never initialize `ops\/tasks` on\s+\n?\s*read-only `review` \/ `list`[\s\S]*`not_found`[\s\S]*invalid `add`/i.test(edgeFirstRun)) {
      failures.push('edgeCases: First run bullet must forbid init on review/list, not_found, and invalid add');
    }
    if (!/Step 2 validation and Step 4 authorization[\s\S]*Output Format\s+\n?\s*template[\s\S]*\*\*exactly one\*\*\s+\n?\s*`put_page\("ops\/tasks"/i.test(edgeFirstRun)) {
      failures.push('edgeCases: First run bullet must require Step 2 + Step 4 + single-write put_page (legacy or template)');
    }
    if (!/unconditionally\s+passing\s+the\s+legacy\s+page's\s+exact\s+`source_id`\s+\(even\s+when\s+`"default"`\)/i.test(edgeFirstRun)) {
      failures.push('edgeCases: First run bullet must require unconditional legacy source_id propagation (even when "default")');
    }
  }

  return { ok: failures.length === 0, failures };
}

describe('GST-6858 (SR-16): daily-task-manager read-only Load vs authorized initialization', () => {
  test('preserves #11257 BM25F frontmatter and 4,096-byte boundBody pins plus size caps', () => {
    const raw = readFileSync(SKILL_MD, 'utf8');
    const doc = parseSkillDoc(raw);
    const fmHash = sha256(
      JSON.stringify({
        name: doc.name,
        description: doc.description,
        whenToUse: doc.whenToUse,
        triggers: doc.triggers,
      }),
    );
    expect(fmHash).toBe(PINNED_BM25_FM_SHA256);
    expect(sha256(boundBody(raw))).toBe(PINNED_BOUND_BODY_SHA256);

    // Override section in SKILL.md must sit strictly past UTF-8 byte 4,096 of trimmed body
    // and reference locked rules by section heading rather than brittle line numbers.
    const body = trimmedBody(raw);
    const hardeningIdx = body.indexOf('## Hardening notes');
    expect(hardeningIdx).toBeGreaterThan(-1);
    expect(Buffer.byteLength(body.slice(0, hardeningIdx), 'utf8')).toBeGreaterThanOrEqual(BODY_CAP_BYTES);

    const tail = body.slice(hardeningIdx);
    expect(tail).toMatch(/\*\*supersede\*\* the legacy `## Phases` Step 1 \(`Load`\) and `## Edge Cases` \(`First run`\)/i);
    expect(tail).toMatch(/`## Phases` Step 4's `Review: Read-only\. Never mutates\.`/i);
    expect(tail).not.toMatch(/\bline\s*(?:60|68|73)\b/i);
    expect(tail).toMatch(/zero\s+writes/i);
    expect(tail).toMatch(/invalid\s+`?add`?/i);
    expect(tail).toMatch(/Step 2 input validation[\s\S]*inspect legacy `ops\/tasks\.md` read-only/i);
    expect(tail).toMatch(/Only after owner authorization in `hardening\.md` Step 4[\s\S]*exactly one\*\* `put_page\("ops\/tasks"/i);
    expect(tail).toMatch(/unconditionally passing the legacy page's exact `source_id` \(even when `"default"`\)/i);
    expect(tail).toMatch(/full `content`[\s\S]*`visibility`[\s\S]*`readers`/i);
    expect(tail).toMatch(/inlining GBrain skill loaders/i);
    expect(tail).toMatch(/`permission_denied`, `page_not_found`, or `revision_conflict`/i);
    expect(tail).not.toMatch(/when non-default/i);

    // Size budgets: SKILL.md <= 16 KiB default skill cap; hardening.md <= 32 KiB CLI inline cap.
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(SKILL_SIZE_CAP_BYTES);
    const hardeningRaw = readFileSync(HARDENING_MD, 'utf8');
    expect(Buffer.byteLength(hardeningRaw, 'utf8')).toBeLessThanOrEqual(CLI_INLINE_HARDENING_CAP_BYTES);
  });

  test('every production skill loader (bundled-skill CLI, MCP getSkillDetail local+remote, brain-resident locate, shared getLegacySharedSkill) delivers the full section-scoped hardening contract', async () => {
    const raw = readFileSync(SKILL_MD, 'utf8');
    const hardeningRaw = readFileSync(HARDENING_MD, 'utf8');

    // 1. Frontmatter parser + bundled skill API
    const fm = parseSkillFrontmatter(raw);
    expect(fm?.hardening_docs).toEqual(['hardening.md']);

    const bundled = findBundledSkill('daily-task-manager', 'owner');
    expect(bundled).toBeDefined();
    expect(bundledSkillText(bundled!)).toBe(raw);
    const bundledHardening = bundledSkillHardeningDocs(bundled!);
    expect(bundledHardening.map((d) => ({ doc: d.doc, asset: d.asset }))).toEqual([
      { doc: 'hardening.md', asset: 'daily-task-manager/hardening.md' },
    ]);
    expect(bundledHardening[0]?.content).toBe(hardeningRaw);

    // 2. CLI gbrain bundled-skill daily-task-manager (text + --json)
    const home = makeTmp('gbrain-6858-cli-');
    const cliText = await runCli(['bundled-skill', 'daily-task-manager'], {
      env: { HOME: home, GBRAIN_HOME: home },
      cwd: home,
    });
    expect(cliText.exitCode).toBe(0);
    expect(
      auditLoadedHardeningContract(cliText.stdout, 'Authoritative hardening doc (daily-task-manager/hardening.md'),
    ).toEqual({ ok: true, failures: [] });

    const cliJson = await runCli(['bundled-skill', 'daily-task-manager', '--json'], {
      env: { HOME: home, GBRAIN_HOME: home },
      cwd: home,
    });
    expect(cliJson.exitCode).toBe(0);
    const parsedJson = JSON.parse(cliJson.stdout) as { hardening_docs?: Array<{ doc: string; asset: string }> };
    expect(parsedJson.hardening_docs).toEqual([
      { doc: 'hardening.md', asset: 'daily-task-manager/hardening.md' },
    ]);

    // 3. MCP get_skill operation (operationsByName.get_skill) + getSkillDetail for both local and remote callers
    const getSkillOp = operationsByName['get_skill'];
    expect(getSkillOp).toBeDefined();
    const mcpEngine = {
      getConfig: async (key: string) => {
        if (key === 'mcp.publish_skills') return 'true';
        if (key === 'mcp.skills_dir') return join(ROOT, 'skills');
        return null;
      },
      executeRaw: async () => [],
    } as unknown as OperationContext['engine'];
    const localCtx = {
      engine: mcpEngine,
      config: {} as OperationContext['config'],
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
      dryRun: false,
      remote: false,
      scopes: ['read', 'write', 'admin'],
    } as unknown as OperationContext;
    const remoteCtx = {
      engine: mcpEngine,
      config: {} as OperationContext['config'],
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
      dryRun: false,
      remote: true,
      scopes: ['read'],
    } as unknown as OperationContext;
    for (const ctx of [localCtx, remoteCtx]) {
      const detail = getSkillDetail(ctx, join(ROOT, 'skills'), 'daily-task-manager');
      expect(detail.frontmatter.hardening_docs).toEqual(['hardening.md']);
      expect(auditLoadedHardeningContract(detail.body, 'Authoritative Hardening Doc: hardening.md')).toEqual({
        ok: true,
        failures: [],
      });
      const mcpResult = (await getSkillOp!.handler(ctx, { name: 'daily-task-manager' })) as {
        body: string;
        frontmatter?: { hardening_docs?: string[] };
      };
      expect(mcpResult.frontmatter?.hardening_docs).toEqual(['hardening.md']);
      expect(auditLoadedHardeningContract(mcpResult.body, 'Authoritative Hardening Doc: hardening.md')).toEqual({
        ok: true,
        failures: [],
      });
    }

    // 4. Brain-resident skillpack locate (getResidentSkillDetail)
    const packRoot = makeTmp('gbrain-6858-resident-');
    const packDir = join(packRoot, 'brain-pack');
    runInitBrainPack({
      targetDir: packDir,
      name: 'example-pack',
      firstSkillSlug: 'daily-task-manager',
      schemaPack: 'gbrain-base',
    });
    cpSync(SKILL_DIR, join(packDir, 'skills', 'daily-task-manager'), { recursive: true });
    const fakeEngine = {
      executeRaw: async () => [{
        id: 'default',
        name: 'default',
        local_path: packDir,
        last_commit: null,
        last_sync_at: null,
        config: {},
        created_at: new Date(),
        archived: false,
      }],
      getConfig: async () => null,
    } as unknown as OperationContext['engine'];
    const residentCtx = {
      engine: fakeEngine,
      config: {} as OperationContext['config'],
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
      dryRun: false,
      remote: false,
    } as OperationContext;
    const resident = await getResidentSkillDetail(residentCtx, 'default', 'daily-task-manager');
    expect(auditLoadedHardeningContract(resident.body, 'Authoritative Hardening Doc: hardening.md')).toEqual({
      ok: true,
      failures: [],
    });
    const residentMcp = (await getSkillOp!.handler(residentCtx, {
      name: 'daily-task-manager',
      source_id: 'default',
    })) as { body: string };
    expect(auditLoadedHardeningContract(residentMcp.body, 'Authoritative Hardening Doc: hardening.md')).toEqual({
      ok: true,
      failures: [],
    });

    // 5. Shared-skills compatibility loader (getLegacySharedSkill)
    const sharedDir = makeTmp('gbrain-6858-shared-');
    await withEnv({ GBRAIN_HOME: join(sharedDir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const engine = isolated.engine;
      try {
        const root = join(sharedDir, 'default');
        mkdirSync(root, { recursive: true });
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
        await claimWorktree(engine, 'default', root);
        await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
        await engine.setConfig('mcp.publish_skills', 'true');
        const local: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          remote: false,
          sourceId: 'default',
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
        };
        const pol = await getSharedSkillPolicy(local, 'default');
        await setSharedSkillPolicy(
          local,
          'default',
          {
            ...pol.policy,
            enabled: true,
            classes: ['prose', 'reference'],
            audiences: [...new Set([...pol.policy.audiences, 'owner'])],
            requirements: ['tool:search', 'tool:get_page', 'tool:put_page', 'tool:add_timeline_entry'],
          },
          pol.policy_epoch,
        );
        const [source] = await engine.executeRaw<{ incarnation: string }>(
          'SELECT incarnation FROM sources WHERE id=$1',
          ['default'],
        );
        await submitSharedSkillMutation(local, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: null,
          source_id: 'default',
          source_incarnation: source.incarnation,
          pack_id: 'example-pack',
          name: 'daily-task-manager',
          files: [
            {
              path: 'skills/daily-task-manager/SKILL.md',
              content: raw,
              file_class: 'prose',
              depends_on: ['skills/daily-task-manager/hardening.md'],
            },
            {
              path: 'skills/daily-task-manager/hardening.md',
              content: hardeningRaw,
              file_class: 'reference',
            },
          ],
        });
        const shared = await getLegacySharedSkill(local, 'daily-task-manager');
        expect(auditLoadedHardeningContract(shared.body, 'Authoritative Hardening Doc: hardening.md')).toEqual({
          ok: true,
          failures: [],
        });
        const sharedMcp = (await getSkillOp!.handler(local, { name: 'daily-task-manager' })) as { body: string };
        expect(auditLoadedHardeningContract(sharedMcp.body, 'Authoritative Hardening Doc: hardening.md')).toEqual({
          ok: true,
          failures: [],
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
  });

  test('maintains exact mirror parity across skills/, plugin/skills/, plugin-variants/gbrain-daily/skills/, and skills.lock.json', () => {
    const srcSkill = readFileSync(SKILL_MD, 'utf8');
    const srcHardening = readFileSync(HARDENING_MD, 'utf8');

    for (const mirrorBase of [
      join(ROOT, 'plugin', 'skills', 'daily-task-manager'),
      join(ROOT, 'plugin-variants', 'gbrain-daily', 'skills', 'daily-task-manager'),
    ]) {
      const mirrorSkill = withoutLoadSentence(readFileSync(join(mirrorBase, 'SKILL.md'), 'utf8'));
      const mirrorHardening = readFileSync(join(mirrorBase, 'hardening.md'), 'utf8');
      expect(parseSkillFrontmatter(mirrorSkill)?.hardening_docs).toEqual(['hardening.md']);
      expect(bodyAfterFrontmatter(mirrorSkill)).toBe(bodyAfterFrontmatter(srcSkill));
      expect(mirrorHardening).toBe(srcHardening);
    }

    const lock = JSON.parse(readFileSync(join(ROOT, 'skills', 'skills.lock.json'), 'utf8')) as Record<string, string>;
    expect(lock['daily-task-manager/SKILL.md']).toBe(sha256(srcSkill));
    expect(lock['daily-task-manager/hardening.md']).toBe(sha256(srcHardening));
  });

  test('negative controls: section-scoped audit rejects un-overridden SKILL.md, wrapped multi-line Edge Cases, and reverted Phases 1/2/4/5 even when the top banner stays intact', () => {
    const rawSkill = readFileSync(SKILL_MD, 'utf8');
    const localCtx = { remote: false, scopes: ['read', 'write', 'admin'] } as unknown as OperationContext;
    const loadedBody = getSkillDetail(localCtx, join(ROOT, 'skills'), 'daily-task-manager').body;

    // 1) Stock SKILL.md without auto-inlined hardening.md
    const noHardening = auditLoadedHardeningContract(rawSkill, 'Authoritative Hardening Doc: hardening.md');
    expect(noHardening.ok).toBe(false);
    expect(noHardening.failures[0]).toContain('missing auto-inlined hardening marker');

    const marker = 'Authoritative Hardening Doc: hardening.md';
    const splitAt = loadedBody.indexOf(marker);
    expect(splitAt).toBeGreaterThan(-1);
    const mutateHardening = (pattern: RegExp, replacement: string): string => {
      const head = loadedBody.slice(0, splitAt);
      const tail = loadedBody.slice(splitAt);
      const next = tail.replace(pattern, replacement);
      expect(next).not.toBe(tail);
      return head + next;
    };

    // 2) Reverted Phase 1 (Load) that creates ops/tasks during Load
    const badPhase1 = mutateHardening(
      /1\. \*\*Load\.\*\*[\s\S]*?(?=\n2\. \*\*Validate)/,
      '1. **Load.** Call get_page("ops/tasks"). If absent, create ops/tasks from template or copy ops/tasks.md.',
    );
    const res1 = auditLoadedHardeningContract(badPhase1, 'Authoritative Hardening Doc: hardening.md');
    expect(res1.ok).toBe(false);
    expect(res1.failures.some((f) => f.startsWith('phase1:'))).toBe(true);

    // 3) Reverted Phase 2 (Validate) dropping invalid priority/add or absent-page not_found gate
    const badPhase2 = mutateHardening(
      /2\. \*\*Validate[\s\S]*?(?=\n3\. \*\*Parse)/,
      '2. **Validate action.** Route the user intent and proceed.',
    );
    const res2 = auditLoadedHardeningContract(badPhase2, marker);
    expect(res2.ok).toBe(false);
    expect(res2.failures.some((f) => f.startsWith('phase2:'))).toBe(true);

    // 4) Reverted Phase 4 (Confirm) dropping needs_confirmation gate
    const badPhase4 = mutateHardening(
      /4\. \*\*Confirm[\s\S]*?(?=\n5\. \*\*Save)/,
      '4. **Confirm.** Proceed directly to Save without confirmation.',
    );
    const res4 = auditLoadedHardeningContract(badPhase4, marker);
    expect(res4.ok).toBe(false);
    expect(res4.failures.some((f) => f.startsWith('phase4:'))).toBe(true);

    // 5) Reverted Phase 5 (Save) dropping single-write or template-only fallback
    const badPhase5 = mutateHardening(
      /5\. \*\*Save\.\*\*[\s\S]*?(?=\n6\. \*\*Audit)/,
      '5. **Save.** Call put_page("ops/tasks") twice: once for the blank template and once for the new task.',
    );
    const res5 = auditLoadedHardeningContract(badPhase5, marker);
    expect(res5.ok).toBe(false);
    expect(res5.failures.some((f) => f.startsWith('phase5:'))).toBe(true);

    // 6) Wrapped multi-line Edge Cases First run regression carrying "before acting" on line 3
    const badEdgeWrapped = mutateHardening(
      /- \*\*First run \(authorized valid `add` only\):\*\*[\s\S]*?(?=\n- \*\*Page identifier:)/,
      [
        '- **First run:** page missing -> carry the tasks over from `ops/tasks.md`',
        '  if that page exists and leave the old page in place,',
        '  else create from template, before acting; `status: ok`, note "initialized".',
      ].join('\n'),
    );
    const resEdge = auditLoadedHardeningContract(badEdgeWrapped, 'Authoritative Hardening Doc: hardening.md');
    expect(resEdge.ok).toBe(false);
    expect(resEdge.failures.some((f) => f.startsWith('edgeCases:'))).toBe(true);
  });
});
