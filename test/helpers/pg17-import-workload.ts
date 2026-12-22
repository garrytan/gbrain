/**
 * Random committed changes to a synthetic brain while it is being imported: new pages and chunks, edits that leave a
 * large value alone, renames, soft deletes, purges, access changes, key changes, rolled-back work and a TRUNCATE.
 * Every page body carries a unique marker, so a test can look for a purged page's text in the bundle file.
 */
import postgres from '#postgres';

export const vectorText = (dims: number, salt: number): string =>
  `[${Array.from({ length: dims }, (_, i) => (((i * 31 + salt * 17) % 199) - 99) / 128).join(',')}]`;

/** A deterministic generator, so a failing run can be repeated from its seed. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Workload {
  readonly sql: postgres.Sql;
  readonly purged: string[] = [];
  readonly counts: Record<string, number> = {};
  /** Off while the caller holds up a base copy: a TRUNCATE waits for the copy's table locks. */
  truncate = true;
  private n = 0;

  constructor(databaseUrl: string, private readonly next: () => number, private readonly dims = 1024) {
    this.sql = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {},
      connection: { 'gbrain.write_sources': '["default"]', 'gbrain.git_protocol': '1' } as Record<string, string> });
  }

  async close(): Promise<void> { await this.sql.end({ timeout: 5 }); }

  /** Pages with a large frontmatter value and one embedded chunk each. */
  async seed(pages: number): Promise<void> {
    for (let i = 0; i < pages; i++) await this.sql.begin(tx => this.insertPage(tx));
  }

  async run(transactions: number): Promise<void> { for (let i = 0; i < transactions; i++) await this.step(); }

  async step(): Promise<void> {
    const pick = this.next();
    const count = (name: string) => { this.counts[name] = (this.counts[name] ?? 0) + 1; };
    await this.sql.begin(async tx => {
      if (pick < 0.25) { count('insert'); await this.insertPage(tx); return; }
      if (pick < 0.3) {
        count('rolled_back');
        await tx.savepoint(async inner => { await this.insertPage(inner); throw new Error('undo'); }).catch(() => {});
        await this.insertPage(tx);
        return;
      }
      if (pick < 0.33) {
        count('renumber');
        await tx`INSERT INTO context_volunteer_events(session_id, source_id, slug, match_arm, confidence, rationale) VALUES (${`s${this.n++}`}, 'default', 'x', 'alias', 0.5, ${this.noise()})`;
        // Numbers of one to four digits, so their order as numbers and as text differs.
        await tx`UPDATE context_volunteer_events SET id = ${this.position(4)} + 1000000 WHERE id = (SELECT max(id) FROM context_volunteer_events WHERE id < 1000000)`;
        await tx`UPDATE context_volunteer_events SET id = -id WHERE id = (SELECT id FROM context_volunteer_events ORDER BY md5(id::text || ${String(pick)}) LIMIT 1)`;
        if (this.next() < 0.3 && this.truncate) { count('truncate'); await tx`TRUNCATE context_volunteer_events`; }
        return;
      }
      const [page] = await tx<{ id: number; marker: string }[]>`SELECT id, substring(compiled_truth from 'marker-[a-z0-9-]+-end') AS marker FROM pages
        WHERE slug LIKE 'load/%' ORDER BY md5(id::text || ${String(pick)}) LIMIT 1`;
      if (!page) { count('insert'); await this.insertPage(tx); return; }
      if (pick < 0.5) {
        count('edit');
        await tx`UPDATE pages SET title = ${`Title ${this.n++}`} WHERE id = ${page.id}`;
        await tx`UPDATE content_chunks SET token_count = ${this.n} WHERE page_id = ${page.id}`;
      } else if (pick < 0.6) {
        count('rename');
        await tx`UPDATE pages SET slug = ${`load/renamed-${this.n++}`} WHERE id = ${page.id}`;
      } else if (pick < 0.7) {
        count('soft_delete');
        await tx`UPDATE pages SET deleted_at = CASE WHEN deleted_at IS NULL THEN now() END WHERE id = ${page.id}`;
      } else if (pick < 0.82) {
        count('purge');
        await tx`DELETE FROM pages WHERE id = ${page.id}`;
        this.purged.push(page.marker);
      } else if (pick < 0.88) {
        count('access');
        await tx`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{readable_by}', ${`["person-${this.n++}@example.com"]`}::text::jsonb) WHERE id = ${page.id}`;
      } else if (pick < 0.94) {
        count('embed');
        await tx`UPDATE content_chunks SET embedding = ${vectorText(this.dims, this.n++)}::text::vector, embedded_at = now() WHERE page_id = ${page.id}`;
      } else {
        count('key_change');
        await this.moveKeys(tx);
      }
    });
  }

  /** Keys land anywhere in the table's order, so a move crosses what a stopped copy has and has not read. */
  async moveKeys(tx: postgres.Sql | postgres.TransactionSql = this.sql): Promise<void> {
    const key = () => `load.${this.position(3)}.${this.n++}`;
    const any = () => tx`(SELECT key FROM config WHERE key LIKE 'load.%' ORDER BY md5(key || ${String(this.next())}) LIMIT 1)`;
    for (let i = 0; i < 3; i++) await tx`INSERT INTO config(key, value) VALUES (${key()}, ${this.noise()})`;
    for (let i = 0; i < 3; i++) await tx`UPDATE config SET key = ${key()} WHERE key = ${any()}`;
    await tx`DELETE FROM config WHERE key = ${any()}`;
  }

  private position(digits: number): number { return Math.floor(this.next() * 10 ** digits); }
  /** Large enough to be stored out of line, so an update that leaves it alone does not repeat it in the change stream. */
  noise(): string { return Array.from({ length: 700 }, () => Math.floor(this.next() * 1e12).toString(36)).join(''); }

  async insertPage(tx: postgres.TransactionSql): Promise<number> {
    const n = this.n++;
    const marker = `marker-${n}-${Math.floor(this.next() * 1e9)}-end`;
    const big = Array.from({ length: 700 }, (_, i) => ({ i, noise: Math.floor(this.next() * 1e12).toString(36) }));
    const [page] = await tx<{ id: number }[]>`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter)
      VALUES ('default', ${`load/page-${n}-${marker}`}, 'note', ${`Page ${n}`}, ${`Body of page ${n}, naïve 東京 "quoted" back\\slash\ttab. ${marker}`}, '', ${JSON.stringify({ type: 'note', big })}::text::jsonb) RETURNING id`;
    await tx`INSERT INTO content_chunks(page_id, chunk_index, chunk_text, chunk_source, embedding) VALUES (${page!.id}, 0, ${`Chunk ${marker}`}, 'compiled_truth', ${vectorText(this.dims, n)}::text::vector)`;
    await tx`INSERT INTO tags(page_id, tag) VALUES (${page!.id}, 'load')`;
    return page!.id;
  }
}
