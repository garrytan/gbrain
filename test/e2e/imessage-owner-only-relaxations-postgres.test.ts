import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../imessage-owner-only-relaxations.test.ts'));
