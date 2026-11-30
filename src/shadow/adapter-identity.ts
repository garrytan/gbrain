/**
 * The shadow adapter version, computed from content. It is one evidence-epoch input (evidence-epoch.ts `adapterIdentity`):
 * when it changes, the shadow opens a new evidence epoch and every count starts over.
 *
 * It is a SHA-256 prefix over two things, so nobody edits a shared number by hand:
 * - the adapter files: one SHA-256 per file that turns the Rust store's answers into engine results
 *   (the store members, the codec, the member capability maps, the chunk-input and store-error mappings; adapter-digests.generated.ts, written by scripts/build-adapter-digests.ts and checked by the tests and
 *   `bun run verify`). Any byte that changes in one of those files changes the version.
 * - the rule tags (rule-tags.ts): a manual reset for a change to a comparison rule that touches no adapter file.
 *
 * Two branches that change different adapter files, or different rule areas, merge with no conflict and still get a
 * version that differs from both parents' versions.
 */
import { createHash } from 'node:crypto';
import { adapterSourcesOnDisk, collectAdapterDigests } from './adapter-files.ts';
import { ADAPTER_FILE_DIGESTS } from './adapter-digests.generated.ts';
import { SHADOW_RULE_TAGS } from './rule-tags.ts';

/**
 * The last hand-numbered adapter version, the adapter digest of the files it was pinned to and the digest of the rule
 * tags as they stood then (every tag 'base'). While the adapter digest and the rule tags are still exactly that build's
 * (a removed or renamed area counts as a change, not just a changed tag), the version stays the old number, so a shadow that
 * started under that number keeps its evidence epoch through this change. The first change to an adapter file or to a
 * rule tag moves the version to the computed form. Once that has happened on master, this is dead and can be removed.
 */
export const LEGACY_ADAPTER_VERSION = { version: 47, sourceDigest: '485144338f5a093096b8c0649c10f21bd6b455edc6b968ad2a8c3ed3def3ff18', ruleTagsDigest: 'c7d89be875ec2f0555cc93e67ef2381b1b5216d8e8a50664ac87eaebfae00655' } as const;

const byPath = (a: readonly [string, string], b: readonly [string, string]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/** SHA-256 (hex) over the per-file digests, in path order, each as `<path>\0<file sha256>\0`. */
export function adapterSourceDigest(digests: ReadonlyArray<readonly [string, string]> = ADAPTER_FILE_DIGESTS): string {
  const hash = createHash('sha256');
  for (const [path, digest] of [...digests].sort(byPath)) hash.update(`${path}\0${digest}\0`);
  return hash.digest('hex');
}

/** SHA-256 (hex) over the rule tags, sorted by area. */
export function ruleTagsDigest(tags: Readonly<Record<string, string>> = SHADOW_RULE_TAGS): string {
  return createHash('sha256').update(JSON.stringify(Object.entries(tags).sort(byPath))).digest('hex');
}

/**
 * The adapter version for these file digests and tags: the legacy number while nothing has changed since it (see
 * {@link LEGACY_ADAPTER_VERSION}), else `-<16 hex of the adapter digest>.rules-<8 hex of the rule-tag digest>`.
 */
export function computeAdapterVersion(
  digests: ReadonlyArray<readonly [string, string]> = ADAPTER_FILE_DIGESTS,
  tags: Readonly<Record<string, string>> = SHADOW_RULE_TAGS,
  legacy: { readonly version: number; readonly sourceDigest: string; readonly ruleTagsDigest: string } = LEGACY_ADAPTER_VERSION,
): string {
  const source = adapterSourceDigest(digests);
  if (source === legacy.sourceDigest && ruleTagsDigest(tags) === legacy.ruleTagsDigest) return String(legacy.version);
  return `-${source.slice(0, 16)}.rules-${ruleTagsDigest(tags).slice(0, 8)}`;
}

/**
 * The per-file digests this process runs with. A source checkout (`bun src/cli.ts`, a `bun install -g` from git) hashes
 * the adapter files on disk, so a stale generated table can never stand in for the code that actually runs. A compiled
 * binary has no source files on disk and uses the generated table, which `bun run build` checks before compiling.
 */
export function runtimeAdapterDigests(): ReadonlyArray<readonly [string, string]> {
  return adapterSourcesOnDisk() ? collectAdapterDigests() : ADAPTER_FILE_DIGESTS;
}

let memo: string | undefined;
/** True once this process has fixed its adapter version (the shadow child does that when it starts). */
export function adapterVersionPinned(): boolean {
  return memo !== undefined;
}
/** This process's adapter version, computed once (on first use, not at startup) from {@link runtimeAdapterDigests} and the rule tags. */
export function shadowAdapterVersion(): string {
  memo ??= computeAdapterVersion(runtimeAdapterDigests());
  return memo;
}
