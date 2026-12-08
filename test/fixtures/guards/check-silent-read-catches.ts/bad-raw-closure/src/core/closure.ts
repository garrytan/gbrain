type Engine = { executeRaw<T>(sql: string): Promise<T[]> };

// A raw read behind a local closure with no read-verb name: a Rust brain refuses the read, and the catch hides it.
export function startCounter(engine: Engine): () => Promise<void> {
  let count = 0;
  const refresh = async (): Promise<void> => {
    const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
    count = row?.n ?? 0;
  };
  refresh().catch(() => undefined);
  return refresh;
}
