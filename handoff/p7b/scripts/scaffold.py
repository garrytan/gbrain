import re, sys
AREAS = [('71a','Part7b71a','7.1 conversation facts'),('71b','Part7b71b','7.1 cycle, held, recall and other fact reads'),
         ('72','Part7b72','7.2 fences, trust tiers and fact text'),('7375','Part7b7375','7.3 purge and 7.5 repair scans'),
         ('74','Part7b74','7.4 repair plans and repairs'),('76','Part7b76','7.6 write journal and its prerequisites')]
def markers(indent='  '):
    return ''.join(f"{indent}// part7b-{a}\n" for a,_,_ in AREAS)
def insert_after(path, opener):
    s = open(path).read()
    i = s.find(opener)
    assert i >= 0 and s.count(opener) == 1, (path, opener)
    j = s.index('\n', i) + 1
    s = s[:j] + markers() + s[j:]
    open(path, 'w').write(s)
insert_after('src/core/rust-engine/member-access.ts', 'export const READ_MEMBERS: ReadonlySet<string> = new Set([')
insert_after('src/core/rust-engine/member-access.ts', 'export const WRITE_MEMBERS: ReadonlySet<string> = new Set([')
for op in ['export const OWNER_IPC_LOCAL_ONLY_READS', 'export const OWNER_IPC_CONFIRMING_READS', 'export const OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED']:
    insert_after('src/core/rust-engine/owner-ipc/confirming-reads.ts', op)
for op in ['export const WRITE_MAP:', 'export const READ_ONLY_MEMBERS', 'export const UNMAPPED_WRITE_MEMBERS']:
    insert_after('src/shadow/write-map.ts', op)
insert_after('test/engine-parity/coverage.ts', 'export const FAMILIES:')
insert_after('test/engine-surface-coverage.test.ts', 'const INTERFACE_METHODS: readonly string[] = [')
insert_after('test/helpers/postgres-engine-sql-cases.ts', 'export const DOMAIN_OF: Record<string, string> = {')
for a, P, what in AREAS:
    open(f'src/core/engine-members/part7b-{a}.ts','w').write(f"/** Part 7b ({what}): the BrainEngine members this area adds. */\nexport interface {P}Members {{\n}}\n")
    open(f'src/core/engine-sql/part7b-{a}-facade.ts','w').write(
f"""/**
 * Part 7b ({what}): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type {{ SqlExecutor }} from './executor.ts';
import {{ refuseAborted }} from './abort-aware.ts';

export class {P}SqlMembers {{
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get part7b{a}Sql() {{ return refuseAborted(this.autocommitSql ?? this.engineSql); }}
}}
""")
    open(f'src/core/rust-engine/store-members/part7b-{a}.ts','w').write(f"/** Part 7b ({what}): the Rust store adapters for the members in engine-members/part7b-{a}.ts. */\nexport {{}};\n")
open('src/core/engine-sql/part7b-facades.ts','w').write(
"/** The part 7b SQL facades, installed on both SQL engines next to the part 7a ones. */\n" +
''.join(f"import {{ {P}SqlMembers }} from './part7b-{a}-facade.ts';\n" for a,P,_ in AREAS) +
"\nexport const PART7B_SQL_FACADES = [" + ', '.join(f"{P}SqlMembers" for _,P,_ in AREAS) + "] as const;\n")
open('src/core/rust-engine/members/part7b.ts','w').write(
"/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */\nimport type { BrainEngine } from '../../engine.ts';\nimport type { MemberClass } from '../members.ts';\n\nexport const PART7B_MEMBERS = {\n" + markers() + "} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;\n")
# composition
p='src/core/engine-members/facts-repair-composition.ts'; s=open(p).read()
s=s.replace("import type { RepairTrack2Members } from './track2-repair.ts';\n", "import type { RepairTrack2Members } from './track2-repair.ts';\n" + ''.join(f"import type {{ {P}Members }} from './part7b-{a}.ts';\n" for a,P,_ in AREAS))
s=s.replace("Part7FactsMembers, RepairTrack2Members {}", "Part7FactsMembers, RepairTrack2Members,\n  " + ', '.join(f"{P}Members" for _,P,_ in AREAS) + " {}")
open(p,'w').write(s)
# members.ts
p='src/core/rust-engine/members.ts'; s=open(p).read()
s=s.replace("import { LEDGER_MEMBERS } from './members/ledgers.ts';\n","import { LEDGER_MEMBERS } from './members/ledgers.ts';\nimport { PART7B_MEMBERS } from './members/part7b.ts';\n")
s=s.replace("  ...LEDGER_MEMBERS,\n} as const satisfies Record","  ...LEDGER_MEMBERS,\n  ...PART7B_MEMBERS,\n} as const satisfies Record")
open(p,'w').write(s)
# store-members index
p='src/core/rust-engine/store-members/index.ts'; s=open(p).read()
s=s.replace("import * as track2Repair from './track2-repair.ts';\n","import * as track2Repair from './track2-repair.ts';\n" + ''.join(f"import * as part7b{a} from './part7b-{a}.ts';\n" for a,_,_ in AREAS))
s=s.replace("  ...track2Repair,\n","  ...track2Repair,\n" + ''.join(f"  ...part7b{a},\n" for a,_,_ in AREAS), 1)
open(p,'w').write(s)
# engines
for p, cls in [('src/core/pglite-engine.ts','PGLiteEngine'),('src/core/postgres-engine.ts','PostgresEngine')]:
    s=open(p).read()
    old = ("import type { Part7FactsMembers } from './engine-members/part7-facts.ts';\nimport { Track2RepairSqlFacade } from './engine-sql/track2-repair-facade.ts';\nimport type { RepairTrack2Members } from './engine-members/track2-repair.ts';\n"
           f"export interface {cls} extends Part7FactsMembers, RepairTrack2Members {{}}\n"
           f"for (const facade of [Track2RepairSqlFacade, Part7FactsSqlMembers]) ")
    assert old in s, p
    new = ("import { Track2RepairSqlFacade } from './engine-sql/track2-repair-facade.ts';\nimport { PART7B_SQL_FACADES } from './engine-sql/part7b-facades.ts';\n"
           f"export interface {cls} extends import('./engine-members/facts-repair-composition.ts').FactsRepairMembers {{}}\n"
           f"for (const facade of [Track2RepairSqlFacade, Part7FactsSqlMembers, ...PART7B_SQL_FACADES]) ")
    s=s.replace(old,new); open(p,'w').write(s)
print('ok')
