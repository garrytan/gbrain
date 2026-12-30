import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../mcp-listing-fit.test.ts'));
