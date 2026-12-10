import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const keys = readFileSync(new URL('../rust/crates/gbrain-store/src/keys.rs', import.meta.url), 'utf8');
// This pins only the one-byte family registry. Native receipt tests separately
// exercise representative builders and their complete key bytes.
const oneBytePrefixes = Object.fromEntries(
  [...keys.matchAll(/^pub const (\w+): u8 = b'(.)';/gm)]
    .map(([, name, byte]) => [name, byte.charCodeAt(0)]),
);

test('native one-byte key prefixes retain their literal byte encodings', () => {
  expect(oneBytePrefixes).toEqual({
    META: 0x4d, CONFIG: 0x43, SOURCE: 0x53, PAGE: 0x50, PAGE_ID: 0x49, CHUNK: 0x4b,
    POSTING: 0x54, VERSION: 0x56, REQUEST: 0x4a, REQUEST_ID: 0x6a, WRITER: 0x57,
    LINK: 0x4c, LINK_TO: 0x6c, LINK_UNIQUE: 0x55, LINK_ORIGIN: 0x4f, TIMELINE: 0x45,
    TIMELINE_DEDUP: 0x44, TIMELINE_LATEST: 0x47, PAGE_ORIGIN: 0x6f, PAGE_OPS: 0x70,
    EXTRACTION: 0x65, ALIAS: 0x6b, PAGE_BODY: 0x62, FACT: 0x46, ONTOLOGY: 0x4e,
    TAKE: 0x41, CONTRADICTIONS: 0x51, DREAM_VERDICT: 0x59, EVAL_CAPTURE: 0x5a,
    CODE_EDGE: 0x48, CODE_TRAVERSAL_CACHE: 0x67, SALIENCE: 0x73, INGEST_LOG: 0x6e,
    RAW_FILES: 0x72, LINK_QUERIES: 0x71, TIMELINE_QUERIES: 0x75, TRIGRAM: 0x52,
    CHUNK_QUERIES: 0x63, VECTOR: 0x58, EMBEDDING_STATE: 0x42, LOCK_QUEUE: 0x77,
    RELATION_CATALOG: 0x76, PERSISTENCE: 0x64, JOBS: 0x6d, TRUST: 0x74, TELEMETRY: 0x61,
    DREAM_SYNTHESIS_COMPLETION: 0x66, ENTITY_IDENTITY: 0x69, SESSION_STATE: 0x79,
    DERIVED_GENERATION: 0x68, ACCESS_MEMBERS: 0x78, ACCESS_RULES: 0x7a, GUEST_SOURCE: 0x30,
    REASON_TOMBSTONE: 0x31, SECRET_STORE: 0x33, FAMILY_ESCAPE: 0x7e,
    PEOPLE_PROMOTION_RECEIPT: 0x34,
  });
  expect(new Set(Object.values(oneBytePrefixes)).size).toBe(Object.keys(oneBytePrefixes).length);
});
