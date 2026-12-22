**A first `gbrain init` no longer writes into another application's tables.**

### Fixed

- `gbrain init` in a database that another application already uses now stops before it reads or changes anything when that application has a table or view under one of gbrain's names, such as `config`, `pages`, `sources` or `files`. It used to overwrite `version` in a shared `config` table and add its own settings there, add columns to `pages`, `sources` and `facts`, or stop on a raw SQL error. The message names each table and says how to move it or give gbrain its own database. Existing brains, interrupted setups and databases whose other tables use different names work as before (#13352). Contributed by @DaCal90.
