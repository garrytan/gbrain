import { registerPostgresTests } from '../helpers/test-backends.ts';

// #13003, #12746: takes, grades and what is recorded against them survive a rename collision, the rename-identity repair and a twin merge on Postgres.
await registerPostgresTests(() => import('../takes-survive-rename.test.ts'), () => import('../carry-page-takes.test.ts'));
