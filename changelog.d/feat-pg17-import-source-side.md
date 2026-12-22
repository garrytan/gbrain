**Add the source side of an import from a PostgreSQL 17 brain: a table list, a reader that follows a brain in use, and a row-by-row comparison.**

### Added

- `src/core/pg-import/` copies a brain out of PostgreSQL 17 into a local SQLite bundle while the brain stays in use. A killed import goes on from its last stored batch, also inside a table. Nothing in the product calls it yet, so no command or default changes.
- A comparison names the first row and column where the copy and the source differ. Its report and the import's errors show hashes instead of values, and a row's key only when it is made of integers. A key is also never part of the SQL text sent to the source.
- The import checks its rights first and names each missing one. For `REPLICATION`, `CREATE` and `USAGE` it also gives the statement that grants it. It needs no superuser and no `BYPASSRLS`. When a failure leaves a replication slot or publication on the source, the error gives the SQL that removes it.
- It refuses a brain that has a table it does not know, and one whose publication or columns were altered after the import began, instead of finishing with rows missing. `VACUUM FULL`, `CLUSTER` or `ALTER TABLE` on a copied table can also end an import; the error says to start again. A copied table that shares rows with another through inheritance is refused by name.
- Only the tables of schema `public` are copied. Materialized views, sequences no column owns, tables in other schemas and large objects are named as not copied, and a comparison then says `copied_rows_same` instead of `same`.
- A finished copy holds no text of a row that was deleted or changed during the import: the file is rewritten from its live rows at the end, which needs free disk space of about twice the size of those rows. The import checks for that space first and says how much is missing.
- A CI job runs these tests against a PostgreSQL 17 server with logical decoding, and fails when any of them is skipped or when one of its test files runs none.
