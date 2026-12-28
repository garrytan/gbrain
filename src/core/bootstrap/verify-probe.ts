/**
 * Fixed probe constants, exact whole-body Markdown proof, and canonical purge
 * content hashes for `gbrain bootstrap verify` / `gbrain setup verify`.
 * Pure module (no filesystem, env, spawn, or raw-SQL reads).
 */
import { createHash } from 'node:crypto';

/** Fixed probe slugs so repeated runs never leak rows into the brain [G13]. */
export const VERIFY_PROBE_SLUG = 'wiki/bootstrap-verify-probe';
export const VERIFY_PROBE_ENTITY_SLUG = 'wiki/bootstrap-verify-probe-entity';
export const VERIFY_MAGIC_TOKEN = 'verify-lighthouse-passphrase';

export const PROBE_ENTITY_CONTENT = `---
title: Bootstrap Verify Probe Entity
type: concept
---

# Bootstrap Verify Probe Entity

Anchor page for the \`gbrain bootstrap verify\` graph-floor probe. Written and
deleted by verify; not user content.
`;

export const PROBE_CONTENT = `---
title: Bootstrap Verify Probe
type: concept
---

# Bootstrap Verify Probe

Written and deleted by \`gbrain bootstrap verify\` (fixed slug, swept on every
run). It links to [[${VERIFY_PROBE_ENTITY_SLUG}]] so the graph floor has a
deterministic edge to extract.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | The bootstrap verify magic-moment token is ${VERIFY_MAGIC_TOKEN} | fact | 1.0 | world | low | | | bootstrap-verify | |
<!--- gbrain:facts:end -->
`;

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/;
const probeBody = (content: string): string => content.slice(content.indexOf('\n---\n', 3) + 5).trim();

/** What proves a page or file is a verify probe: this slug's exact title AND its whole body. Never the title alone. */
export const PROBE_PROOF: Readonly<Record<string, { title: string; body: string }>> = {
  [VERIFY_PROBE_SLUG]: { title: 'Bootstrap Verify Probe', body: probeBody(PROBE_CONTENT) },
  [VERIFY_PROBE_ENTITY_SLUG]: { title: 'Bootstrap Verify Probe Entity', body: probeBody(PROBE_ENTITY_CONTENT) },
};

/** True when markdown text has frontmatter carrying the probe title of `slug` and its exact trimmed body (no extra user text). */
export function isProbeMarkdown(text: string, slug: string): boolean {
  const proof = PROBE_PROOF[slug];
  if (!proof) return false;
  const norm = text.replace(/\r\n/g, '\n');
  const fm = FRONTMATTER_RE.exec(norm);
  if (!fm) return false;
  return /^title:[ \t]*(['"]?)(.*?)\1[ \t]*$/m.exec(fm[1]!)?.[2] === proof.title && norm.slice(fm[0].length).trim() === proof.body;
}

function sha256Probe(title: string, body: string, frontmatter: Record<string, unknown>, includeTags: boolean): string {
  const payload = includeTags
    ? { title, type: 'concept', compiled_truth: body, timeline: '', frontmatter, tags: [] as string[] }
    : { title, type: 'concept', compiled_truth: body, timeline: '', frontmatter };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Content hashes that identify a verify probe tombstone in page_purges (never a user page's). */
export function probeHashesFor(slug: string, extraHash?: string | null): string[] {
  const proof = PROBE_PROOF[slug];
  const hashes = new Set<string>();
  if (extraHash) hashes.add(extraHash);
  if (proof) {
    hashes.add(sha256Probe(proof.title, proof.body, {}, true));
    hashes.add(sha256Probe(proof.title, proof.body, {}, false));
    // Managed put_page stamps source_kind + ingested_via into frontmatter before hashing.
    hashes.add(sha256Probe(proof.title, proof.body, { source_kind: 'put_page', ingested_via: 'put_page' }, true));
  }
  return [...hashes];
}
