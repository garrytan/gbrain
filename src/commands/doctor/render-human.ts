import type { Check } from '../doctor.ts';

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
