/**
 * The extract_atoms backlog statements of src/core/engine-sql/atom-backlog.ts keep the exact statement text
 * `countExtractAtomsBacklog` composed before they moved. The donor file's other pins (alias counts, type pairs, markdown
 * bodies, hidden-by-prefix, image holds, projection backlog; cut 5.2) are not on master and are not ported here.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each constant statement equals the text the composed original produced for the same inputs.
 *  - Regression: a drifted constant (a lost predicate, a changed limit or order) changes what doctor and the drain count
 *    on PGLite and Postgres, and the Rust arm would then be compared against the wrong text.
 *  - Why existing coverage misses it: the parity case compares engines on seeded rows, not the text against the builder.
 *  - Seam: none (pure).
 */
import { describe, expect, test } from 'bun:test';
import {
  ATOM_BACKLOG_ALL_CONNECTORS_OUT_POLICY_OFF_SQL, ATOM_BACKLOG_ALL_CONNECTORS_OUT_SQL, ATOM_BACKLOG_ALL_POLICY_OFF_SQL, ATOM_BACKLOG_ALL_SQL,
  ATOM_BACKLOG_SCOPED_CONNECTORS_OUT_POLICY_OFF_SQL, ATOM_BACKLOG_SCOPED_CONNECTORS_OUT_SQL, ATOM_BACKLOG_SCOPED_POLICY_OFF_SQL, ATOM_BACKLOG_SCOPED_SQL, RENAMED_REOFFER_SLOT, countAtomExtractionBacklog,
} from '../src/core/engine-sql/atom-backlog.ts';
import { managedAtomDiscoverySql } from '../src/core/persistence/atom-maintenance.ts';
import { connectorAtomExclusion, connectorAtomExclusionSql } from '../src/core/cycle/connector-atoms.ts';
import { heldAtomInputExclusionSql } from '../src/core/cycle/extract-atoms-generation.ts';
import { PAGE_ATOMS_CURRENT_EXCLUSION_SQL, scanStillCurrentSql } from '../src/core/cycle/extract-atoms-page-state.ts';
import { SOURCE_ATOM_OPT_OUT_SQL, SOURCE_ATOM_OPTED_OUT_SQL } from '../src/core/cycle/source-atom-policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';

describe('doctor search SQL text', () => {
  describe('the extract_atoms backlog count', () => {
    // The statement `countExtractAtomsBacklog` composed before it moved (cycle/extract-atoms.ts), with its three local helpers written out.
    const minChars = (param: string) => `(octet_length(p.compiled_truth) >= 4 * ${param} OR (octet_length(p.compiled_truth) >= ${param} AND length(p.compiled_truth) >= ${param}))`;
    const rawHolder = `AND NOT (p.type = 'source' AND COALESCE(p.frontmatter ? 'raw', false))`;
    const scanState = (cap: string) => `AND NOT EXISTS (
  SELECT 1 FROM extract_atoms_page_state scan
  WHERE scan.source_incarnation=(SELECT s.incarnation FROM sources s WHERE s.id=p.source_id)
    AND scan.page_id=p.id AND scan.content_hash=p.content_hash
    AND (scan.tombstoned OR scan.partial_input_chars >= ${cap})
    AND ${scanStillCurrentSql('scan')}
)`;
    const original = (scoped: boolean, connectorExclusion: string, holdParam: string, policy = SOURCE_ATOM_OPT_OUT_SQL) => scoped
      ? `SELECT COUNT(*) AS cnt FROM pages p
         WHERE p.source_id = $1
           AND p.type = ANY($2::text[])
           AND p.deleted_at IS NULL
           AND p.content_hash IS NOT NULL
           AND COALESCE(p.frontmatter->>'imported_from',   '') <> 'markdown-greenfield'
           AND COALESCE(p.frontmatter->>'dream_generated', '') <> 'true'
           ${rawHolder}
           AND ${minChars('$3')}
           AND ((TRUE ${managedAtomDiscoverySql('$4::integer')}
           ${scanState('$4::integer')}
           ${PAGE_ATOMS_CURRENT_EXCLUSION_SQL}) OR ${RENAMED_REOFFER_SLOT})
           ${connectorExclusion}
           ${policy}
           ${heldAtomInputExclusionSql(holdParam)}`
      : `SELECT COUNT(*) AS cnt FROM pages p
         WHERE p.type = ANY($1::text[])
           AND p.deleted_at IS NULL
           AND p.content_hash IS NOT NULL
           AND COALESCE(p.frontmatter->>'imported_from',   '') <> 'markdown-greenfield'
           AND COALESCE(p.frontmatter->>'dream_generated', '') <> 'true'
           ${rawHolder}
           AND ${minChars('$2')}
           AND ((TRUE ${managedAtomDiscoverySql('$3::integer')}
           ${scanState('$3::integer')}
           ${PAGE_ATOMS_CURRENT_EXCLUSION_SQL}) OR ${RENAMED_REOFFER_SLOT})
           ${connectorExclusion}
           ${policy}
           ${heldAtomInputExclusionSql(holdParam)}`;
    const engineWith = (flag: string | null) => ({ getConfig: async () => flag }) as unknown as BrainEngine;

    test('the constants equal the composed statement, the connector lists bound instead of spliced', async () => {
      const enabled = await connectorAtomExclusionSql(engineWith(null));
      const optedOut = await connectorAtomExclusionSql(engineWith('false'));
      // A page whose frontmatter says `extract_atoms: false` is never extracted nor counted (#10032), opted out of connector pages or not.
      expect(enabled).toBe("AND COALESCE(p.frontmatter->>'extract_atoms', '') <> 'false'");
      // The opted-out clause differs from the old one only in its two lists, which are now bound arrays.
      const bound = (scoped: boolean) => optedOut
        .replace(/p\.type IN \('email','meeting'\)/, `p.type = ANY($${scoped ? 5 : 4}::text[])`)
        .replace(/cs\.config->>'kind' IN \([^)]*\)/, `cs.config->>'kind' = ANY($${scoped ? 6 : 5}::text[])`);
      expect(bound(true)).not.toContain(' IN (');
      expect<string>(ATOM_BACKLOG_SCOPED_SQL).toBe(original(true, enabled, '$5'));
      expect<string>(ATOM_BACKLOG_ALL_SQL).toBe(original(false, enabled, '$4'));
      expect<string>(ATOM_BACKLOG_SCOPED_CONNECTORS_OUT_SQL).toBe(original(true, bound(true), '$7'));
      expect<string>(ATOM_BACKLOG_ALL_CONNECTORS_OUT_SQL).toBe(original(false, bound(false), '$6'));
      // #9888: the `excluded` twins differ only in the source opt-out clause, inverted.
      expect<string>(ATOM_BACKLOG_SCOPED_POLICY_OFF_SQL).toBe(original(true, enabled, '$5', SOURCE_ATOM_OPTED_OUT_SQL));
      expect<string>(ATOM_BACKLOG_ALL_POLICY_OFF_SQL).toBe(original(false, enabled, '$4', SOURCE_ATOM_OPTED_OUT_SQL));
      expect<string>(ATOM_BACKLOG_SCOPED_CONNECTORS_OUT_POLICY_OFF_SQL).toBe(original(true, bound(true), '$7', SOURCE_ATOM_OPTED_OUT_SQL));
      expect<string>(ATOM_BACKLOG_ALL_CONNECTORS_OUT_POLICY_OFF_SQL).toBe(original(false, bound(false), '$6', SOURCE_ATOM_OPTED_OUT_SQL));
    });

    test('the connector opt-out passes the page types and source kinds the old clause listed', async () => {
      expect(await connectorAtomExclusion(engineWith(null))).toBeNull();
      const exclusion = await connectorAtomExclusion(engineWith('off'));
      const sql = await connectorAtomExclusionSql(engineWith('off'));
      expect(exclusion!.pageTypes.map((t) => `'${t}'`).join(',')).toBe(/p\.type IN \(([^)]*)\)/.exec(sql)![1]);
      expect(exclusion!.sourceKinds.map((k) => `'${k}'`).join(',')).toBe(/cs\.config->>'kind' IN \(([^)]*)\)/.exec(sql)![1]);
    });

    test('the count binds its parameters in the statement order and reads the count', async () => {
      const seen: Array<{ text: string; params: unknown[] }> = [];
      const raw = (async (text: string, params?: unknown[]) => { seen.push({ text, params: params ?? [] }); return [{ cnt: '7' }]; }) as never;
      const base = { types: ['note'], minChars: 500, maxInputChars: 1000 };
      const connectors = { pageTypes: ['email'], sourceKinds: ['google'] };
      const holdIds = ['hold-a'];
      expect(await countAtomExtractionBacklog(raw, { ...base, sourceId: 'a', connectorExclusion: null, holdIds })).toBe(7);
      await countAtomExtractionBacklog(raw, { ...base, sourceId: null, connectorExclusion: null, holdIds });
      await countAtomExtractionBacklog(raw, { ...base, sourceId: 'a', connectorExclusion: connectors, holdIds });
      await countAtomExtractionBacklog(raw, { ...base, sourceId: null, connectorExclusion: connectors, holdIds });
      expect(seen).toEqual([
        { text: ATOM_BACKLOG_SCOPED_SQL, params: ['a', ['note'], 500, 1000, ['hold-a']] },
        { text: ATOM_BACKLOG_ALL_SQL, params: [['note'], 500, 1000, ['hold-a']] },
        { text: ATOM_BACKLOG_SCOPED_CONNECTORS_OUT_SQL, params: ['a', ['note'], 500, 1000, ['email'], ['google'], ['hold-a']] },
        { text: ATOM_BACKLOG_ALL_CONNECTORS_OUT_SQL, params: [['note'], 500, 1000, ['email'], ['google'], ['hold-a']] },
      ]);
    });

    test('renamedReoffer replaces the slot in every statement, `$` sequences untouched (GST-4061)', async () => {
      const seen: string[] = [];
      const raw = (async (text: string) => { seen.push(text); return [{ cnt: '1' }]; }) as never;
      const base = { types: ['note'], minChars: 500, maxInputChars: 1000, holdIds: ['h'], renamedReoffer: "(p.slug = '$1' AND TRUE)" };
      const connectors = { pageTypes: ['email'], sourceKinds: ['google'] };
      for (const sourcePolicy of ['apply', 'excluded'] as const) {
        for (const sourceId of ['a', null]) {
          for (const connectorExclusion of [null, connectors]) await countAtomExtractionBacklog(raw, { ...base, sourcePolicy, sourceId, connectorExclusion });
        }
      }
      expect(seen).toHaveLength(8);
      for (const text of seen) {
        expect(text).not.toContain(RENAMED_REOFFER_SLOT);
        expect(text).toContain("OR (p.slug = '$1' AND TRUE))");
      }
    });

    test('sourcePolicy: excluded selects the opted-out twin with the same parameters (#9888)', async () => {
      const seen: Array<{ text: string; params: unknown[] }> = [];
      const raw = (async (text: string, params?: unknown[]) => { seen.push({ text, params: params ?? [] }); return [{ cnt: '3' }]; }) as never;
      const base = { types: ['note'], minChars: 500, maxInputChars: 1000, sourcePolicy: 'excluded' as const, holdIds: ['hold-a'] };
      const connectors = { pageTypes: ['email'], sourceKinds: ['google'] };
      expect(await countAtomExtractionBacklog(raw, { ...base, sourceId: 'a', connectorExclusion: null })).toBe(3);
      await countAtomExtractionBacklog(raw, { ...base, sourceId: null, connectorExclusion: null });
      await countAtomExtractionBacklog(raw, { ...base, sourceId: 'a', connectorExclusion: connectors });
      await countAtomExtractionBacklog(raw, { ...base, sourceId: null, connectorExclusion: connectors });
      expect(seen.map((s) => s.text)).toEqual([ATOM_BACKLOG_SCOPED_POLICY_OFF_SQL, ATOM_BACKLOG_ALL_POLICY_OFF_SQL,
        ATOM_BACKLOG_SCOPED_CONNECTORS_OUT_POLICY_OFF_SQL, ATOM_BACKLOG_ALL_CONNECTORS_OUT_POLICY_OFF_SQL]);
    });
  });
});
