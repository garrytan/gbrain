import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../extract-atoms-acl-metadata-preservation.test.ts'));
