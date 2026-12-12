import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_PHASES } from '../src/core/cycle.ts';
import { MANAGED_PHASE_TABLE } from '../src/core/cycle/phase-table.ts';
import { BACKGROUND_CHAT_PRODUCERS } from '../src/core/background-chat-registry.ts';

const ROOT = join(import.meta.dir, '..');
const GUARD_MARKERS = [
  'background-chat-policy',
  'backgroundChatPermittedSql',
  'checkBackgroundChatSource',
  'checkBackgroundChatSources',
  'listPermittedBackgroundChatSources',
  'intersectBackgroundChatScope',
  'withBackgroundChatPreflight',
  'sourceAtomPolicySkip',
  'source-atom-policy',
  'synthesize-background-chat',
  'import-background-chat',
  'subagent-background-chat',
  'skillopt/background-chat',
  './background-chat.ts',
  'unattended: true',
  'isAIInvocationPolicyError',
];

describe('background_chat cycle-phase registry (PR 1)', () => {
  test('matches ALL_PHASES and MANAGED_PHASE_TABLE 1:1 (exact 34-phase set equality)', () => {
    const registryKeys = Object.keys(BACKGROUND_CHAT_PRODUCERS.phases).sort();
    const allPhases = [...ALL_PHASES].sort();
    const managedKeys = Object.keys(MANAGED_PHASE_TABLE).sort();

    expect(registryKeys).toEqual(allPhases);
    expect(registryKeys).toEqual(managedKeys);
    expect(registryKeys.length).toBe(34);
  });

  test('exact disposition breakdown: 19 guarded, 1 delegates_guarded (sync), 14 none', () => {
    const entries = Object.entries(BACKGROUND_CHAT_PRODUCERS.phases);
    const guarded = entries.filter(([, v]) => v.policy === 'guarded').map(([k]) => k);
    const delegated = entries.filter(([, v]) => v.policy === 'delegates_guarded').map(([k]) => k);
    const none = entries.filter(([, v]) => v.policy === 'none').map(([k]) => k);

    expect(guarded.length).toBe(19);
    expect(delegated).toEqual(['sync']);
    expect(none.length).toBe(14);
  });

  test('every guarded/delegated site exists and references a background-chat guard, and every none entry states why', () => {
    // test-reads-source-ok[structural]: pins the registry entries against live files so new phases or removed guards cannot drift silently.
    for (const [phase, entry] of Object.entries(BACKGROUND_CHAT_PRODUCERS.phases)) {
      if (entry.policy === 'none') {
        expect({ phase, reasonLen: entry.reason.length > 20 }).toEqual({ phase, reasonLen: true });
        continue;
      }
      expect({ phase, hasSites: entry.sites.length > 0 }).toEqual({ phase, hasSites: true });
      for (const site of entry.sites) {
        const full = join(ROOT, site);
        expect({ phase, site, exists: existsSync(full) }).toEqual({ phase, site, exists: true });
        const content = readFileSync(full, 'utf8');
        const referencesGuard = GUARD_MARKERS.some(marker => content.includes(marker));
        expect({ phase, site, referencesGuard }).toEqual({ phase, site, referencesGuard: true });
      }
    }
  });
});
