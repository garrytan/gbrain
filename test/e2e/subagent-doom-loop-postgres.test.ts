import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../subagent-doom-loop-dual-topology.test.ts'));
