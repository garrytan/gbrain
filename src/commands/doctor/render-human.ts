import type { Check } from '../doctor.ts';

export function printDoctorCheckLines(
  checks: readonly Check[],
  showAll: boolean,
  formatFix: (fix: Check['fix']) => string | null,
): void {
  const visible = showAll ? checks : checks.filter((c) => c.status !== 'ok');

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
      const infoHidden = checks.filter((c) => c.status === 'ok' && c.severity === 'info').length;
      const okHidden = hidden - infoHidden;
      const parts = [`${okHidden} passed`];
      if (infoHidden > 0) parts.push(`${infoHidden} info/not-applicable`);
      console.log(`  ${parts.join(', ')} (${checks.length} total) — run \`gbrain doctor --verbose\` to list all checks.`);
    }
  }
}
