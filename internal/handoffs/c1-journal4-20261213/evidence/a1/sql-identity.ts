import { EFFECT_RECOVERIES_SQL, GATED_MIRROR_REQUESTS_SQL } from '/var/tmp/c1/wt/src/core/engine-sql/persistence-effect-scans.ts';
import { execSync } from 'node:child_process';
const show = (p: string) => execSync(`git -C /var/tmp/c1/wt show 8cc3a75301:${p}`, { encoding: 'utf8' });
const oldRecovery = show('src/core/persistence/effect-recovery-scan.ts');
const oldGate = show('src/core/persistence/segmented-mirror-gate.ts');
const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex').slice(0, 16);
for (const [name, text, src] of [['EFFECT_RECOVERIES_SQL', EFFECT_RECOVERIES_SQL, oldRecovery], ['GATED_MIRROR_REQUESTS_SQL', GATED_MIRROR_REQUESTS_SQL, oldGate]] as const) {
  console.log(`${name}: ${text.length} bytes sha256/16=${sha(text)} occurs-verbatim-in-8cc3a75301-caller=${src.split(text).length - 1}`);
}
