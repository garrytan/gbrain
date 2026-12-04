---
important: security
---
**Postgres connections now default to TLS 1.3, verify certificates on Supabase and Neon cloud hosts, negotiate SCRAM-SHA-256-PLUS channel binding, and refuse legacy MD5 password authentication by default.**

<!-- behavior-change: postgres_tls_hardening_gst5004 -->

### Security
- Default TLS connections in the vendored Postgres driver to `TLSv1.3` minimum with explicit `ssl_min_protocol_version=TLSv1.2` and `PGSSLMINPROTOCOLVERSION=TLSv1.2` opt-out for older endpoints.
- Default Supabase (`*.pooler.supabase.com`, `*.pooler.supabase.co`, `db.*.supabase.co`) and Neon (`*.neon.tech`) connections to `sslmode=verify-full`, merging runtime root certificates with the bundled Supabase Root 2021 CA for Supabase hosts while preserving `sslmode=require` for AWS RDS without `sslrootcert`, Render internal hosts, and self-hosted private-CA servers.
- Add `sslrootcert` file and `PGSSLROOTCERT` / `PGSSLMODE` support, distinguish `verify-ca` from hostname-checked `verify-full` (including IP SANs), and strip client-only TLS and auth query parameters from Postgres startup parameters.
- Refuse legacy `AuthenticationMD5Password` challenges before reading credentials unless explicitly enabled via `allow_md5_auth=true` or `GBRAIN_PG_ALLOW_MD5_AUTH=1`, and add `SCRAM-SHA-256-PLUS` (`tls-server-end-point`) channel binding controlled by `channel_binding` and `PGCHANNELBINDING`.
- Surface coded connect errors (`postgres_tls_cert_untrusted`, `postgres_tls13_unsupported`, `postgres_md5_auth_refused`, `postgres_channel_binding_required`), prevent `gbrain db-repair` from downgrading TLS verification failures to `sslmode=require`, and warn in `gbrain doctor --only postgres_tls` on explicit `sslmode=require`, TLS 1.2 downgrades, or MD5 opt-in.
