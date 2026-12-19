/**
 * #5828: which pages the brain_score timeline component grades.
 *
 * The 15-point timeline component rewards pages that have a history or are
 * events, so it grades only linkable pages whose type's active-pack
 * primitive is `entity` or `temporal` (aliases resolve to their canonical
 * type). Reference documents (`media`, `concept`, `annotation`) have no
 * events to record and are not graded. Types the pack does not declare,
 * untyped pages, and every page when no pack resolves stay graded, so a
 * brain only changes when its pack says a type is a document.
 */
import type { BrainEngine } from './engine.ts';

const TIMELINE_PRIMITIVES: ReadonlySet<string> = new Set(['entity', 'temporal']);

export async function loadTimelineGradedPredicate(
  engine: Pick<BrainEngine, 'getConfig'>,
): Promise<(type: string) => boolean> {
  return (await loadTimelineGrading(engine)).isGraded;
}

/** The grading predicate plus what it grades: `all_pages` when no pack resolved, else `entity_and_event`. */
export async function loadTimelineGrading(
  engine: Pick<BrainEngine, 'getConfig'>,
): Promise<{ isGraded: (type: string) => boolean; scope: 'entity_and_event' | 'all_pages' }> {
  // Loaded lazily: both engines import this module, and a static schema-pack import here
  // puts the pack loader into the engine module graph, which breaks the OpenClaw plugin's
  // context engine at load time (native-locks OpenClaw startup test).
  const { loadActivePackForLocalEngine } = await import('./schema-pack/best-effort.ts');
  const { classifyStoredType } = await import('./schema-pack/type-usage.ts');
  const pack = await loadActivePackForLocalEngine(engine);
  if (!pack) return { isGraded: () => true, scope: 'all_pages' };
  const primitiveOf = new Map(pack.manifest.page_types.map((t) => [t.name, t.primitive as string]));
  const isGraded = (type: string) => {
    if (!type) return true;
    const cls = classifyStoredType(type, pack.manifest);
    if (cls.kind === 'undeclared') return true;
    return TIMELINE_PRIMITIVES.has(primitiveOf.get(cls.kind === 'canonical' ? type : cls.canonical) ?? '');
  };
  return { isGraded, scope: 'entity_and_event' };
}

/** Linkable pages the timeline component grades, and how many of them carry a timeline row. */
export async function gradeTimelinePages(
  engine: Pick<BrainEngine, 'getConfig'>,
  linkablePages: ReadonlyArray<{ type: string; has_timeline: boolean }>,
): Promise<{ graded: number; withTimeline: number }> {
  const isGraded = await loadTimelineGradedPredicate(engine);
  const graded = linkablePages.filter((row) => isGraded(row.type));
  return { graded: graded.length, withTimeline: graded.filter((row) => row.has_timeline).length };
}

/** What the timeline component graded: every linkable page when no schema pack resolved. */
export function timelineScopeLabel(scope: 'entity_and_event' | 'all_pages' | undefined): string {
  return scope === 'all_pages' ? 'all linkable pages; schema pack unavailable' : 'entity and event pages';
}
