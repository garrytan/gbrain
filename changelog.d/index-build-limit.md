**An upgrade on a very large brain no longer stops because building an index takes too long.**

On Postgres, a migration that only builds indexes (such as v364) ran under the database connection's time limit: 30 minutes, 5 minutes, or 2 minutes on Supabase. `gbrain apply-migrations --yes --statement-timeout 120` did not change that. These builds block no writes, so on a direct or session connection they now run without a limit. If gbrain knows only a transaction-mode pooler, the error now says what helps: set `GBRAIN_DIRECT_DATABASE_URL` and run `gbrain apply-migrations --yes` again.
