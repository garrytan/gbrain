#!/usr/bin/env bun
/**
 * check:resolver — every bundled skill is reachable from the resolver, with no overlap, gap or repeated rule.
 *
 * Runs `gbrain check-resolvable --strict --json` over skills/ and prints its
 * issues. Exit 0 clean, 1 with issues (shown by `bun run verify`, not
 * blocking), 2 when the command gave no report or could not run its filing
 * audit (that stops verify).
 * Seam: GBRAIN_GUARD_ROOT (tree root; the CLI is always this checkout's).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Envelope } from '../src/commands/check-resolvable.ts';
import { shownLine } from './lib/check-shown.ts';

const REPO = resolve(import.meta.dir, '..');

function main(root = resolve(process.env.GBRAIN_GUARD_ROOT || REPO)): number {
  const skills = join(root, 'skills');
  if (!existsSync(skills)) {
    console.error(`FAIL: no skills/ directory under ${root}`);
    return 1;
  }
  const r = spawnSync(process.execPath, [join(REPO, 'src/cli.ts'), 'check-resolvable', '--strict', '--json', '--skills-dir', skills], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let env: Envelope | null = null;
  try { env = JSON.parse(r.stdout); } catch { /* reported below */ }
  if (r.status === 0 && env?.ok && env.report) {
    console.log(`resolver_health: OK — ${env.report.summary.total_skills} skills, all reachable`);
    return 0;
  }
  const issues = env?.report ? [...env.report.errors, ...env.report.warnings] : [];
  if (r.status !== 1 || env?.ok !== false || issues.length === 0) {
    console.error(`FAIL: gbrain check-resolvable gave no report (exit ${r.status ?? r.signal}).`);
    console.error(`${r.stdout}${r.stderr}`.trim());
    return 2;
  }
  console.error(`resolver_health: FAIL — ${issues.length} issue(s) in skills/`);
  for (const i of issues) console.error(`  • ${i.type.padEnd(18)} ${i.skill.padEnd(24)} ${i.action}`);
  // check-resolvable reports a filing audit that could not load its rules as one more issue.
  if (issues.some(i => i.skill === 'brain-filing-rules' && i.message.endsWith('failed to load'))) return 2;
  console.error(shownLine('apply the action named for each skill, then bun run check:resolver'));
  return 1;
}

if (import.meta.main) process.exit(main());
