**`gbrain embed <slug> --background` embeds the page you named.**

### Fixed
- `gbrain embed <slug> --background` printed a job id, but the job had lost the page name and always failed, so the page stayed without embeddings. The job now carries the page, and two pages get two jobs. `gbrain embed --background` without a page or a flag is refused at once instead of queueing a job that can't run. Supersedes #15023. Contributed by @Barack-zero-to-one.
- `gbrain extract-conversation-facts --background` without `--source-id`, the command `gbrain doctor` recommends, had the same fault: its job always failed because it named no source. It now queues one job per source and prints one job id for each. As in the foreground, `--max-cost-usd` holds for each source. If a script of yours runs this command, it now does the paid work it was written for. On PGLite, where `--background` runs inline, the command refused its own flag; it runs now.

<!-- behavior-change: extract_conversation_facts_background_15023 -->
