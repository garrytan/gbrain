export async function scopedRawRead(engine: any, scope: unknown, sql: string, params: unknown[]) {
  return engine.executeRaw(sql, params);
}
