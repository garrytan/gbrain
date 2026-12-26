/**
 * GBRA-108 design 1: which call sites read through the remote read floor.
 * 1. Protects: a remote read gate that is not caller-aware uses remoteReadFloorSql / remoteProvenanceFloorSql, which keep
 *    a labelled-only caller to pages that name it; only the write-side, maintenance, egress and classification sites
 *    listed here keep the plain privatePagesFilterFragment / privateProvenanceFilterFragment, each with its reason.
 * 2. Fails when: a new call of either plain fragment appears outside src/core/search/private-visibility.ts without a
 *    row here (use the floor, or add a row with the reason it is not a remote read), a listed site moves to another
 *    function, or the floor stops being byte-identical to the plain fragment for a caller that is not labelled-only.
 * 3. Real seams: the source tree as shipped, and the SQL the helpers emit inside caller records.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { privatePagesFilterFragment, privateProvenanceFilterFragment, remoteProvenanceFloorSql, remoteReadFloorSql, withCallerAccess } from '../src/core/search/private-visibility.ts';

/** file, enclosing top-level declaration, fragment: why it stays plain. */
const PLAIN: Record<string, string> = {
  'src/core/rust-engine/relationship-refresh.ts relationshipRefreshContext privatePagesFilterFragment': 'write-side refresh classification: captures caller-independent origin policy before native link writes; the transaction rebuilds relationship state after mutation and serves no remote reader',
  'src/core/engine-sql/belief-purge-ledger.ts listPurgeCarrierVersions privatePagesFilterFragment': 'purge maintenance: classifies version carriers with the caller-independent world flag under withoutCallerAccess',
  'src/core/engine-sql/list-reads.ts readChatCensusRows privatePagesFilterFragment': 'world census classification: hidePrivate counts world-readable chat pages under withoutCallerAccess, not a caller-specific remote grant',
  'src/core/engine-sql/page-visibility.ts readPageWorldVisible privatePagesFilterFragment': 'world-flag read: renders withoutCallerAccess; this is not the caller read gate',
  'src/core/rust-engine/store-members/belief-purge-ledger.ts listPurgeCarrierVersions privatePagesFilterFragment': 'purge maintenance: native version-carrier world classification renders withoutCallerAccess',
  'src/core/rust-engine/store-members/link-evidence.ts readLinkRelationshipEvidence privatePagesFilterFragment': 'write-side classification: native relationship evidence renders a caller-independent world flag under withoutCallerAccess; this is not a remote caller grant',
  'src/core/rust-engine/store-members/list-reads.ts readChatCensusRows privatePagesFilterFragment': 'world census classification: native hidePrivate predicate renders withoutCallerAccess, matching SQL world counts',
  'src/core/rust-engine/store-members/page-visibility.ts readPageWorldVisible privatePagesFilterFragment': 'world-flag read: explicit restricted anonymous caller replaces ambient access; remote caller gates use readCallerPageAccess',

  'src/core/trust/hidden-inputs.ts hiddenPageSql privatePagesFilterFragment': 'write-side: whether what is made from a page is saved private, under withoutCallerAccess; never a remote read',
  'src/core/trust/hidden-inputs.ts hiddenInputSql privatePagesFilterFragment': 'write-side and maintenance: whether an input of a written page is world-readable, under withoutCallerAccess; never a remote read',
  'src/core/cycle/extract-atoms-page-state.ts renamedPrivateReofferSql privatePagesFilterFragment': 'maintenance: extract_atoms discovery re-offers a page renamed into a private folder; never a remote read',
  'src/core/engine-sql/trust-tier-reads.ts listValidTimeIdentities privatePagesFilterFragment': 'the world flag of the page; the read itself is gated by privatePagesFilterForCaller',
  'src/core/engine-sql/link-temporal.ts readLinkRelationshipEvidence privatePagesFilterFragment': 'write-side: records whether a link origin is public',
  'src/core/engine-sql/belief-state.ts readBeliefStateRows privatePagesFilterFragment': 'the ledger and purge read the stored world visibility, not a caller view',
  'src/commands/sources-add-next.ts noGrantFloorNext privatePagesFilterFragment': 'local CLI hint after sources add; never a remote read',
  'src/core/ai/decide/egress.ts visibleItems privatePagesFilterFragment': 'egress policy: which pages may leave the machine, judged as world',
  'src/core/belief/backfill.ts preparePage privatePagesFilterFragment': 'maintenance: stamps the ledger visibility of each page',
  'src/core/belief/purge.ts registerVersionCarriers privatePagesFilterFragment': 'maintenance: classifies the purged versions',
  'src/core/belief/state.ts readBeliefState privatePagesFilterFragment': 'the ledger and purge read the stored world visibility, not a caller view',
  'src/core/cycle/dream-provenance.ts summaryProvenanceLines privatePagesFilterFragment': 'maintenance: counts only world-visible dream_generated pages under withoutCallerAccess for shared dream summaries; never a remote caller read',
  'src/core/cycle/synthesize-concepts.ts runPhaseSynthesizeConcepts privatePagesFilterFragment': 'dream cycle: marks a concept private when an input is',
  'src/core/engine-sql/identity-decisions.ts listRestrictedIdentityMembers privatePagesFilterFragment': 'write-side: which duplicate-decision members may be written into the home repository, judged as world; local dedupe only',
  'src/core/engine-sql/facts-purge.ts readHeldRowVisibility privatePagesFilterFragment': 'write-side: whether the target page is world (the held-fact move plan read)',
  'src/core/facts/held-fact-move.ts planHeldMoves privatePagesFilterFragment': 'write-side: whether the target page is world',
  'src/core/facts/owned-facts.ts openToAll privatePagesFilterFragment': 'write-side: whether a purge may keep a public fact read from the page, judged as world under withoutCallerAccess; it returns no page to a caller',
  'src/core/facts/slot-tagging.ts tagSlots privatePagesFilterFragment': 'write-side: whether the entity page is world-readable under withoutCallerAccess, so a world fact is not tagged against a private page',
  'src/core/link-relationships.ts refreshRelationships privatePagesFilterFragment': 'write-side: records whether a link origin is public',
  'src/core/link-single-value.ts openOriginsSql privatePagesFilterFragment': 'write-side: whether a relationship may be ended on a page others read, under withoutCallerAccess; never a remote read',
  'src/core/ops/valid-time-read.ts resolveIdentity privatePagesFilterFragment': 'the world flag of the page; the read itself is gated by privatePagesFilterForCaller',
  'src/core/persistence/change-reason.ts pageWorldVisible privatePagesFilterFragment': 'write-side: whether a change reason may be published',
  'src/core/persistence/concept-rebuild.ts ACCESS_SQL privatePagesFilterFragment': 'maintenance: compares a hidden concept\'s access with its rebuild\'s, to refuse a wider one',
  'src/core/persistence/concept-rebuild.ts readHeldConceptRows privatePagesFilterFragment': 'maintenance: classifies a held concept\'s members as private for the purge preview; callers get a count or the local CLI',
  'src/core/schema-pack/page-conversion.ts storedPageSql privatePagesFilterFragment': 'maintenance: the unify-types job keeps a page that is not world-readable, judged as world under withoutCallerAccess, and reports only how many',
  'src/core/persistence/origin-twins.ts readOriginClaimants privatePagesFilterFragment': 'maintenance: classifies twin pages as private',
  'src/core/persistence/rows-behind.ts scanRowsBehind privatePagesFilterFragment': 'maintenance: lineage privacy of rows behind the projection',
  'src/core/persistence/page-move-rows.ts rehomeRows privatePagesFilterFragment': 'write-side: picks the hidden pages whose facts turn private before a move; it returns no rows to a caller',
  'src/core/published-works/linker.ts loadLinkableEntities privatePagesFilterFragment': 'write-side: filters candidate link targets for public catalog Markdown to world-visible pages only',
  'src/core/published-works/linker.ts validateOwnerSlug privatePagesFilterFragment': 'write-side: validates that the configured catalog owner entity is world-visible before writing catalog frontmatter',
  'src/core/persistence/context-facts.ts mayClose privatePagesFilterFragment': 'write-side: picks the private pages whose facts keep the owner-only setting; it returns no rows to a caller',
  'src/core/published-works/sync.ts findExistingUrlCollision privatePagesFilterFragment': 'write-side: detects public URL collisions and validates stored alias targets before emitting catalog related links',
  'src/core/published-works/works-ops.ts worksAdopt privatePagesFilterFragment': 'write-side: verifies the adoption target page is world-visible before copying metadata into a public catalog entry',
};

const DECL = /^(?:export )?(?:async )?function\*?\s+(\w+)|^(?:export )?(?:const|let)\s+(\w+)\s*[=:]/;

function plainSites(): string[] {
  const walk = (d: string): string[] => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  const sites: string[] = [];
  for (const file of walk('src')) {
    if (file === join('src', 'core', 'search', 'private-visibility.ts')) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/\b(privatePagesFilterFragment|privateProvenanceFilterFragment)\(/g)) {
        let fn = '(module)';
        for (let j = i; j >= 0; j--) { const d = lines[j]!.match(DECL); if (d) { fn = d[1] ?? d[2]!; break; } }
        sites.push(file.split('\\').join('/') + ' ' + fn + ' ' + m[1]);
      }
    });
  }
  return [...new Set(sites)].sort();
}

describe('the remote read floor', () => {
  test('every plain fragment call outside private-visibility.ts is a listed write-side, maintenance or classification site', () => {
    const unlisted = plainSites().filter(site => !(site in PLAIN));
    expect({ unlisted, hint: unlisted.length ? 'A remote read gate uses remoteReadFloorSql (pages) or remoteProvenanceFloorSql (facts); add a row to PLAIN only with the reason it is not a remote read.' : '' })
      .toEqual({ unlisted: [], hint: '' });
    expect(Object.keys(PLAIN).filter(site => !plainSites().includes(site))).toEqual([]);
  });

  test('for any caller that is not labelled-only the floor is exactly the plain fragment; a labelled-only caller gets a narrower one', () => {
    const records = [{}, { identity: ['member:alice-example'], applyRemoteReadPolicy: true, hidePrivate: true, privateReadableSources: [] },
      { identity: ['member:alice-example'], lineage: true }, { audienceIdentities: [['member:alice-example'], ['member:bob-example']] }];
    for (const access of records) {
      withCallerAccess(access, () => {
        for (const derived of [false, true]) expect(remoteReadFloorSql('p', derived)).toBe(privatePagesFilterFragment('p', derived));
        expect(remoteProvenanceFloorSql('f')).toBe(privateProvenanceFilterFragment('f'));
      });
    }
    withCallerAccess({ identity: ['member:alice-example'], labelledOnly: true }, () => {
      expect(remoteReadFloorSql('p')).toStartWith('(' + privatePagesFilterFragment('p') + ' AND ');
      expect(remoteProvenanceFloorSql('f')).toStartWith('(' + privateProvenanceFilterFragment('f') + ' AND ');
      expect(remoteProvenanceFloorSql('f')).toContain("lp.slug = 'memory/members/alice-example'");
    });
  });
});
