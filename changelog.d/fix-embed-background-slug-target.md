---
bump: patch
---

**`gbrain embed <slug> --background` now embeds that page instead of queuing a job with no target.**

### Fixed

- `gbrain embed <slug> --background` on a brain with a worker queued a job that carried no target: it read only `--slugs`, `--all` and `--stale`, never the positional slug. The job threw `No embed target specified`, was retried once and dead-lettered, while the command had already printed a `job_id`, so the page was never embedded and nothing said so. The positional slug now travels on the job payload, the way `--slugs`, `--all` and `--stale` already did, and the handler embeds that page. On PGLite, where `--background` runs inline, the slug was already read, so only the queued path was affected. Contributed by @Barack-zero-to-one.

<!-- behavior-change: embed_background_slug_target -->
