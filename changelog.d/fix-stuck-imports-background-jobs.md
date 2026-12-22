**Imports no longer stall on a spent or silent embedding provider, and background jobs run, repeat and stop as asked.**

### Fixed
- `gbrain import` and `gbrain sync` ask an embedding account that is out of quota once per file instead of waiting about 5 minutes per file. The text is saved and the chunks wait for `gbrain embed --stale`, which stops at the first such answer and picks them up again once the account is paid. Rate limits are still retried, including Google's per-minute limits, which are worded as an exceeded quota. (#12513)
- When the embedding provider accepts requests and never answers, an import or sync stops calling it after two requests in a row time out, instead of spending about 6.5 minutes on every file. It tries once more every 5 minutes, and the chunks wait for `gbrain embed --stale`. (#12514)
- `gbrain jobs submit <name> --follow` and `gbrain doctor --remediate` run only the job they submitted and its children. They no longer run everything else waiting in the queue, such as facts extraction held back by its spend caps. (#12400)
- On Postgres, repeating `gbrain embed`, `enrich` or `extract-conversation-facts` with `--background` after the first job completed queues new work instead of printing the old job id. (#12403)
- Ctrl-C on `gbrain sync` ends the process by SIGINT after its summary, so `gbrain sync && gbrain embed --stale` stops there. The stopped sync no longer queues an embedding job either; it prints the command to run instead. The same holds when a running `gbrain serve` does the sync. On a Postgres brain, one Ctrl-C used to leave that sync running inside the serve. (#12712)
- A job paused for longer than its time limit is no longer killed as soon as it resumes. (#12235)

Contributed by @DaCal90 and @Masashi-Ono0611.
