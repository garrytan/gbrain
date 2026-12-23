**Full CI runs no longer repeat about 650 test files on PGLite.**

### For contributors
- `persistence-validation.yml`'s 40 PostgreSQL jobs ran the PGLite side of every listed test file a second time. They now leave it out where each test uses one engine, because the unit and serial jobs already ran it.
- A file whose tests could compare PGLite with PostgreSQL still runs on both. `scripts/postgres-side-files.ts` decides that from the test's source, and a file it can't judge keeps both sides.
