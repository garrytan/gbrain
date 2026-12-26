import postgres from '#postgres'
import { randomBytes, randomUUID } from 'node:crypto';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from './db-guard.ts';
import { forgetPostgresTemplates, migratedPostgresTemplate } from './postgres-template.ts';

/** The rows a fresh schema fills with random ids and the current time; a copy of the template gets its own. */
async function renewBrainIdentity(engine:PostgresEngine):Promise<void> {
  await engine.executeRaw(`WITH brain AS (UPDATE persistence_brain SET brain_id=gen_random_uuid(), writer_version_cutoff=now()),
      source AS (UPDATE sources SET incarnation=gen_random_uuid(), created_at=now()),
      skills AS (UPDATE shared_skill_state SET token_secret=$1, serving_epoch=gen_random_uuid()),
      backfill AS (UPDATE config SET value=$2 WHERE key='trust.backfill_completed_at')
    UPDATE op_checkpoints SET completed_keys=jsonb_build_array(jsonb_build_object('cutoff', now()::text)), updated_at=now()
      WHERE op='managed-connector-migration' AND fingerprint='v2-cutoff'`, [randomBytes(32).toString('hex'), new Date().toISOString()]);
  await engine.executeRaw('UPDATE trust_policy_state SET generation=0, bumped_at=now()');
}

/**
 * Permanent receipt IDs deliberately survive source deletion; use a fresh test brain.
 * The database is a copy of a migrated template (postgres-template.ts) with its own brain identity, so no test waits for the migrations.
 * `collation: 'C'` creates it with code-point text order (LC_COLLATE 'C') whatever the server's default collation is.
 */
export async function isolatedPersistencePostgres(databaseUrl:string, connectionStyle:'instance'|'module'='instance', poolSize=4, opts:{collation?:'C'}={}):Promise<{engine:PostgresEngine;databaseUrl:string;close:()=>Promise<void>}> {
  assertSafeE2eDatabaseUrl(databaseUrl);
  const database=`gbrain_test_persistence_${randomUUID().replace(/-/g,'')}`;
  const admin=postgres(databaseUrl,{max:1,prepare:false});
  const copy=async()=>admin.unsafe(`CREATE DATABASE ${database} TEMPLATE ${await migratedPostgresTemplate(databaseUrl,opts)}`);
  try {await copy();}
  catch(error){
    if((error as {code?:string}).code!=='3D000'){await admin.end();throw error;}
    forgetPostgresTemplates(); // another process dropped it for its age
    await copy();
  }
  const url=new URL(databaseUrl);url.pathname=`/${database}`;
  const engine=new PostgresEngine();
  const close=async()=>{await engine.disconnect();await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);await admin.end();};
  try {await engine.connect({database_url:url.toString(),poolSize:connectionStyle==='module'?undefined:poolSize});await engine.initSchema({ifNeeded:true});await renewBrainIdentity(engine);return{engine,databaseUrl:url.toString(),close};}
  catch(error){await close();throw error;}
}

/** A fresh database in `encoding` with the C locale, no schema applied; `close` drops it. */
export async function encodedPostgres(databaseUrl:string, encoding:'UTF8'|'SQL_ASCII'|'LATIN1'):Promise<{engine:PostgresEngine;close:()=>Promise<void>}> {
  assertSafeE2eDatabaseUrl(databaseUrl);
  const database=`gbrain_test_encoding_${encoding.toLowerCase()}_${randomUUID().replace(/-/g,'')}`;
  const admin=postgres(databaseUrl,{max:1,prepare:false});
  await admin.unsafe(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING '${encoding}' LC_COLLATE 'C' LC_CTYPE 'C'`);
  const url=new URL(databaseUrl);url.pathname=`/${database}`;
  const engine=new PostgresEngine();
  const close=async()=>{await engine.disconnect();await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);await admin.end();};
  try {await engine.connect({database_url:url.toString(),poolSize:4});return{engine,close};}
  catch(error){await close();throw error;}
}

/**
 * One migrated template per test file: each clone (CREATE DATABASE ... TEMPLATE) is its own fresh brain,
 * so permanent receipt IDs never cross tests, without re-running every migration per test.
 */
export async function persistencePostgresTemplate(databaseUrl:string, poolSize=4, prepare?:(engine:PostgresEngine)=>Promise<void>):Promise<{clone:()=>Promise<{engine:PostgresEngine;close:()=>Promise<void>}>;dispose:()=>Promise<void>}> {
  const template=await isolatedPersistencePostgres(databaseUrl);
  try { await prepare?.(template.engine); } catch (error) { await template.close(); throw error; }
  await template.engine.disconnect();
  const name=new URL(template.databaseUrl).pathname.slice(1);
  const admin=postgres(databaseUrl,{max:1,prepare:false});
  let clones=0;
  return {
    clone:async()=>{
      const database=`${name}_${clones++}`;
      await admin.unsafe(`CREATE DATABASE ${database} TEMPLATE ${name}`);
      const url=new URL(databaseUrl);url.pathname=`/${database}`;
      const engine=new PostgresEngine();
      const close=async()=>{await engine.disconnect();await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);};
      try {await engine.connect({database_url:url.toString(),poolSize});return{engine,close};}
      catch(error){await close();throw error;}
    },
    dispose:async()=>{await admin.end();await template.close();},
  };
}
