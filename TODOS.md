# TODOS

## Email Ingestion

- **Install hosted recipes into tenant containers at provision time.**
  **Priority:** P2

  `priv/recipes/credential-gateway-hosted.md` and `email-to-brain-hosted.md`
  exist in the repo but `ProvisionJob` doesn't copy them into the tenant's
  `/opt/gbrain/recipes/` directory. New tenants won't auto-use hosted mode
  until this lands — in PR #15 the cc6273 container was hot-configured
  manually to prove end-to-end.

  Fix: either `docker cp` the recipes at provision boot, or bake them into
  the runtime image via `COPY priv/recipes/*-hosted.md` in the Dockerfile.
  Files: `lib/gbrain/workers/provision_job.ex`, `docker/gbrain-runtime/Dockerfile`.

- **Per-tenant envelope encryption of collector digest files.**
  **Priority:** P3

  `/data/email-collector/messages/*.json` and `digests/*.md` store real
  email metadata (sender, subject, snippet) in plaintext on the tenant
  volume. Fly volumes are encrypted at rest at the platform level, but a
  container-level compromise reads everything. Wrap writes in a per-tenant
  key we rotate independently of the volume.

- **Retention policy for collector messages.**
  **Priority:** P3

  Collector keeps every `messages/{date}/{account}.json` forever. Once the
  enrichment agent has consumed a digest and written brain pages, the raw
  JSON is redundant. Drop messages/ older than N days (configurable,
  default 30).

- **Access audit for `gbrain-email-collector` invocations.**
  **Priority:** P4

  Token mints go through `token_mint_audit` but the collector itself has
  no invocation log. A shell-session read of past digests wouldn't leave
  a trace. Log every `gbrain-email-collector collect|digest` call with
  argv + timestamp.

- **Upstream the pre-built collector to `garrytan/gbrain`.**
  **Priority:** P4

  Right now the collector lives under `docker/gbrain-runtime/email-collector/`.
  Offer it to Garry as an opt-in reference implementation of his
  `email-to-brain` recipe's deterministic layer. Upstreaming avoids
  carrying a private fork forever and lets solo CLI users skip the
  20-minute LLM-authored install.

## Chat / OpenClaw

- **Fail loud when ANTHROPIC_API_KEY is missing at provision time.**
  **Priority:** P1

  Today `GBrain.Workers.ProvisionJob.anthropic_env/0` silently returns `[]` when
  `System.get_env("ANTHROPIC_API_KEY")` is missing. The resulting tenant container
  boots, passes health checks, and looks fine in the DB — but every chat call
  fails with a generic "I couldn't process that right now" because the entrypoint
  had nothing to seed `auth-profiles.json` with. Diagnosed twice in one session
  (PR #10 QA hit it). Fix: raise at provision time if the key is missing on the
  host, or refuse to mark the tenant `ready_for_onboarding` until the container
  reports `openclaw gateway health == OK` AND the auth profile is present.

  Files: `lib/gbrain/workers/provision_job.ex`, `lib/gbrain/tenants.ex`,
  `docker/gbrain-runtime/entrypoint.sh`.

- **Gateway auth via per-container token instead of `--auth none`.**
  **Priority:** P3

  Today the warm openclaw gateway listens on loopback with no auth. Fine for a
  single-tenant container; gets sketchy once we add sidecars. Generate a random
  token in the entrypoint, pass to gateway via `--token` and to the agent CLI via
  `OPENCLAW_GATEWAY_TOKEN`.

- **Rotate/cap gateway logs.**
  **Priority:** P3

  `openclaw gateway run`'s stdout goes straight to container stdout with no cap.
  Real chat volume drowns the log; debug output can include system prompts and
  tool schemas. Send to a rotating file or filter.

- **Watchdog for a wedged-but-alive gateway.**
  **Priority:** P3

  Supervisord restarts crashed processes but won't catch a gateway that's "alive"
  yet unresponsive (WebSocket hung, MCP deadlocked). Add a minute-ly health
  probe with a restart threshold.

- **Gateway health gate in the entrypoint.**
  **Priority:** P3

  `exec supervisord` right now declares the container ready as soon as the
  process stays alive 3s. Before handing control, poll `openclaw gateway
  health` for up to ~30s so broken images fail loud instead of quietly shipping
  broken chat.

- **Recovery path for a stale PGLite lock.**
  **Priority:** P4

  If the warm gateway crashes uncleanly, PGLite may leave a stale lock that
  blocks the next gateway start. Document recovery steps or have the entrypoint
  clean stale locks pre-start.

- **Merge, don't overwrite, auth-profiles.json.**
  **Priority:** P4

  Current entrypoint rewrites the whole file when the key rotates. If openclaw
  ever persists OAuth state there, we'd wipe it on every key rotation. Use
  `jq` to patch only the `anthropic:default` profile.

## Completed
