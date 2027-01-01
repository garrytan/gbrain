**Five background jobs that said yes and did less now do what was asked.**

### Fixed
- The command `gbrain doctor` recommends for conversations without extracted facts (`gbrain extract-conversation-facts --background --max-cost-usd 5`) queued a job that always failed, because it named no source. The job now goes through every source except those in `cycle.conversation_facts_backfill.exclude_sources`, guest sources and sources another computer owns, as the nightly phase does, and the cap (5 USD when none is given) covers all of them together. The same repair through `gbrain doctor --remediate` covered only the default source; it covers all of them too. Contributed by @DaCal90.
- `gbrain skillopt <skill> --background` was refused as an unknown flag. It queues the run now. A second run with other options, or after the first one finished, gets its own job instead of the old job's number.
- `gbrain connectors sync <provider> --background` dropped `--embed` and `--window-days`, and a second sync within the same clock hour was handed the first one's job, even a finished one. The job now keeps every option, and only a sync that asks for the same thing while one is still waiting or running joins it. A sync with other options, `--all` included, starts after the one that is running. Contributed by @DaCal90.
- An `embed` job for named pages finished as completed when nothing was embedded. It fails now, with the first error in it. It isn't retried by itself, so nothing is paid twice.
- `gbrain embeddings prewarm` loaded the small sign-bit index into memory while `search.vector_bits_index` was off and no search used it. It leaves that index alone now.

<!-- behavior-change: background_jobs_do_what_was_asked_gbra2456 -->
