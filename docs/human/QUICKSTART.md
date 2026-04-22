Quickstart Steps for New Devs

**1 - ENVIRONMENT VARS**

Paste development.key and production.key into the /config/credentials folder

**2 - WORKSPACE SETUP**

Run

```
bin/setup-workspace
```

this is a script that sets up the workspace.

- Links up env vars
- Dev (local) Database creation and naming
- Runs db migrations to ensure local databases have same schema as up to date prod db

From here, you should be able to run

```
bin/dev
```

in terminal, then go to localhost:3000 and see the homepage (with no data/articles loading)

**3 - LOCAL DATABASE DATA SYNCING**

3.1 - First, list available backups ->

```
bin/rails "db:backup:list[prod]"
```

3.2 - Then, restore the latest one (look at latest date) ->

```
bin/rails "db:backup:restore_lite[latest,dev]"
```

**Prefer the lite backup for local work** — it's ~130 MB (vs 1.85 GB full), downloads in seconds, and keeps everything except bulk-data tables (email history, posts, RAG chunks, analytics). Schema is identical to prod. Use the full backup only when you specifically need archival data.

Full backup command:
```
bin/rails "db:backup:restore[latest,prod]"
```

For example -> `"db:backup:restore_lite[2026-02-18-xgmc5.sql,dev]"` or `"db:backup:restore[2026-02-18-xgmc5.sql,prod]"`

Note - full restore may timeout and need rerunning; lite rarely does.

3.3 -
Clear the cache if you already fired this up without any database yet synced

```
bin/rails runner "Rails.cache.clear"
```

Then run the app again -

```
bin/dev
```
