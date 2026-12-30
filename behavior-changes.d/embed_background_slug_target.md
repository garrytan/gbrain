---
kind: fix
---
The `gbrain embed` background payload builder now resolves the positional slug and puts it on the queued job, so `embed <slug> --background` embeds that page. Before, the builder read only --slugs, --all and --stale, so a single-page background run queued a job with no target that threw No embed target specified and dead-lettered after printing a job_id. A run with --slugs, --all or --stale is unchanged, and the inline PGLite fallback already read the slug.
