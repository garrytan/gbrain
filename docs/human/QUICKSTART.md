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
bin/rails "db:backup:restore[latest,prod]"
```

For example -> `"db:backup:restore[2026-02-18-xgmc5.sql,prod]"`

Note - this may timeout and need rerunning.

3.3 -
Clear the cache if you already fired this up without any database yet synced

```
bin/rails runner "Rails.cache.clear"
```

Then run the app again -

```
bin/dev
```
