---
kind: fix
---
On a Rust brain, adding a fact whose confidence is NaN now fails with the same database error PGLite and Postgres give (code 23514, a check constraint violation on the facts table, with the same message). Before, the error a Rust brain raised for it did not carry that code, constraint and table. The refusal itself is unchanged.
