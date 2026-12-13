/**
 * #11532: doctor's skill resolver check went silent on an unreadable config.json when nothing else of the resolver
 * existed yet (no hook, no catalog, no lane log): skillResolverView returned null before the
 * skill_resolver_config_unreadable warning could be built.
 *
 * 1. Protects: an unparseable config.json warns with skill_resolver_config_unreadable even in an otherwise empty home.
 * 2. Fails when: the view's nothing-exists shortcut returns null for an unreadable config again.
 * 3. Writes a scratch home only; no network. A home with no config file still reports nothing.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillResolverCheck, skillResolverView } from '../src/commands/doctor/checks/skill-resolver.ts';

const scratch: string[] = [];
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });
const emptyHome = () => { const d = mkdtempSync(join(tmpdir(), 'sklane-unreadable-')); scratch.push(d); return d; };

describe('skill resolver check in a home with nothing else', () => {
  test('an unparseable config.json warns skill_resolver_config_unreadable', async () => {
    const home = emptyHome();
    writeFileSync(join(home, 'config.json'), '{');
    const check = skillResolverCheck(await skillResolverView(home));
    expect(check?.status).toBe('warn');
    expect((check?.details as { code?: string } | undefined)?.code).toBe('skill_resolver_config_unreadable');
  });

  test('a config that is not a JSON object warns the same way', async () => {
    const home = emptyHome();
    writeFileSync(join(home, 'config.json'), '[]');
    expect((skillResolverCheck(await skillResolverView(home))?.details as { code?: string } | undefined)?.code).toBe('skill_resolver_config_unreadable');
  });

  test('no config file and nothing else reports nothing', async () => {
    expect(skillResolverCheck(await skillResolverView(emptyHome()))).toBeNull();
  });
});
