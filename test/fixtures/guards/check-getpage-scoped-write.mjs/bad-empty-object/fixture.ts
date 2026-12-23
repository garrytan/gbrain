// BAD: empty-object false branch — {} is just as unscoped as undefined.
export async function badEmptyObjectBranch(engine: any, slug: string, src?: string): Promise<void> {
  const existing = await engine.getPage(slug, src ? { sourceId: src } : {});
  if (!existing) await engine.putPage(slug, { title: 'x' }, { sourceId: src ?? 'default' });
}
