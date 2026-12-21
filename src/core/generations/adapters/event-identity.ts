/**
 * Pure identity and Life Chronicle ownership hashes shared by page-backed
 * generation adapters and `engine-sql/rename-derived-bindings.ts`. Kept free
 * of importer / WASM / Bun-only dependencies so `PostgresEngine` stays
 * loadable under Node (#6906).
 */
import { createHash } from 'node:crypto';
import { isSegmentedPage } from '../../page-body/page-shape.ts';
import type { BodyStorage } from '../../page-body/types.ts';
import { RESERVED_RETIREMENT_KEYS } from '../../persistence/derived-retirement-hold.ts';
import { stableJson } from '../../persistence/digest.ts';
import { contentHash, HASH_EPHEMERAL_FRONTMATTER_KEYS } from '../../utils.ts';

/**
 * Frontmatter keys the identity hash ignores: completion, extraction and retirement stamps, the keys the content hash
 * already treats as ephemeral, and the first-write provenance a managed writer stamps (source_kind, ingested_via).
 */
export const IDENTITY_EXCLUDED_KEYS: ReadonlySet<string> = new Set([
  'source_hash', 'extracted_at', 'extracted_by', 'source_kind', 'ingested_via',
  ...HASH_EPHEMERAL_FRONTMATTER_KEYS, ...RESERVED_RETIREMENT_KEYS,
]);

export interface PageIdentityInput {
  type: string;
  title: string;
  compiled_truth: string | null;
  timeline: string | null;
  frontmatter: Record<string, unknown> | null;
  tags: readonly string[];
}

function normalizedFrontmatter(frontmatter: Record<string, unknown> | null): Record<string, unknown> {
  const plain = JSON.parse(JSON.stringify(frontmatter ?? {})) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(plain).filter(([key]) => !IDENTITY_EXCLUDED_KEYS.has(key) && key !== 'type' && key !== 'title' && key !== 'tags'),
  );
}

export function pageIdentityHash(page: PageIdentityInput): string {
  return createHash('sha256').update(stableJson({
    type: page.type,
    title: page.title,
    body: (page.compiled_truth ?? '').trim(),
    timeline: (page.timeline ?? '').trim(),
    frontmatter: normalizedFrontmatter(page.frontmatter),
    tags: [...page.tags].sort(),
  })).digest('hex');
}

export const CHRONICLE_EVENT_KIND = 'chronicle_event';
export const EVENT_OBJECT_KEYS = ['when', 'who', 'what', 'where', 'kind', 'depth'] as const;
export const EVENT_FRONTMATTER_KEYS = ['event', 'event_date', 'captured_via', 'visibility', 'chronicle_depth_hash'] as const;

function inKeyOrder(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(value, key)) out[key] = value[key];
  for (const key of Object.keys(value)) if (!Object.hasOwn(out, key)) out[key] = value[key];
  return out;
}

export interface ChronicleEventHashable {
  type?: string;
  title?: string;
  compiled_truth?: string | null;
  timeline?: string | null;
  body_storage?: BodyStorage | null;
  body_bytes?: number | null;
  segmented?: boolean;
  frontmatter?: Record<string, unknown> | null;
  content_hash?: string | null;
  tags?: readonly string[];
}

export function eventHashesAsWritten(
  page: ChronicleEventHashable,
  tags?: readonly string[],
  opts?: { stripRetirementStamps?: boolean },
): string[] {
  if (page.segmented || isSegmentedPage(page)) return [];
  if (page.type === undefined || page.title === undefined) return [];
  try {
    const compiledTruth = page.compiled_truth;
    if (compiledTruth == null) return [];
    const stored: Record<string, unknown> = { ...(page.frontmatter ?? {}) };
    delete stored.type;
    if (opts?.stripRetirementStamps) {
      for (const key of RESERVED_RETIREMENT_KEYS) delete stored[key];
    }
    const ev = stored.event;
    if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
      stored.event = inKeyOrder(ev as Record<string, unknown>, EVENT_OBJECT_KEYS);
    }
    const ordered = inKeyOrder(stored, EVENT_FRONTMATTER_KEYS);
    const resolvedTags = tags ?? page.tags ?? [];
    const base = {
      type: page.type,
      title: page.title,
      compiled_truth: compiledTruth,
      timeline: page.timeline ?? '',
      tags: [...resolvedTags],
    };
    return [
      contentHash({ ...base, frontmatter: ordered }),
      contentHash({ ...base, frontmatter: { type: page.type, ...ordered } }),
    ];
  } catch {
    return [];
  }
}

export function ownsEventPage(
  page: ChronicleEventHashable,
  owned: ReadonlySet<string>,
  tags?: readonly string[],
  opts?: { stripRetirementStamps?: boolean },
): boolean {
  if (owned.has(String(page.content_hash ?? ''))) return true;
  return eventHashesAsWritten(page, tags, opts).some(hash => owned.has(hash));
}
