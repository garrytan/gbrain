---
kind: fix
---
Search and page reads now check needs_rederive so cross-source derived pages marked after a purge stay hidden. On Postgres, restricted NOBYPASSRLS read roles need SELECT and a source-scoped SELECT policy on needs_rederive (see docs/ENGINES.md under Segmented page tables). Without SELECT those reads fail closed with permission_denied (42501), and with SELECT under RLS without a permissive policy they also fail closed and return no rows. Table owners without FORCE ROW LEVEL SECURITY, BYPASSRLS roles, default Postgres installs, and PGLite need no change.
