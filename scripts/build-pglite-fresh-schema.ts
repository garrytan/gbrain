#!/usr/bin/env bun
/** Build the production fresh-install SQL from two independent, full legacy replays. */
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applyForwardReferenceBootstrap, pgliteBootstrapTarget } from '../src/core/engine-sql/bootstrap.ts';
import { getPGLiteSchema } from '../src/core/pglite-schema.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { resetFtsLanguageCache } from '../src/core/fts-language.ts';
import { TRUST_GENERATION_WHEN, trustGenerationTriggerSql } from '../src/core/eligibility/generation-schema.ts';
import { WRITE_GATE_DETECTOR_VERSION, WRITE_GATE_SCAN_BASELINE_KEY } from '../src/core/write-gate-schema.ts';
import { ACTIVATION_SERVED_REVISION } from '../src/core/search/safe-chunks.ts';

const literal = (text: string) => "'" + text.replaceAll("'", () => "''") + "'";
const publicName = (name: string) => 'public."' + name.replaceAll('"', () => '""') + '"';
const userObject = (catalog: string) =>
  `NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='${catalog}'::regclass AND d.objid=o.oid AND d.deptype='e')`;

const seedStatements = {
  git_canonical_brain: 'INSERT INTO public.git_canonical_brain DEFAULT VALUES',
  op_checkpoints: `INSERT INTO public.op_checkpoints (op, fingerprint, completed_keys)
  VALUES ('managed-connector-migration', 'v2-cutoff', jsonb_build_array(jsonb_build_object('cutoff', now()::text)))`,
  page_generation_clock: 'INSERT INTO public.page_generation_clock (id) VALUES (1)',
  persistence_brain: 'INSERT INTO public.persistence_brain (singleton, writer_version_cutoff) VALUES (1, now())',
  shared_skill_state: 'INSERT INTO public.shared_skill_state (singleton) VALUES (1)',
  sources: `INSERT INTO public.sources (id, name, config) VALUES ('default', 'default', '{"federated": true}')`,
  trust_policy_state: 'INSERT INTO public.trust_policy_state (id) VALUES (1)',
};

async function catalog(engine: PGLiteEngine): Promise<string> {
  const rows = <T>(sql: string) => engine.db.query<T>(sql).then(r => r.rows);
  const statements: string[] = ['SET LOCAL check_function_bodies = off'];
  const emit = async (sql: string) => {
    for (const { ddl } of await rows<{ ddl: string }>(sql)) statements.push(ddl);
  };

  await emit(`SELECT format('CREATE EXTENSION IF NOT EXISTS %I WITH SCHEMA %I', extname, extnamespace::regnamespace) AS ddl
    FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY oid`);
  for (const t of await rows<{ name: string; kind: string; labels: string; domain: string }>(`
    SELECT quote_ident(typname) AS name, typtype AS kind,
      (SELECT string_agg(quote_literal(enumlabel), ', ' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid=o.oid) AS labels,
      format_type(typbasetype, typtypmod) || CASE WHEN typdefaultbin IS NULL THEN '' ELSE ' DEFAULT ' || pg_get_expr(typdefaultbin,0) END
        || CASE WHEN typnotnull THEN ' NOT NULL' ELSE '' END
        || coalesce((SELECT string_agg(format(' CONSTRAINT %I %s', conname, pg_get_constraintdef(oid)), '' ORDER BY conname)
           FROM pg_constraint WHERE contypid=o.oid), '') AS domain
    FROM pg_type o WHERE typnamespace='public'::regnamespace AND (typrelid=0 OR typtype='c' AND
      EXISTS (SELECT FROM pg_class WHERE oid=typrelid AND relkind='c')) AND typelem=0 AND ${userObject('pg_type')} ORDER BY o.oid`)) {
    if (t.kind === 'e') statements.push(`CREATE TYPE public.${t.name} AS ENUM (${t.labels})`);
    else if (t.kind === 'd') statements.push(`CREATE DOMAIN public.${t.name} AS ${t.domain}`);
    else throw new Error(`Unsupported public type: ${t.name} (${t.kind})`);
  }

  for (const f of await rows<{ name: string; ddl: string }>(`
    SELECT proname AS name, pg_get_functiondef(oid) AS ddl FROM pg_proc o
    WHERE pronamespace='public'::regnamespace AND ${userObject('pg_proc')} ORDER BY proname, pg_get_function_identity_arguments(oid)`)) {
    statements.push(['update_page_search_vector', 'update_chunk_search_vector'].includes(f.name)
      ? f.ddl.replaceAll("'english'", () => "'__FTS_LANGUAGE__'") : f.ddl);
  }

  const sequences = await rows<{ name: string; options: string; type: string; owner: string | null; identity: boolean; start: string }>(`
    SELECT c.relname AS name, format_type(s.seqtypid,NULL) AS type, s.seqstart::text AS start,
      format('START WITH %s INCREMENT BY %s MINVALUE %s MAXVALUE %s CACHE %s %sCYCLE',
        s.seqstart,s.seqincrement,s.seqmin,s.seqmax,s.seqcache,CASE WHEN s.seqcycle THEN '' ELSE 'NO ' END) AS options,
      CASE WHEN a.attname IS NOT NULL THEN format('public.%I.%I',t.relname,a.attname) END AS owner, d.deptype='i' AS identity
    FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid LEFT JOIN pg_depend d ON d.objid=c.oid
      AND d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i')
    LEFT JOIN pg_class t ON t.oid=d.refobjid LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
    WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname`);
  for (const seq of sequences) if (!seq.identity) statements.push(`CREATE SEQUENCE ${publicName(seq.name)} AS ${seq.type} ${seq.options}`);

  const tables = await rows<{ name: string; options: string; rls: boolean; force: boolean; acl: string | null }>(`
    SELECT relname AS name, array_to_string(reloptions, ', ') AS options, relrowsecurity AS rls, relforcerowsecurity AS force,
      relacl::text AS acl FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname`);
  const columns = await rows<{ table: string; name: string; num: number; dropped: boolean; identity: string; storage_ddl: string | null; ddl: string; owner: string }>(`
    SELECT c.relname AS "table", a.attname AS name, a.attnum AS num, a.attisdropped AS dropped, a.attidentity AS identity,
      CASE WHEN NOT a.attisdropped AND a.attstorage <> t.typstorage THEN
        format('ALTER TABLE public.%I ALTER COLUMN %I SET STORAGE %s', c.relname, a.attname,
          CASE a.attstorage WHEN 'p' THEN 'PLAIN' WHEN 'e' THEN 'EXTERNAL' WHEN 'x' THEN 'EXTENDED' WHEN 'm' THEN 'MAIN' END)
      END AS storage_ddl,
      format('public.%I.%I',c.relname,a.attname) AS owner,
      format('%I %s',a.attname,format_type(a.atttypid,a.atttypmod))
        || CASE WHEN a.attcollation<>t.typcollation THEN ' COLLATE ' || a.attcollation::regcollation::text ELSE '' END
        || CASE WHEN a.attgenerated='s' THEN ' GENERATED ALWAYS AS (' || pg_get_expr(d.adbin,d.adrelid) || ') STORED'
                WHEN d.adbin IS NOT NULL THEN ' DEFAULT ' || pg_get_expr(d.adbin,d.adrelid) ELSE '' END
        || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END AS ddl
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_type t ON t.oid=a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND a.attnum>0 ORDER BY c.relname,a.attnum`);
  for (const t of tables) {
    const table = publicName(t.name);
    const definitions: string[] = [], alterations: string[] = [];
    for (const col of columns.filter(c => c.table === t.name)) {
      let def = col.ddl;
      if (t.name === 'page_body_manifest' && col.name === 'staging_key') {
        const nilUuid = [8, 4, 4, 4, 12].map(n => '0'.repeat(n)).join('-');
        def = def.replace(literal(nilUuid), () => "'__NIL_STAGING_UUID__'");
      }
      if (t.name === 'takes' && col.num === 19) {
        assert(col.dropped, 'v142 must have moved takes.embedding on the sentinel boot');
        def = 'embedding vector(1536)';
      } else if (t.name === 'takes' && col.num === 24) {
        assert.equal(col.name, 'embedding');
        alterations.push('__RESIZE_TAKES_EMBEDDING__');
        continue;
      } else if (col.dropped) {
        def = `snapshot_dropped_${col.num} integer`;
        alterations.push(`ALTER TABLE ${table} DROP COLUMN snapshot_dropped_${col.num}`);
      } else if (col.identity) {
        const seq = sequences.find(s => s.identity && s.owner === col.owner);
        assert(seq, `Missing identity sequence for ${col.owner}`);
        def += ` GENERATED ${col.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY (SEQUENCE NAME ${publicName(seq.name)} ${seq.options})`;
      }
      if (t.name === 'takes' && col.num > 24) alterations.push(`ALTER TABLE ${table} ADD COLUMN ${def}`);
      else definitions.push(def);
      if (col.storage_ddl) alterations.push(col.storage_ddl);
    }
    statements.push(`CREATE TABLE ${table} (\n  ${definitions.join(',\n  ')}\n)${t.options ? ` WITH (${t.options})` : ''}`, ...alterations);
    if (t.rls) statements.push(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    if (t.force) statements.push(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    if (t.acl) {
      assert.equal(t.acl, '{postgres=arwdDxtm/postgres}', `Unhandled grants on ${table}`);
      statements.push(`REVOKE ALL ON TABLE ${table} FROM PUBLIC`);
    }
  }

  for (const seq of sequences) {
    if (seq.owner && !seq.identity) statements.push(`ALTER SEQUENCE ${publicName(seq.name)} OWNED BY ${seq.owner}`);
    const [state] = await rows<{ value: string; called: boolean }>(`SELECT last_value::text AS value, is_called AS called FROM ${publicName(seq.name)}`);
    if (state.value !== seq.start || state.called) statements.push(`SELECT setval(${literal(publicName(seq.name))}, ${state.value}, ${state.called})`);
    if (seq.name === 'page_generation_clock_seq') statements.push(`SELECT nextval(${literal(publicName(seq.name))}) WHERE '__FTS_LANGUAGE__' <> 'english'`);
  }

  const counts = await rows<{ name: string; count: number }>(tables.map(t =>
    `SELECT ${literal(t.name)} AS name, count(*)::int AS count FROM ${publicName(t.name)}`).join(' UNION ALL '));
  const seeded = counts.filter(t => t.count);
  for (const { name } of seeded) {
    if (name !== 'config' && !Object.hasOwn(seedStatements, name)) throw new Error(`Unhandled seeded table: public.${name}`);
  }
  assert.deepEqual(seeded.map(t => t.name).sort(), ['config', ...Object.keys(seedStatements)].sort(), 'Seeded table set changed: define a safe runtime seed for each table');
  for (const t of seeded) if (t.name !== 'config') {
    assert.equal(t.count, 1, `Unexpected seed rows in ${t.name}`);
    statements.push(seedStatements[t.name as keyof typeof seedStatements]);
  }
  for (const { key, value } of await rows<{ key: string; value: string }>('SELECT key, value FROM public.config ORDER BY key')) {
    let expr = literal(value);
    if (key === 'version') {
      assert.equal(value, String(LATEST_SCHEMA_VERSION));
    } else if (key === 'trust.backfill_completed_at') {
      expr = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    } else if (key === WRITE_GATE_SCAN_BASELINE_KEY) {
      const { detector_version, ...baseline } = JSON.parse(value);
      assert.equal(detector_version, WRITE_GATE_DETECTOR_VERSION);
      expr = `jsonb_set(${literal(JSON.stringify(baseline))}::jsonb, '{detector_version}', to_jsonb(__WRITE_GATE_DETECTOR_VERSION__))::text`;
    }
    statements.push(`INSERT INTO public.config (key, value) VALUES (${literal(key)}, ${expr})`);
  }

  const constraints = await rows<{ kind: string; ddl: string }>(`
    SELECT contype AS kind, format('ALTER TABLE public.%I ADD CONSTRAINT %I %s', c.relname, conname, pg_get_constraintdef(k.oid)) AS ddl
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
    WHERE c.relnamespace='public'::regnamespace AND k.contype IN ('p','u','c','x','f') ORDER BY c.relname,conname`);
  for (const c of constraints) if (c.kind !== 'f') statements.push(c.ddl);
  for (const i of await rows<{ name: string; ddl: string }>(`
    SELECT c.relname AS name, pg_get_indexdef(c.oid) AS ddl FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE c.relnamespace='public'::regnamespace AND NOT EXISTS
      (SELECT FROM pg_constraint k WHERE k.conindid=c.oid AND k.contype IN ('p','u','x')) ORDER BY c.relname`)) {
    let ddl = i.ddl;
    if (i.name === 'idx_facts_fts') ddl = ddl.replaceAll("'english'", () => "'__FTS_LANGUAGE__'");
    if (i.name === 'idx_pages_projection_waiting' || i.name === 'idx_pages_projection_waiting_words') {
      ddl = ddl.replaceAll(literal(ACTIVATION_SERVED_REVISION), () => "'__ACTIVATION_SERVED_REVISION__'");
    }
    statements.push(ddl);
  }
  for (const c of constraints) if (c.kind === 'f') statements.push(c.ddl);
  await emit(`SELECT format('CREATE VIEW public.%I AS %s',relname,pg_get_viewdef(oid)) AS ddl FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind='v' ORDER BY oid`);
  await emit(`SELECT format('CREATE POLICY %I ON public.%I AS %s FOR %s TO %s%s%s',policyname,tablename,permissive,cmd,
      (SELECT string_agg(CASE WHEN r='public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ') FROM unnest(roles) r),
      coalesce(' USING (' || qual || ')',''),coalesce(' WITH CHECK (' || with_check || ')','')) AS ddl
    FROM pg_policies WHERE schemaname='public' ORDER BY tablename,policyname`);
  for (const t of await rows<{ table: string; name: string; ddl: string; enabled: string; mode: string }>(`
    SELECT c.relname AS "table", tgname AS name, pg_get_triggerdef(t.oid) AS ddl, tgenabled AS enabled,
      format('ALTER TABLE public.%I %s TRIGGER %I', c.relname,
        CASE tgenabled WHEN 'D' THEN 'DISABLE' WHEN 'A' THEN 'ENABLE ALWAYS' WHEN 'R' THEN 'ENABLE REPLICA' END, tgname) AS mode
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT tgisinternal
    ORDER BY c.relname,tgname`)) {
    const predicate = TRUST_GENERATION_WHEN[t.table]?.update;
    statements.push(t.name === 'trust_generation_update' && predicate
      ? trustGenerationTriggerSql(t.table, 'update', predicate)[1] : t.ddl);
    if (t.enabled !== 'O') statements.push(t.mode);
  }
  await emit(`SELECT pg_get_statisticsobjdef(oid) AS ddl FROM pg_statistic_ext
    WHERE stxnamespace='public'::regnamespace ORDER BY stxname`);
  await emit(`SELECT format('ANALYZE public.%I', relname) AS ddl FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind='r' AND reltuples >= 0 ORDER BY relname`);

  return statements.map(sql => sql.trimEnd().replace(/;$/, '') + ';').join('\n\n') + '\n';
}

async function coldReplay(dims: number, model: string) {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({});
    await applyForwardReferenceBootstrap(pgliteBootstrapTarget(engine.db));
    await engine.db.exec(getPGLiteSchema(dims, model));
    const { applied, current } = await runMigrations(engine);
    assert.equal(applied, MIGRATIONS.length, 'Fresh schema must be generated by a full migration replay');
    assert.equal(current, LATEST_SCHEMA_VERSION);
    return await catalog(engine);
  } finally {
    await engine.disconnect();
  }
}

const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 2 && args[0] === '--out' && args[1]), 'Usage: build-pglite-fresh-schema.ts [--out path]');
delete process.env.GBRAIN_PGLITE_SNAPSHOT;
process.env.GBRAIN_PGLITE_NO_FRESH_SNAPSHOT = '1';
delete process.env.GBRAIN_FTS_LANGUAGE;
resetFtsLanguageCache();
const home = mkdtempSync(join(tmpdir(), 'gbrain-fresh-schema-'));
process.env.GBRAIN_HOME = home;
try {
  const a = await coldReplay(1531, 'sentinel-a:fresh-schema-model');
  const b = await coldReplay(777, 'sentinel-b:fresh-schema-model');
  const tokens = /(sentinel-[ab]:fresh-schema-model|\b1531\b|\b777\b)/g;
  const left = a.split(tokens), right = b.split(tokens);
  assert.equal(left.length, right.length, 'Sentinel boots have different SQL shapes');
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) continue;
    if (left[i] === '1531' && right[i] === '777') left[i] = right[i] = '__EMBEDDING_DIMS__';
    else if (left[i] === 'sentinel-a:fresh-schema-model' && right[i] === 'sentinel-b:fresh-schema-model') left[i] = right[i] = '__EMBEDDING_MODEL__';
    else throw new Error(`Cold replay produced non-deterministic SQL (token ${i}); check dynamic seeds`);
  }
  const template = left.join('');
  assert(template === right.join(''), 'Placeholdered templates differ');
  const unsafe = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,}|\d{4}-\d\d-\d\d[T ]\d\d:\d\d/;
  for (const [i, line] of template.split('\n').entries()) {
    assert(!unsafe.test(line), `Fresh schema line ${i + 1} contains an identity, secret or timestamp`);
  }
  const escaped = template.replace(/[\\`$]/g, ch => '\\' + ch);
  const output = args[1] ?? 'src/core/pglite-fresh-schema.generated.ts';
  writeFileSync(output, '// Generated from full legacy PGLite replays. Regenerate with bun run build:pglite-fresh-schema.\n'
    + `export const PGLITE_FRESH_SCHEMA_VERSION = ${LATEST_SCHEMA_VERSION};\nexport const PGLITE_FRESH_SCHEMA_TEMPLATE = \`${escaped}\`;\n`);
  console.log(`Wrote ${output} (schema v${LATEST_SCHEMA_VERSION}, ${MIGRATIONS.length} migrations per replay)`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
