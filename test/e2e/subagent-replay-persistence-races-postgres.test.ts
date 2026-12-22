import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../subagent-replay-persistence-races.test.ts'));
