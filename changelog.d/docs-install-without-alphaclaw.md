**The personal-brain tutorial installs OpenClaw straight from its own Render blueprint and no longer needs AlphaClaw.**

### Changed
- [Set up your personal AI agent + brain](docs/tutorials/personal-brain.md) now covers every step in the order you run it: deploy OpenClaw on Render, add your keys, connect Telegram, push the workspace to GitHub, install GBrain, add the brain repo, and connect the two. Everything you install sits on Render's disk, so it survives a redeploy.
- The tutorial turns on Git durability, so pages the agent writes reach your brain repo on GitHub without you doing anything.
- The [company brain tutorial](docs/tutorials/company-brain.md) shows how to schedule a teammate's job with `openclaw cron add`.

### Fixed
- The OpenClaw guide says to add `--no-probe` to `openclaw mcp add` while the gateway is running. OpenClaw refuses the command without it.
- The Supabase step saves `GBRAIN_DIRECT_DATABASE_URL` in `~/.gbrain/.env`. OpenClaw starts GBrain without your shell's variables, so the old `export` never reached it.
