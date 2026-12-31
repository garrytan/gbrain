---
kind: fix
---
gbrain extract-conversation-facts --background without --source-id now really runs. Until now its job always failed because it named no source. It queues one job per source, prints one job id for each, and --max-cost-usd holds for each source, as it does without --background. If a cron job or script of yours runs this command, it now calls your model provider and costs money; add --source-id <id> for one source, or --dry-run for a free preview.
