---
kind: breaking
exception: data-loss
---
A Postgres brain now stays on the database it reached first until GBrain stops. If its address leaves out the host, port, database or user, GBrain takes that part from the PGHOST, PGPORT, PGDATABASE or PGUSER variable the first time it connects, and keeps it for that brain's later connections; before, a changed variable could send pages to another database. After changing one of these variables, restart GBrain. Most people need to do nothing. If you use GBrain as a library: put the host, port, database and user in each brain's address instead of changing PGDATABASE between brains, because opening the same address again after such a change is now refused with database_url_mismatch, and create a new engine for each brain, because connecting the same engine to another database is refused with database_url_mismatch. A new PGPASSWORD still works without a restart.
