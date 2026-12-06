// fullunit/pgreset.ts: drop and create the database FU_RESET_URL names (FORCE ends leftover sessions). Run with the cut
// tree as the working directory, so `postgres` resolves from its node_modules. Refuses a database without "test".
import postgres from 'postgres';
const u = new URL(process.env.FU_RESET_URL ?? '');
const db = decodeURIComponent(u.pathname.slice(1));
if (!/test/.test(db) || !/^[A-Za-z0-9_]+$/.test(db)) { console.error(`pgreset: refusing database "${db}" (needs "test", letters, digits, _)`); process.exit(2); }
u.pathname = '/postgres';
const sql = postgres(u.toString(), { max: 1, onnotice: () => {} });
try {
  await sql.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
  await sql.unsafe(`CREATE DATABASE "${db}"`);
  console.log(`pgreset: ${db} emptied`);
} finally { await sql.end(); }
