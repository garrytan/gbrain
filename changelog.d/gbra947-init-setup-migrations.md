**A new `gbrain init` now finishes its own setup and proves memory works: no "5 setup migration(s) pending" line, and a save-and-recall check on a throwaway brain instead of a test fact in yours.**

<!-- behavior-change: init_finishes_first_run_gst4182 -->

### Changed
- A fresh `gbrain init` (PGLite or Postgres, with or without a git repository) runs the setup migrations a new brain starts with, using the same policy `gbrain setup` already used, and prints one `[init] Migrations: … applied by init without installing services …; none pending.` line. v0.11.0 still waits when it would edit an existing `~/.claude/AGENTS.md`, `~/.openclaw/AGENTS.md` or OpenClaw cron manifest, and the line names the file and the finishing command.
- Init then checks memory on a throwaway check brain in a temporary home (keyless, no database URL, no provider key): it saves a unique note with `remember`, requires `recall` to return it, and deletes the check brain. Your brain gets no test fact, and the quickstart no longer asks you to save one.
- The human readout lists the engine, brain path, keys, setup migrations, the memory check and the hosted option once, then the quickstart. `init --json` adds `first_value` (`setup_migrations` and `memory_check`), and `gbrain setup` prints the memory check for the brain it creates.
- `gbrain setup`'s history readout claims recall only after one imported session comes back: it runs `gbrain query` for the first suggested question's topic and prints `Recall check: passed` before the questions, or withholds the questions and says nothing came back. An accepted import still publishing says it is pending and not yet recallable.
- `GBRAIN_INIT_SKIP_FIRST_RUN=1` skips the migrations and the check (the old pending line comes back); the test preloads set it.
