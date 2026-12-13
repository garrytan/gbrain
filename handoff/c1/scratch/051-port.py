from pathlib import Path
root=Path('/code/garrytan/gbrain');p=root/'src/core/mentions/coverage.ts';s=p.read_text()
a=s.index('  const rows = await engine.executeRaw<');b=s.index('\n  const bySource',a);select=s[a:b]
a2=s.index('      await engine.executeRaw(',b);b2=s.index('.catch(() => undefined);',a2)+len('.catch(() => undefined);');update=s[a2:b2]
a3=s.index('    const [since] = await engine.executeRaw<',b2);b3=s.index('\n    const sourcePending',a3);since=s[a3:b3]
helper="import type { MentionRaw } from './mention-pass.ts';\nexport interface MentionStatusRow { source_id: string; state: string; pending: number; counted_at: unknown; last_pass_at: unknown; policy_fingerprint: string | null }\nexport interface MentionRecount { sourceId: string; pending: number; fingerprint: string; expectedFingerprint: string | null }\nconst COUNTED_AT_MICROS = `to_char(counted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')`;\n"
helper+='export async function readMentionIndexStatus(engine: MentionRaw, sourceIds: string[]): Promise<MentionStatusRow[]> {\n'+select.replace('  const rows = await','  return await')+'\n}\n'
helper+='export async function recountMentionIndexStatus(engine: MentionRaw, q: MentionRecount): Promise<void> {\n'+update.replace('      await','  await').replace("[sourceId, due, `${stored.hash ?? ''};${INDEX_VERSION_STAMP}`, row.policy_fingerprint]",'[q.sourceId, q.pending, q.fingerprint, q.expectedFingerprint]').replace('.catch(() => undefined);',';')+'\n}\n'
helper+='export async function countMentionDueSince(engine: MentionRaw, sourceId: string, since: string, version: number): Promise<number> {\n'+since.replace('countedSince(row.counted_at) ?? \'-infinity\'','since').replace('MENTION_EXTRACTOR_VERSION','version')+'\n  return Number(sinceRow?.n ?? 0);\n}\n'
helper=helper.replace('const [since] =','const [sinceRow] =')
# index-due exact old query
passs=(root/'src/core/mentions/pass.ts').read_text();aa=passs.index('  const rows = await engine.executeRaw<{ n: number }>',passs.index('export async function countIndexDuePages'));bb=passs.index('\n}',aa)
body=passs[aa:bb];# keep predicate imported through exported existing constant
helper+="export async function countIndexDuePagesTyped(engine: MentionRaw, sourceId: string, types: string[], DUE_PREDICATE: string, MENTION_EXTRACTOR_VERSION: number, ALIAS_DERIVATION_VERSION: number): Promise<number> {\n"+body+'\n}\n'
(root/'src/core/engine-sql/retrieval-state.ts').write_text(helper)
# Rust branch only; all SQL bytes stay in original callers
s=s.replace("import type { BrainEngine }", "import { lacksRawSql } from '../engine-capabilities.ts';\nimport type { BrainEngine }")
s=s.replace("Pick<BrainEngine, 'executeRaw' | 'getConfig'>", "Pick<BrainEngine, 'executeRaw' | 'getConfig'> & Partial<Pick<BrainEngine, 'readMentionIndexStatus' | 'recountMentionIndexStatus' | 'countMentionDueSince' | 'countSourcePages' | 'countIndexDuePagesTyped'>>")
s=s.replace('  const rows = await engine.executeRaw<',"  const rows = lacksRawSql(engine as BrainEngine) ? await engine.readMentionIndexStatus!(sourceIds) : await engine.executeRaw<",1)
s=s.replace("const sourcePending = Number(n?.n ?? 0);","const sourcePending = Number(n?.n ?? 0);")
s=s.replace("const [n] = await engine.executeRaw<{ n: number }>","const [n] = lacksRawSql(engine as BrainEngine) ? [{ n: await engine.countSourcePages!(sourceId) }] : await engine.executeRaw<{ n: number }>")
s=s.replace('const due = await countIndexDuePages(engine, sourceId, linkableTypesFor(await loadSourcePack(engine, sourceId), policy));',"const types = linkableTypesFor(await loadSourcePack(engine, sourceId), policy);\n      const due = lacksRawSql(engine as BrainEngine) ? await engine.countIndexDuePagesTyped!(sourceId, types, MENTION_EXTRACTOR_VERSION, ALIAS_DERIVATION_VERSION) : await countIndexDuePages(engine, sourceId, types);")
s=s.replace('INDEX_VERSION_STAMP, MENTION_EXTRACTOR_VERSION,','INDEX_VERSION_STAMP, MENTION_EXTRACTOR_VERSION, ALIAS_DERIVATION_VERSION,')
s=s.replace('      await engine.executeRaw(',"      if (lacksRawSql(engine as BrainEngine)) await engine.recountMentionIndexStatus!({ sourceId, pending: due, fingerprint: `${stored.hash ?? ''};${INDEX_VERSION_STAMP}`, expectedFingerprint: row.policy_fingerprint }).catch(() => undefined);\n      else await engine.executeRaw(",1)
s=s.replace('const [since] = await engine.executeRaw<{ n: number }>',"const [since] = lacksRawSql(engine as BrainEngine) ? [{ n: await engine.countMentionDueSince!(sourceId, countedSince(row.counted_at) ?? '-infinity', MENTION_EXTRACTOR_VERSION) }] : await engine.executeRaw<{ n: number }>")
p.write_text(s)
# helpers for log exact SQL
p=root/'src/core/access/read-log.ts';s=p.read_text();aa=s.index('const INSERT_SQL =');bb=s.index('\n\nlet dropped',aa);block=s[aa:bb];block=block.replace('export async function pruneAccessReadLog(engine: BrainEngine','export async function pruneAccessReadLogRows(engine: MentionRaw');block+="\nexport async function insertAccessReadLogRows(engine: MentionRaw, rows: readonly ReadLogRow[]): Promise<void> { await engine.executeRaw(INSERT_SQL, [JSON.stringify(rows)]); }\n"
f=root/'src/core/engine-sql/retrieval-state.ts';f.write_text(f.read_text()+"\nimport type { ReadLogRow } from '../access/read-log.ts';\n"+block)
s=s.replace("import { AsyncLocalStorage }", "import { lacksRawSql } from '../engine-capabilities.ts';\nimport { AsyncLocalStorage }")
s=s.replace("export async function pruneAccessReadLog(engine: BrainEngine, days = RETENTION_DAYS, maxRows = MAX_ROWS): Promise<void> {", "export async function pruneAccessReadLog(engine: BrainEngine, days = RETENTION_DAYS, maxRows = MAX_ROWS): Promise<void> {\n  if (lacksRawSql(engine)) return engine.pruneAccessReadLogRows(days, maxRows);")
s=s.replace('        await this.engine.executeRaw(INSERT_SQL, [JSON.stringify(batch)]);', '        if (lacksRawSql(this.engine)) await this.engine.insertAccessReadLogRows(batch);\n        else await this.engine.executeRaw(INSERT_SQL, [JSON.stringify(batch)]);')
p.write_text(s)
