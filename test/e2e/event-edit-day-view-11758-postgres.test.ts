import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../event-edit-day-view-11758.test.ts'));
