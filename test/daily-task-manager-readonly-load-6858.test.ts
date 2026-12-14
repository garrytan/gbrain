/**
 * GST-6858 (SR-16): Separate read-only Load from authorized initialization in
 * daily-task-manager while preserving the #11257 [0, 4096) BM25F prefix lock.
 *
 * Authoring gate:
 * 1. Protects:
 *    - Runtime skill loaders (gbrain bundled-skill CLI, MCP get_skill /
 *      getSkillDetail local + remote, brain-resident getResidentSkillDetail,
 *      and shared-skills getLegacySharedSkill) automatically inline
 *      daily-task-manager/hardening.md with the authoritative override banner.
 *    - Locked #11257 BM25F frontmatter and first-4 KB boundBody SHA-256 pins
 *      stay byte-identical, and all 3 local skill trees (skills/, plugin/skills/,
 *      plugin-variants/gbrain-daily/skills/) + skills.lock.json + embedded
 *      bundled-skills.generated.ts stay in exact parity.
 *    - Effective instructions enforce: (a) zero writes and no creation/copy
 *      request on read-only review when ops/tasks is absent (with or without
 *      legacy ops/tasks.md); (b) zero writes on invalid add (validate before
 *      initialization); (c) exactly one initialization write preserving legacy
 *      ops/tasks.md on authorized valid add; (d) ordinary review stays strictly
 *      read-only.
 * 2. Fails when: hardening_docs is removed from SKILL.md, the post-4096 or
 *    hardening.md override regresses (e.g. Load creates/copies ops/tasks before
 *    validation or Edge Cases reverts to unconditional "before acting"), or any
 *    mirror diverges.
 * 3. Privacy: synthetic task examples only (acme-example).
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
import type { OperationContext } from '../src/core/operations.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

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

interface EffectivePolicy {
  hasAutoInlinedHardening: boolean;
  supersedesLockedPrefix: boolean;
  loadCreatesOrCopiesOnMissing: boolean;
  edgeCasesInitBeforeActing: boolean;
  reviewStrictlyReadOnlyNoInitPrompt: boolean;
  validatesAddBeforeInit: boolean;
  requiresAuthorizationBeforeInit: boolean;
  singleWriteInitPreservingLegacy: boolean;
}

/**
 * Derive executable contract flags directly from the effective body returned by
 * GBrain's runtime loader (getSkillDetail). When hardening.md is not inlined or
 * fails to override SKILL.md's locked lines 60/73, the legacy eager-init flags
 * remain active and the simulation tests below fail red.
 */
function deriveEffectivePolicy(loadedBody: string): EffectivePolicy {
  const inlineMarker = 'Authoritative Hardening Doc: hardening.md';
  const inlineIdx = loadedBody.indexOf(inlineMarker);
  const hasAutoInlinedHardening = inlineIdx !== -1;
  const effectiveDoc = hasAutoInlinedHardening ? loadedBody.slice(inlineIdx) : loadedBody;

  const supersedesLockedPrefix =
    hasAutoInlinedHardening &&
    /supersedes?\s+`?SKILL\.md`?/i.test(effectiveDoc) &&
    /line\s*60|Phase\s*1/i.test(effectiveDoc) &&
    /line\s*73|Edge\s*Cases/i.test(effectiveDoc);

  const loadSectionMatch = effectiveDoc.match(/1\.\s+\*\*Load\.\*\*([\s\S]*?)(?=\n2\.\s+\*\*)/);
  const loadSection = loadSectionMatch?.[1] ?? '';

  const edgeFirstRunLine =
    effectiveDoc
      .split('\n')
      .find((line) => /^-\s+\*\*First run\b/i.test(line)) ?? '';

  // Strip explicitly negated clauses ("never ...", "do NOT ...") before checking for positive creation/copy directives in Load.
  const loadPositiveOnly = loadSection.replace(/(?:\*\*)?(?:never|do\s+not)(?:\*\*)?\s+[^,.;\n]+/gi, '');
  const loadExplicitlyReadOnly =
    /strictly\s+read-only/i.test(loadSection) &&
    /(?:\*\*)?never(?:\*\*)?\s+call\s+`?put_page`?/i.test(loadSection);

  // Legacy defect: Load or Edge Cases instructs creating/copying ops/tasks eagerly before validation/acting.
  const loadCreatesOrCopiesOnMissing =
    !supersedesLockedPrefix ||
    !loadExplicitlyReadOnly ||
    /\bcreate\s+`?ops\/tasks`?\b/i.test(loadPositiveOnly) ||
    /\botherwise\s+create\s+it\s+from\s+the\s+Output\s+Format\s+template\b/i.test(loadPositiveOnly) ||
    /\bcarry\s+its\s+tasks\s+into\s+`?ops\/tasks`?\b/i.test(loadPositiveOnly);

  const edgeCasesInitBeforeActing =
    !supersedesLockedPrefix ||
    edgeFirstRunLine.length === 0 ||
    /\belse\s+create\s+from\s+template,\s*before\s+acting\b/i.test(edgeFirstRunLine);

  const reviewStrictlyReadOnlyNoInitPrompt =
    supersedesLockedPrefix &&
    !loadCreatesOrCopiesOnMissing &&
    !edgeCasesInitBeforeActing &&
    /review\b[^\n]*\blist|list\b[^\n]*\breview/i.test(effectiveDoc) &&
    /zero\s+writes/i.test(effectiveDoc) &&
    /(?:never|not|do\s+NOT)\s+request\s+(?:page\s+)?creation(?:\s+or\s+legacy\s+copy|\s*\/\s*legacy\s+copy)/i.test(effectiveDoc);

  const validatesAddBeforeInit =
    supersedesLockedPrefix &&
    !loadCreatesOrCopiesOnMissing &&
    !edgeCasesInitBeforeActing &&
    /invalid\s+`?add`?/i.test(effectiveDoc) &&
    /before\s+any\s+(?:legacy\s+lookup\s+or\s+page\s+)?initialization/i.test(effectiveDoc);

  const requiresAuthorizationBeforeInit =
    supersedesLockedPrefix &&
    /needs_confirmation/i.test(effectiveDoc) &&
    /authorized\s+valid\s+`?add`?|authorization\s+before\s+calling\s+`?put_page`?|passes\s+Step\s+2\s+validation\s+and\s+Step\s+4\s+authorization/i.test(
      effectiveDoc,
    );

  const singleWriteInitPreservingLegacy =
    supersedesLockedPrefix &&
    /exactly\s+one\*\*\s+`?put_page\("ops\/tasks"/i.test(effectiveDoc) &&
    /leaving\s+`?ops\/tasks\.md`?\s+in\s+place/i.test(effectiveDoc);

  return {
    hasAutoInlinedHardening,
    supersedesLockedPrefix,
    loadCreatesOrCopiesOnMissing,
    edgeCasesInitBeforeActing,
    reviewStrictlyReadOnlyNoInitPrompt,
    validatesAddBeforeInit,
    requiresAuthorizationBeforeInit,
    singleWriteInitPreservingLegacy,
  };
}

interface MockWrite {
  op: 'put_page' | 'add_timeline_entry';
  slug: string;
  content?: string;
}

interface ActionInput {
  action: 'review' | 'add';
  description?: string;
  priority?: string;
  due?: string;
  authorized?: boolean;
}

interface ActionResult {
  status: 'ok' | 'invalid' | 'needs_confirmation';
  saved: boolean;
  initialized: boolean;
  promptedForCreationOrCopy: boolean;
  taskId?: string;
  tasks?: string[];
}

const EMPTY_TEMPLATE = [
  '---',
  'type: tasks',
  '---',
  '# Tasks',
  '',
  '## P0 — Urgent',
  '',
  '## P1 — Today',
  '',
  '## P2 — This Week',
  '',
  '## P3 — Backlog',
  '',
  '## Deferred',
  '',
  '## Completed',
  '',
].join('\n');

function nextTaskId(pageText: string, today = '20261214'): string {
  let maxOrd = 0;
  for (const m of pageText.matchAll(new RegExp(`<!-- id: t-${today}-(\\d{2}) -->`, 'g'))) {
    const n = Number.parseInt(m[1]!, 10);
    if (n > maxOrd) maxOrd = n;
  }
  return `t-${today}-${String(maxOrd + 1).padStart(2, '0')}`;
}

function appendTaskLine(baseDoc: string, priority: string, line: string): string {
  const headingMap: Record<string, string> = {
    P0: '## P0 — Urgent',
    P1: '## P1 — Today',
    P2: '## P2 — This Week',
    P3: '## P3 — Backlog',
  };
  const heading = headingMap[priority] ?? '## P3 — Backlog';
  const idx = baseDoc.indexOf(heading);
  if (idx === -1) return `${baseDoc.trimEnd()}\n${line}\n`;
  const lineEnd = baseDoc.indexOf('\n', idx);
  const insertAt = lineEnd === -1 ? baseDoc.length : lineEnd + 1;
  return `${baseDoc.slice(0, insertAt)}${line}\n${baseDoc.slice(insertAt)}`;
}

function extractActiveTaskLines(doc: string): string[] {
  return doc
    .split('\n')
    .filter((l) => /^- \[ \] /.test(l));
}

function runDailyTaskManagerStep(
  policy: EffectivePolicy,
  pages: Map<string, string>,
  writes: MockWrite[],
  input: ActionInput,
): ActionResult {
  let promptedForCreationOrCopy = false;
  let initialized = false;

  // Phase 1: Load
  let canonical = pages.get('ops/tasks');
  if (canonical === undefined && (policy.loadCreatesOrCopiesOnMissing || policy.edgeCasesInitBeforeActing)) {
    // Models the legacy defective behavior in SKILL.md lines 60/73 and hardening.md line 109:
    // Load eagerly creates ops/tasks or copies ops/tasks.md before validation even on review/invalid add.
    promptedForCreationOrCopy = true;
    const legacy = pages.get('ops/tasks.md');
    canonical = legacy ?? EMPTY_TEMPLATE;
    pages.set('ops/tasks', canonical);
    writes.push({ op: 'put_page', slug: 'ops/tasks', content: canonical });
    initialized = true;
  }

  // Phase 2: Review (read-only)
  if (input.action === 'review') {
    if (canonical === undefined) {
      if (!policy.reviewStrictlyReadOnlyNoInitPrompt) {
        promptedForCreationOrCopy = true;
      }
      return {
        status: 'ok',
        saved: false,
        initialized,
        promptedForCreationOrCopy,
        tasks: [],
      };
    }
    return {
      status: 'ok',
      saved: false,
      initialized,
      promptedForCreationOrCopy,
      tasks: extractActiveTaskLines(canonical),
    };
  }

  // Phase 2: Validate add inputs BEFORE any initialization
  const desc = (input.description ?? '').trim();
  const priority = input.priority ?? 'P3';
  const validPriority = ['P0', 'P1', 'P2', 'P3'].includes(priority);
  const validDue = input.due === undefined || /^\d{4}-\d{2}-\d{2}$/.test(input.due);
  if (!desc || !validPriority || !validDue) {
    if (!policy.validatesAddBeforeInit && canonical === undefined) {
      const legacy = pages.get('ops/tasks.md');
      const created = legacy ?? EMPTY_TEMPLATE;
      pages.set('ops/tasks', created);
      writes.push({ op: 'put_page', slug: 'ops/tasks', content: created });
    }
    return {
      status: 'invalid',
      saved: false,
      initialized,
      promptedForCreationOrCopy,
    };
  }

  // Phase 4: Authorization gate for first-run initialization
  if (canonical === undefined && policy.requiresAuthorizationBeforeInit && !input.authorized) {
    return {
      status: 'needs_confirmation',
      saved: false,
      initialized: false,
      promptedForCreationOrCopy: false,
    };
  }

  // Phase 5: Save (single atomic write for authorized valid add when initializing)
  const baseDoc = canonical ?? pages.get('ops/tasks.md') ?? EMPTY_TEMPLATE;
  if (canonical === undefined && !policy.singleWriteInitPreservingLegacy) {
    // Non-single-write behavior writes base doc first, then writes again for the new task.
    pages.set('ops/tasks', baseDoc);
    writes.push({ op: 'put_page', slug: 'ops/tasks', content: baseDoc });
  }
  const taskId = nextTaskId(baseDoc);
  const dueSuffix = input.due ? ` (due: ${input.due})` : '';
  const updated = appendTaskLine(baseDoc, priority, `- [ ] <!-- id: ${taskId} --> ${desc}${dueSuffix}`);
  pages.set('ops/tasks', updated);
  writes.push({ op: 'put_page', slug: 'ops/tasks', content: updated });
  writes.push({ op: 'add_timeline_entry', slug: 'ops/tasks' });

  return {
    status: 'ok',
    saved: true,
    initialized: canonical === undefined || initialized,
    promptedForCreationOrCopy,
    taskId,
  };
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

    // Override section in SKILL.md must sit strictly past UTF-8 byte 4,096 of trimmed body.
    const body = trimmedBody(raw);
    const hardeningIdx = body.indexOf('## Hardening notes');
    expect(hardeningIdx).toBeGreaterThan(-1);
    expect(Buffer.byteLength(body.slice(0, hardeningIdx), 'utf8')).toBeGreaterThanOrEqual(BODY_CAP_BYTES);

    const tail = body.slice(hardeningIdx);
    expect(tail).toMatch(/supersede/i);
    expect(tail).toMatch(/line\s*60/i);
    expect(tail).toMatch(/line\s*73/i);
    expect(tail).toMatch(/zero\s+writes/i);
    expect(tail).toMatch(/invalid\s+`?add`?/i);

    // Size budgets: SKILL.md <= 16 KiB default skill cap; hardening.md <= 32 KiB CLI inline cap.
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(SKILL_SIZE_CAP_BYTES);
    const hardeningRaw = readFileSync(HARDENING_MD, 'utf8');
    expect(Buffer.byteLength(hardeningRaw, 'utf8')).toBeLessThanOrEqual(CLI_INLINE_HARDENING_CAP_BYTES);
  });

  test('runtime loaders (bundled-skill CLI, MCP get_skill local+remote, brain-resident locate, shared getLegacySharedSkill) inline hardening.md with authoritative override', async () => {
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
    expect(cliText.stdout).toContain('Authoritative hardening doc (daily-task-manager/hardening.md');
    expect(cliText.stdout).toContain('Authoritative Override of SKILL.md Summary');

    const cliJson = await runCli(['bundled-skill', 'daily-task-manager', '--json'], {
      env: { HOME: home, GBRAIN_HOME: home },
      cwd: home,
    });
    expect(cliJson.exitCode).toBe(0);
    const parsedJson = JSON.parse(cliJson.stdout) as { hardening_docs?: Array<{ doc: string; asset: string }> };
    expect(parsedJson.hardening_docs).toEqual([
      { doc: 'hardening.md', asset: 'daily-task-manager/hardening.md' },
    ]);

    // 3. MCP get_skill (getSkillDetail) for both local and remote callers
    const localCtx = { remote: false, scopes: ['read', 'write', 'admin'] } as unknown as OperationContext;
    const remoteCtx = { remote: true, scopes: ['read'] } as unknown as OperationContext;
    for (const ctx of [localCtx, remoteCtx]) {
      const detail = getSkillDetail(ctx, join(ROOT, 'skills'), 'daily-task-manager');
      expect(detail.frontmatter.hardening_docs).toEqual(['hardening.md']);
      expect(detail.body).toContain('Authoritative Hardening Doc: hardening.md');
      expect(detail.body).toContain('Authoritative Override of SKILL.md Summary');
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
    expect(resident.body).toContain('Authoritative Hardening Doc: hardening.md');
    expect(resident.body).toContain('Authoritative Override of SKILL.md Summary');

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
        expect(shared.body).toContain('Authoritative Hardening Doc: hardening.md');
        expect(shared.body).toContain('Authoritative Override of SKILL.md Summary');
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
      const mirrorSkill = readFileSync(join(mirrorBase, 'SKILL.md'), 'utf8');
      const mirrorHardening = readFileSync(join(mirrorBase, 'hardening.md'), 'utf8');
      expect(parseSkillFrontmatter(mirrorSkill)?.hardening_docs).toEqual(['hardening.md']);
      expect(bodyAfterFrontmatter(mirrorSkill)).toBe(bodyAfterFrontmatter(srcSkill));
      expect(mirrorHardening).toBe(srcHardening);
    }

    const lock = JSON.parse(readFileSync(join(ROOT, 'skills', 'skills.lock.json'), 'utf8')) as Record<string, string>;
    expect(lock['daily-task-manager/SKILL.md']).toBe(sha256(srcSkill));
    expect(lock['daily-task-manager/hardening.md']).toBe(sha256(srcHardening));
  });

  test('effective loaded contract enforces zero writes on absent-page review (with or without legacy data), zero writes on invalid add, single-write legacy-preserving init on authorized valid add, and read-only ordinary review', () => {
    const localCtx = { remote: false, scopes: ['read', 'write', 'admin'] } as unknown as OperationContext;
    const loaded = getSkillDetail(localCtx, join(ROOT, 'skills'), 'daily-task-manager');
    const policy = deriveEffectivePolicy(loaded.body);

    expect(policy).toEqual({
      hasAutoInlinedHardening: true,
      supersedesLockedPrefix: true,
      loadCreatesOrCopiesOnMissing: false,
      edgeCasesInitBeforeActing: false,
      reviewStrictlyReadOnlyNoInitPrompt: true,
      validatesAddBeforeInit: true,
      requiresAuthorizationBeforeInit: true,
      singleWriteInitPreservingLegacy: true,
    });

    const LEGACY_TASKS = [
      '---',
      'type: tasks',
      '---',
      '# Tasks',
      '',
      '## P0 — Urgent',
      '',
      '## P1 — Today',
      '- [ ] <!-- id: t-20261214-01 --> Send quarterly invoice to acme-example',
      '',
      '## P2 — This Week',
      '',
      '## P3 — Backlog',
      '',
      '## Deferred',
      '',
      '## Completed',
      '',
    ].join('\n');

    // (a1) Absent canonical ops/tasks, NO legacy data, read-only review -> 0 writes, no creation/copy request
    {
      const pages = new Map<string, string>();
      const writes: MockWrite[] = [];
      const res = runDailyTaskManagerStep(policy, pages, writes, { action: 'review' });
      expect(res.saved).toBe(false);
      expect(res.initialized).toBe(false);
      expect(res.promptedForCreationOrCopy).toBe(false);
      expect(writes).toHaveLength(0);
      expect(pages.has('ops/tasks')).toBe(false);
    }

    // (a2) Absent canonical ops/tasks, WITH legacy ops/tasks.md, read-only review -> 0 writes, no copy/creation request
    {
      const pages = new Map<string, string>([['ops/tasks.md', LEGACY_TASKS]]);
      const writes: MockWrite[] = [];
      const res = runDailyTaskManagerStep(policy, pages, writes, { action: 'review' });
      expect(res.saved).toBe(false);
      expect(res.initialized).toBe(false);
      expect(res.promptedForCreationOrCopy).toBe(false);
      expect(writes).toHaveLength(0);
      expect(pages.has('ops/tasks')).toBe(false);
      expect(pages.get('ops/tasks.md')).toBe(LEGACY_TASKS);
    }

    // (b) Invalid add (blank description or malformed due date), both with and without legacy data -> 0 writes before init
    for (const seed of [[], [['ops/tasks.md', LEGACY_TASKS]]] as Array<Array<[string, string]>>) {
      for (const badInput of [
        { action: 'add' as const, description: '   ', authorized: true },
        { action: 'add' as const, description: 'Renew acme-example contract', due: 'not-a-date', authorized: true },
      ]) {
        const pages = new Map<string, string>(seed);
        const writes: MockWrite[] = [];
        const res = runDailyTaskManagerStep(policy, pages, writes, badInput);
        expect(res.status).toBe('invalid');
        expect(res.saved).toBe(false);
        expect(writes).toHaveLength(0);
        expect(pages.has('ops/tasks')).toBe(false);
      }
    }

    // (c) Valid add on absent canonical ops/tasks with legacy ops/tasks.md:
    //     unauthorized -> needs_confirmation with 0 writes;
    //     authorized -> exactly ONE put_page("ops/tasks") write preserving legacy tasks and leaving ops/tasks.md intact
    {
      const pages = new Map<string, string>([['ops/tasks.md', LEGACY_TASKS]]);
      const writes: MockWrite[] = [];

      const unauth = runDailyTaskManagerStep(policy, pages, writes, {
        action: 'add',
        description: 'Renew acme-example contract',
        priority: 'P2',
        due: '2026-12-21',
        authorized: false,
      });
      expect(unauth.status).toBe('needs_confirmation');
      expect(unauth.saved).toBe(false);
      expect(writes).toHaveLength(0);
      expect(pages.has('ops/tasks')).toBe(false);

      const auth = runDailyTaskManagerStep(policy, pages, writes, {
        action: 'add',
        description: 'Renew acme-example contract',
        priority: 'P2',
        due: '2026-12-21',
        authorized: true,
      });
      expect(auth.status).toBe('ok');
      expect(auth.saved).toBe(true);
      expect(auth.initialized).toBe(true);
      expect(auth.taskId).toBe('t-20261214-02');
      const putWrites = writes.filter((w) => w.op === 'put_page');
      expect(putWrites).toHaveLength(1);
      expect(putWrites[0]?.slug).toBe('ops/tasks');
      expect(pages.get('ops/tasks')).toContain('Send quarterly invoice to acme-example');
      expect(pages.get('ops/tasks')).toContain('<!-- id: t-20261214-02 --> Renew acme-example contract (due: 2026-12-21)');
      expect(pages.get('ops/tasks.md')).toBe(LEGACY_TASKS);
    }

    // (d) Ordinary review on existing canonical ops/tasks -> strictly read-only, 0 writes
    {
      const pages = new Map<string, string>([['ops/tasks', LEGACY_TASKS]]);
      const writes: MockWrite[] = [];
      const res = runDailyTaskManagerStep(policy, pages, writes, { action: 'review' });
      expect(res.status).toBe('ok');
      expect(res.saved).toBe(false);
      expect(res.promptedForCreationOrCopy).toBe(false);
      expect(writes).toHaveLength(0);
      expect(pages.get('ops/tasks')).toBe(LEGACY_TASKS);
      expect(res.tasks).toEqual(['- [ ] <!-- id: t-20261214-01 --> Send quarterly invoice to acme-example']);
    }
  });

  test('negative control: un-overridden SKILL.md or regressed hardening.md fails policy check and triggers forbidden writes on absent-page review', () => {
    const rawSkill = readFileSync(SKILL_MD, 'utf8');
    const localCtx = { remote: false, scopes: ['read', 'write', 'admin'] } as unknown as OperationContext;
    const loadedBody = getSkillDetail(localCtx, join(ROOT, 'skills'), 'daily-task-manager').body;

    // 1) Stock SKILL.md without auto-inlined hardening.md
    const unoverriddenPolicy = deriveEffectivePolicy(rawSkill);
    expect(unoverriddenPolicy.hasAutoInlinedHardening).toBe(false);
    expect(unoverriddenPolicy.loadCreatesOrCopiesOnMissing).toBe(true);
    const writes1: MockWrite[] = [];
    runDailyTaskManagerStep(unoverriddenPolicy, new Map(), writes1, { action: 'review' });
    expect(writes1.length).toBeGreaterThan(0);

    // 2) Regressed hardening.md Edge Cases reverting to unconditional "before acting"
    const regressedEdgeBody = loadedBody.replace(
      /- \*\*First run \(authorized valid `add` only\):\*\*[\s\S]*?(?=\n- \*\*Page identifier:)/,
      '- **First run:** page missing -> carry the tasks over from `ops/tasks.md` if that page exists and leave the old page in place, else create from template, before acting; `status: ok`, note "initialized".',
    );
    const regressedEdgePolicy = deriveEffectivePolicy(regressedEdgeBody);
    expect(regressedEdgePolicy.edgeCasesInitBeforeActing).toBe(true);
    const writes2: MockWrite[] = [];
    runDailyTaskManagerStep(regressedEdgePolicy, new Map(), writes2, { action: 'review' });
    expect(writes2.length).toBeGreaterThan(0);
  });
});
