---
kind: add
---
gbrain dream now also looks for patterns in your private reflections, and saves them on private pages under wiki/personal/patterns-private/. Only you can read those pages. It uses one more subagent run when there are at least dream.patterns.min_evidence private reflections (default 3) and some of them are new. Patterns from open reflections stay as they are. Over a local MCP connection that isn't the owner's, list_jobs, get_job and wait_job leave out the text of jobs that work on private pages; gbrain jobs get still shows it. To turn it off, run gbrain config set dream.patterns.private false; pages already saved stay.
