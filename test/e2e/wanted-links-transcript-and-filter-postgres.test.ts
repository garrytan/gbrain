/**
 * Postgres PG16 arms of #12830 (Parts 1, 2, 3): all 5 wanted_links writers,
 * existing-brain derived cleanup preserving transcripts, shell/asset filtering,
 * legitimate handwritten wikilink regression, and Codex guardian rollout ingest.
 */
import { describe, test } from 'bun:test';
import {
  part1And3TranscriptIngestEndToEnd,
  part2ShellAssetRejectionAndLegitimateHandwrittenWikilinks,
  writer1LinksPreparationSuppressesTranscripts,
  writer2EffectLinksEnforcesAuthoredRefAndTranscriptSuppression,
  writers345AndExistingDerivedCleanupPreserveTranscripts,
} from '../helpers/wanted-links-12830-scenarios.ts';

const url = process.env.DATABASE_URL;
describe.skipIf(!url)('Postgres #12830: transcript wanted_links, shell/asset filter, and Codex guardian', () => {
  test('Writer 1 (links-preparation): suppresses transcript wanted_links via source_kind and transcript_import', () =>
    writer1LinksPreparationSuppressesTranscripts(url), 180_000);
  test('Writer 2 (effect-links): suppresses transcript wanted_links and requires authoredRef', () =>
    writer2EffectLinksEnforcesAuthoredRefAndTranscriptSuppression(url), 180_000);
  test('Writers 3a/3b/4/5 + existing-brain cleanup prune stale transcript wanted_links without touching transcripts', () =>
    writers345AndExistingDerivedCleanupPreserveTranscripts(url), 180_000);
  test('Part 2: rejects shell/asset targets while legitimate handwritten wikilinks populate and heal', () =>
    part2ShellAssetRejectionAndLegitimateHandwrittenWikilinks(url), 180_000);
  test('Parts 1 + 3 end-to-end: Codex ingest skips guardian by default, imports subagent + ordinary, zero wanted_links', () =>
    part1And3TranscriptIngestEndToEnd(url), 180_000);
});
