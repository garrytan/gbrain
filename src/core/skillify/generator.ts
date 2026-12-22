/**
 * skillify/generator.ts — pure file-tree generator for `gbrain skillify scaffold`.
 *
 * Takes a scaffold spec + target skillsDir and returns the list of
 * files that would be written (dry-run) or writes them (apply).
 *
 * Idempotency contract (D-CX-7): `--force` regenerates STUB files
 * but NEVER re-appends resolver rows if a row for this skill path
 * already exists. The resolver row append is idempotent by content.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { acquireFileLock, workspaceLockPath } from '../skillpack/file-lock.ts';
import { dirname, join } from 'path';
import { assertLegacySkillFilesystemWrite } from '../skillpack/writer-guard.ts';

import {
  resolverRow,
  routingEvalTemplate,
  scriptTemplate,
  skillMdTemplate,
  testTemplate,
  type ScaffoldVars,
} from './templates.ts';
import { findResolverFile, RESOLVER_FILENAMES_LABEL } from '../resolver-filenames.ts';
import { assertNotLossyRewrite } from '../lossy-rewrite.ts';

export interface ScaffoldPlan {
  files: Array<{ path: string; kind: 'new' | 'overwrite' | 'append'; content: string }>;
  resolverFile: string | null;
  resolverAppend: string | null; // null when row already present (idempotent)
  /** What a scaffold outside a project layout leaves out (gskills G5): the repo test stub and the resolver row. */
  skipped: string[];
}

export interface ScaffoldOptions {
  /** Absolute path to the target `skills/` dir. */
  skillsDir: string;
  /** Scaffold variables (name, description, triggers, etc.). */
  vars: ScaffoldVars;
  /**
   * Repo root for the `test/` and `scripts/` directories. Falls back
   * to `dirname(skillsDir)` when unset. Tests pass explicit values.
   */
  repoRoot?: string;
  /** When true, overwrite existing skill files. Per-file (D-CX-7). */
  force?: boolean;
  /**
   * False for a folder a harness loads by itself (~/.claude/skills, ~/.agents/skills) or skills.save_dir:
   * only the skill's own files are planned, never a test/ stub or a resolver row. Default true.
   */
  projectLayout?: boolean;
}

const SKILL_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export class SkillifyScaffoldError extends Error {
  constructor(
    message: string,
    public code:
      | 'invalid_name'
      | 'exists'
      | 'no_resolver'
      | 'write_failed',
  ) {
    super(message);
    this.name = 'SkillifyScaffoldError';
  }
}

/**
 * Build the list of files + the resolver-append string without doing
 * any I/O that writes. Callers can preview via dry-run, then pass the
 * same inputs to `applyScaffold`.
 */
export function planScaffold(opts: ScaffoldOptions): ScaffoldPlan {
  const { vars, skillsDir } = opts;
  if (!SKILL_NAME_PATTERN.test(vars.name)) {
    throw new SkillifyScaffoldError(
      `'${vars.name}' is not a valid skill name. Must be lowercase-kebab-case (examples: webhook-verify, context-now).`,
      'invalid_name',
    );
  }

  const repoRoot = opts.repoRoot ?? dirname(skillsDir);
  const skillDir = join(skillsDir, vars.name);
  const skillMdPath = join(skillDir, 'SKILL.md');
  const scriptPath = join(skillDir, 'scripts', `${vars.name}.mjs`);
  const routingEvalPath = join(skillDir, 'routing-eval.jsonl');
  const testPath = join(repoRoot, 'test', `${vars.name}.test.ts`);

  const files: ScaffoldPlan['files'] = [];

  const want = (path: string, content: string) => {
    if (existsSync(path)) {
      if (!opts.force) {
        throw new SkillifyScaffoldError(
          `'${path}' already exists. Pass --force to regenerate stubs (destructive to any local edits), or edit the file directly.`,
          'exists',
        );
      }
      files.push({ path, kind: 'overwrite', content });
    } else {
      files.push({ path, kind: 'new', content });
    }
  };

  want(skillMdPath, skillMdTemplate(vars));
  want(scriptPath, scriptTemplate(vars));
  want(routingEvalPath, routingEvalTemplate(vars));
  if (opts.projectLayout === false) return { files, resolverFile: null, resolverAppend: null, skipped: [testPath, 'resolver row'] };
  want(testPath, testTemplate(vars));

  // Resolver row — append to whichever file exists; `null` both fields
  // if no resolver exists (caller handles setup error).
  const resolverFile =
    findResolverFile(skillsDir) ?? findResolverFile(dirname(skillsDir));
  let resolverAppend: string | null = null;
  if (resolverFile) {
    const existingRow = detectExistingResolverRow(resolverFile, vars.name);
    if (!existingRow) {
      resolverAppend = buildResolverAppend(resolverFile, vars);
    }
  }

  return { files, resolverFile, resolverAppend, skipped: [] };
}

/**
 * Check whether the resolver already references `skills/<name>/SKILL.md`
 * in ANY form: backticked (`skills/foo/SKILL.md`), single-quoted
 * ('skills/foo/SKILL.md'), double-quoted ("skills/foo/SKILL.md"), or
 * bare (skills/foo/SKILL.md surrounded by non-word chars).
 *
 * Idempotency contract — if any form is present, we never re-append a
 * row for this skill, even with --force. This is broader than the
 * original backtick-only match: users who hand-edit the resolver to
 * normalize formatting (drop backticks, use quotes, etc.) should not
 * cause duplicate rows on the next scaffold --force.
 */
function detectExistingResolverRow(resolverFile: string, name: string): boolean {
  let content: string;
  try {
    content = readFileSync(resolverFile, 'utf-8');
  } catch {
    return false;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match the path with any common delimiter on either side: backtick,
  // single quote, double quote, parenthesis, whitespace, start/end of
  // line. The `(?:^|...)` and `(?:$|...)` anchors ensure we don't
  // false-match on something like "skills/foo-bar/SKILL.md" when
  // looking for "foo".
  const re = new RegExp(
    `(?:^|[\`'"\\s\\(\\[])skills\\/${escaped}\\/SKILL\\.md(?:[\`'"\\s\\)\\]]|$)`,
    'm',
  );
  return re.test(content);
}

function buildResolverAppend(resolverFile: string, vars: ScaffoldVars): string {
  // Append under a `## Uncategorized` section. If the section already
  // exists, just add the row; otherwise create the section.
  let content: string;
  try {
    content = readFileSync(resolverFile, 'utf-8');
  } catch {
    content = '';
  }

  const row = resolverRow(vars);
  const hasUncategorized = /^## Uncategorized\s*$/m.test(content);
  if (hasUncategorized) {
    return '\n' + row + '\n';
  }
  const needsLeadingNewline = content.endsWith('\n') ? '' : '\n';
  return (
    needsLeadingNewline +
    '\n## Uncategorized\n\n| Trigger | Skill |\n|---------|-------|\n' +
    row +
    '\n'
  );
}

/**
 * Apply a previously-computed ScaffoldPlan. I/O only — no planning.
 * Callers that want dry-run behavior should skip this call entirely
 * and just render the plan.
 */
export function applyScaffold(plan: Omit<ScaffoldPlan, 'skipped'>): void {
  writeScaffoldFiles(plan);
  if (plan.resolverFile && plan.resolverAppend !== null) {
    const current = existsSync(plan.resolverFile)
      ? readFileSync(plan.resolverFile, 'utf-8')
      : '';
    assertLegacySkillFilesystemWrite(plan.resolverFile);
    writeFileSync(plan.resolverFile, current + plan.resolverAppend);
  }
}

/** A new file is created exclusively, so two scaffolds of one name never overwrite each other; --force overwrites. */
function writeScaffoldFiles(plan: Omit<ScaffoldPlan, 'skipped'>): void {
  for (const f of plan.files) assertLegacySkillFilesystemWrite(f.path);
  if (plan.resolverFile && plan.resolverAppend !== null) {
    assertLegacySkillFilesystemWrite(plan.resolverFile);
    if (existsSync(plan.resolverFile)) assertNotLossyRewrite(plan.resolverFile, readFileSync(plan.resolverFile, 'utf-8'));
  }
  let current = '';
  const created: string[] = [];
  try {
    for (const f of plan.files) {
      current = f.path;
      assertLegacySkillFilesystemWrite(f.path);
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.path, f.content, { flag: f.kind === 'new' ? 'wx' : 'w' });
      if (f.kind === 'new') created.push(f.path);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    for (const p of created) rmSync(p, { force: true });
    throw new SkillifyScaffoldError(`'${current}' appeared while scaffolding (another scaffold of the same skill?). Pass --force to regenerate stubs, or edit the file directly.`, 'exists');
  }
}

/**
 * The CLI's apply (gskills G5): on a project path the files and the resolver row both under the skillpack workspace lock
 * (so it serializes with skillpack installs), with the row's presence and text recomputed under the lock.
 * Returns whether a row was appended.
 */
export async function applyScaffoldLocked(plan: Omit<ScaffoldPlan, 'skipped'>, skillsDir: string, vars: ScaffoldVars): Promise<boolean> {
  if (!plan.resolverFile || plan.resolverAppend === null) {
    writeScaffoldFiles(plan);
    return false;
  }
  const lock = await acquireFileLock(workspaceLockPath(skillsDir), { code: 'skillpack_workspace_locked' });
  try {
    writeScaffoldFiles(plan);
    if (detectExistingResolverRow(plan.resolverFile, vars.name)) return false;
    const append = buildResolverAppend(plan.resolverFile, vars);
    const current = existsSync(plan.resolverFile) ? readFileSync(plan.resolverFile, 'utf-8') : '';
    assertLegacySkillFilesystemWrite(plan.resolverFile);
    writeFileSync(plan.resolverFile, current + append);
    return true;
  } finally {
    lock.release();
  }
}

export { SKILL_NAME_PATTERN };
