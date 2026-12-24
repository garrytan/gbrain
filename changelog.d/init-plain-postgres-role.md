**`gbrain init` now finishes on a managed Postgres whose role isn't a superuser.**

### Fixed
- Schema setup stopped for good when gbrain's role had no `BYPASSRLS` or could not create an event trigger, which is normal on a managed Postgres. On a server without a Data API role (`anon`, `authenticated`, `authenticator`, `service_role`), those steps are now skipped with a warning. With such a role, as on Supabase, setup still stops and names the SQL to run. [Row-level security guide](docs/guides/rls-and-you.md#a-plain-postgres-role).
- After an administrator created the `auto_enable_rls()` function, `gbrain init` and upgrades stopped with "must be owner of function public.auto_enable_rls". They now leave a function that another role owns as it is.
- `gbrain migrate --to postgres` no longer asks for these rights on a server without a Data API role.

Contributed by @DaCal90 (the function-owner fix, #13986).
