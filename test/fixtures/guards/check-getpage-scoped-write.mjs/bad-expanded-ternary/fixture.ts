// BAD: EXPANDED ternary — `{ sourceId: x }` object-literal colon must not hide the
// undefined false branch (regression pin for the [^:]* regex gap).
export async function badExpandedTernary(engine: any, slug: string, src?: string): Promise<void> {
  const existing = await engine.getPage(slug, src ? { sourceId: src } : undefined);
  if (!existing) await engine.putPage(slug, { title: 'x' }, { sourceId: src ?? 'default' });
}
