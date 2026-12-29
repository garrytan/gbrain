import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../converters/document-fidelity-13162.test.ts'));
