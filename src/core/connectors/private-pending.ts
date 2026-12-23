import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';

/**
 * On a page whose connector source turned private before its private copy was written: the `visibility` it had until then
 * ('' for none). Every reader already hides the page by its `visibility: private`; this key says that the page's file may
 * still hold the public copy, and it disappears with the import that writes the private one.
 */
export const PRIVATE_PENDING_KEY = 'source_private_pending';

/**
 * On a page that still states a fact from another source that turned private (private-facts.ts): the `visibility` it would
 * have otherwise ('' for none). Only its owner reads it while the key stands. The page's file stays as it is and never
 * carries the key, and the page has that `visibility` once it no longer states the fact. When the page's own source turned
 * private too, both keys stand: this one says 'private' and the other the visibility from before.
 */
export const WITHHELD_KEY = 'private_facts_pending';

type Frontmatter = Record<string, unknown>;

function before(frontmatter: Frontmatter | null | undefined, key: string): Frontmatter | null {
  if (typeof frontmatter?.[key] !== 'string') return null;
  const { [key]: visibility, visibility: _private, ...rest } = frontmatter;
  return visibility === '' ? rest : { ...rest, visibility };
}

/** The frontmatter as the page's file still has it, or null when the page is not private for either reason above. */
export function frontmatterBeforePrivate(frontmatter: Frontmatter | null | undefined): Frontmatter | null {
  const filed = before(frontmatter, WITHHELD_KEY);
  return before(filed ?? frontmatter, PRIVATE_PENDING_KEY) ?? filed;
}

/** What a page's file says, and where the page lives in Git: a withheld page is judged as if it were not withheld. */
export function filedFrontmatter<T>(frontmatter: T): T {
  return (before(frontmatter as Frontmatter | null | undefined, WITHHELD_KEY) as T | null) ?? frontmatter;
}

/** `filedFrontmatter` in SQL, for a rule that judges pages as they will be. */
export const filedFrontmatterSql = (column: string) => `CASE WHEN ${column} ? '${WITHHELD_KEY}' THEN (${column} - '${WITHHELD_KEY}' - 'visibility')
  || CASE WHEN ${column}->>'${WITHHELD_KEY}'='' THEN '{}'::jsonb ELSE jsonb_build_object('visibility',${column}->>'${WITHHELD_KEY}') END ELSE ${column} END`;

/** What a copy outside the brain (an export) says: the page is private, without the keys that say why. */
export function exportedFrontmatter(frontmatter: Frontmatter): Frontmatter {
  const filed = frontmatterBeforePrivate(frontmatter);
  return filed ? { ...filed, visibility: 'private' } : frontmatter;
}

/** The page is private by itself, not only because its private copy waits; a source that is public again then does not open it. */
export function privateByItself(frontmatter: Frontmatter | null | undefined): boolean {
  return (frontmatterBeforePrivate(frontmatter) ?? frontmatter)?.visibility === 'private';
}

/**
 * An import of a waiting page's public file keeps the page private and waiting; only its connector's own render decides
 * again. A withheld page stays withheld whoever writes it, and the visibility it is given meanwhile is the one it gets back.
 */
export function keepPrivatePending(incoming: Frontmatter, stored: Frontmatter, contentAuthor: string | null | undefined): void {
  const given = filedFrontmatter(incoming);
  if (given !== incoming) { delete incoming[WITHHELD_KEY]; delete incoming.visibility; Object.assign(incoming, given); }
  if (typeof stored[PRIVATE_PENDING_KEY] === 'string' && !contentAuthor?.startsWith(CONNECTOR_AUTHOR_PREFIX)) {
    Object.assign(incoming, { visibility: 'private', [PRIVATE_PENDING_KEY]: stored[PRIVATE_PENDING_KEY] });
  }
  if (typeof stored[WITHHELD_KEY] === 'string') Object.assign(incoming, { [WITHHELD_KEY]: String(incoming.visibility ?? ''), visibility: 'private' });
}

/** The stored page waits and the incoming one does not: it is written even when nothing else in it changed. */
export function privatePendingEnds(stored: Frontmatter, incoming: Frontmatter): boolean {
  return typeof stored[PRIVATE_PENDING_KEY] === 'string' && !(PRIVATE_PENDING_KEY in incoming);
}

/** Whether a connector's rendered page carries `visibility: private`. */
export function rendersPrivate(markdown: string): boolean {
  return /^visibility: (?:private|'private'|"private")\s*$/m.test(markdown.split('\n---\n')[0] ?? '');
}
