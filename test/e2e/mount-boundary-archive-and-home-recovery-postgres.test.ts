import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../mount-boundary-archive-and-home-recovery.test.ts'));
