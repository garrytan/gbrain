// BAD: unscoped existence check + default-scoped write in one file.
export async function badNoOpts(engine: any, slug: string): Promise<void> {
  const existing = await engine.getPage(slug);
  if (!existing) await engine.putPage(slug, { title: 'x' });
}
