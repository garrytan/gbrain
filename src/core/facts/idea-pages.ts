/**
 * Pages `gbrain brainstorm` and `gbrain lsd` saved (#14208). A model invented their ideas, so automatic fact extraction
 * never reads them. Recognized by what the commands stamp, so pages saved before `facts_backstop: false` was stamped
 * count too:
 *   - `source_kind: brainstorm|lsd`;
 *   - `mode: brainstorm|lsd` with a second sign: the command's file name, or the pages it crossed;
 *   - the full generated name with its random suffix, when the header was lost.
 * A note a person wrote is none of these, also under `wiki/ideas/`, with `mode: brainstorm` alone, or named
 * `<date>-brainstorm-<topic>`.
 */
const KINDS = ['brainstorm', 'lsd'];
const NAME = '^wiki/ideas/[0-9]{4}-[0-9]{2}-[0-9]{2}-(brainstorm|lsd)-';
/** buildIdeaSlug's name: six random hex characters last. A digit is required, so an English word ("decade") never matches. */
const GENERATED_NAME = `${NAME}.*-(?=[a-f]*[0-9])[0-9a-f]{6}$`;

export function isSavedIdeaPage(slug: string, frontmatter: Record<string, unknown> | null | undefined): boolean {
  const fm = frontmatter ?? {};
  const kind = (value: unknown) => typeof value === 'string' && KINDS.includes(value);
  return kind(fm.source_kind)
    || (kind(fm.mode) && (new RegExp(NAME).test(slug) || (fm.close_slugs != null && fm.far_slugs != null)))
    || new RegExp(GENERATED_NAME).test(slug);
}

/** `isSavedIdeaPage` over the pages row `alias`; never NULL. */
export function savedIdeaPageSql(alias: string): string {
  const fm = `${alias}.frontmatter`, kinds = KINDS.map(k => `'${k}'`).join(', ');
  return `COALESCE(${fm}->>'source_kind' IN (${kinds})
    OR (${fm}->>'mode' IN (${kinds}) AND (${alias}.slug ~ '${NAME}' OR (${fm}->>'close_slugs' IS NOT NULL AND ${fm}->>'far_slugs' IS NOT NULL)))
    OR ${savedIdeaNameSql(`${alias}.slug`)}, ${savedIdeaNameSql(`${alias}.slug`)})`;
}

/** Whether the slug expression is a full generated name, for a page that is gone. */
export function savedIdeaNameSql(slug: string): string {
  return `${slug} ~ '${GENERATED_NAME}'`;
}
