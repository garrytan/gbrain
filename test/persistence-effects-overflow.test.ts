/** SQL reference: PostgreSQL's persistence_effects bigserial refuses exhaustion. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources(id,name) VALUES('default','Default') ON CONFLICT (id) DO NOTHING`);
});

afterAll(async () => {
  await engine.disconnect();
});

test('persistence_effects bigserial refuses an allocation after its signed maximum', async () => {
  const request = randomUUID();
  await engine.executeRaw(`INSERT INTO persistence_requests
    (id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,authority,intent_bytes,terminal_reservation)
    SELECT $1::uuid,'local_cli','reference',$2::uuid,'put_page','default',incarnation,'reference','digest','{}'::jsonb,0,0
    FROM sources WHERE id='default'`, [request, randomUUID()]);
  await engine.executeRaw(`SELECT setval(pg_get_serial_sequence('persistence_effects','id'), 9223372036854775807, true)`);

  await expect(engine.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data)
    VALUES($1::uuid,'overflow','{}'::jsonb)`, [request])).rejects.toThrow();
});
