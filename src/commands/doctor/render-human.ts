import type { Check } from '../doctor.ts';

export function explicitlyRequestedChecks(args: readonly string[]): ReadonlySet<string> | undefined {
  const names = new Set<string>();
  if (args.includes('--probe')) names.add('embedding_provider');
  if (args.includes('--probe-pglite')) names.add('pglite_scratch_probe');
  if (args.includes('--fix')) {
    names.add('stale_locks');
    names.add('belief_ledger_coverage');
    names.add('resolver_health');
    names.add('skill_brain_first');
  }
  if (args.includes('--index-audit')) names.add('index_audit');
  if (args.includes('--content-audit')) {
    names.add('oversized_pages');
    names.add('scraper_junk_pages');
    names.add('content_sanity_audit_recent');
  }
  return names.size > 0 ? names : undefined;
}

export function printDoctorCheckLines(
  checks: readonly Check[],
  showAll: boolean,
  formatFix: (fix: Check['fix']) => string | null,
  alwaysShow?: ReadonlySet<string>,
): void {
  const visible = showAll
    ? checks
    : checks.filter((c) => c.status !== 'ok' || (c.issues?.length ?? 0) > 0 || Boolean(alwaysShow?.has(c.name)));

  for (const c of visible) {
    const icon = c.status === 'ok' ? (c.severity === 'info' ? 'INFO' : 'OK') : c.status === 'warn' ? 'WARN' : 'FAIL';
    console.log(`  [${icon}] ${c.name}: ${c.message}`);
    const fix = c.status === 'ok' ? null : formatFix(c.fix);
    if (fix) console.log(`    Fix: ${fix}`);
    if (c.issues) {
      for (const issue of c.issues) {
        console.log(`    → ${issue.type.toUpperCase()}: ${issue.skill}`);
        console.log(`      ACTION: ${issue.action}`);
      }
    }
  }

  if (!showAll) {
    const hidden = checks.length - visible.length;
    if (hidden > 0) {
      console.log(`  ${hidden} passing, info, or skipped ${hidden === 1 ? 'check' : 'checks'} hidden (${checks.length} total) — re-run with \`--verbose\` to list all checks.`);
    }
  }
}
