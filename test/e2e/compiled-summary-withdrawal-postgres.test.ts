import { registerPostgresTests } from '../helpers/test-backends.ts';

// GST-5458 / sb2-01 (A1 B1 C1 D1) on real PostgreSQL: verifies COLLATE "C"
// byte-order digest parity, repeatable-read beginSnapshotRead, owner-local
// 0600 registry, immediate local-only warnings, remote zero-disclosure,
// two-stage P0 vs hygiene doctor checks, rollback-safe invalidation hooks,
// and listCorePages purge overlay.
await registerPostgresTests(() => import('../compiled-summary-withdrawal-invalidation.serial.test.ts'));
