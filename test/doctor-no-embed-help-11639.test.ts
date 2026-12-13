/**
 * #11639: both doctor help surfaces said --no-embed means "no paid embeddings", but repairMayEmbed keeps the repairs
 * declared `embeds: 'effect'` (timeline, visibility, ...) paid under --no-embed: their page publications re-embed.
 *
 * 1. Protects: `gbrain doctor --help` and the remediation help say which repairs still embed under --no-embed.
 * 2. Fails when: either help promises no paid embeddings while an effect kind may still embed.
 * 3. Real seams: the curated help spec, REMEDIATE_HELP and the repair registry. No database, no network.
 */
import { expect, test } from 'bun:test';
import { help } from '../src/cli/help/doctor.ts';
import { REMEDIATE_HELP } from '../src/commands/doctor/remediate.ts';
import { REPAIR_REGISTRY, repairMayEmbed } from '../src/core/repair/registry.ts';

const effect = REPAIR_REGISTRY.filter(spec => spec.embeds === 'effect');

test('effect repairs may still embed under --no-embed; inline ones may not', () => {
  expect(effect.map(s => s.kind)).toContain('timeline');
  expect(effect.every(spec => repairMayEmbed(spec, true))).toBe(true);
  expect(REPAIR_REGISTRY.filter(s => s.embeds === 'inline').some(spec => repairMayEmbed(spec, true))).toBe(false);
});

test('both help surfaces disclose that republishing repairs still embed', () => {
  const flag = help.flags?.find(f => f.name === '--no-embed')?.desc ?? '';
  const line = REMEDIATE_HELP.slice(REMEDIATE_HELP.indexOf('--no-embed  ')).split('\n  --')[0]!.replace(/\s+/g, ' ');
  for (const text of [flag, line]) {
    expect(text).not.toContain('no paid embeddings');
    expect(text).toContain('timeline');
    expect(text).toContain('re-embed');
  }
});
