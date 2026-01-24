# Data Science Projects

This folder contains documentation, analysis, and artifacts for data science work on Garry's List.

## Structure

Each project gets its own folder with:
- `README.md` - Project overview, decisions, stats, and how to run
- `RECOVERY_NOTES.md` - How to resume if interrupted (for long-running jobs)
- Analysis notebooks or scripts (if any)
- Output artifacts (if not in db/seeds)

Logs stay in `log/` following Rails conventions, but are referenced from project READMEs.

## Projects

| Project | Description | Status |
|---------|-------------|--------|
| [garrys_tweets](./garrys_tweets/) | Import Twitter archive with political filter, thread/quote context | **Complete** |

## Rake Tasks

Data science rake tasks live in `lib/tasks/` (Rails convention) but are documented here:

| Namespace | Description | Docs |
|-----------|-------------|------|
| `twitter_archive:*` | Twitter archive import pipeline (reusable for any account) | [garrys_tweets](./garrys_tweets/) |

## Conventions

- Document decisions and rationale in README
- Log all batch operations with timestamps and IDs
- Track progress in JSON for crash recovery
- Design idempotent operations (safe to re-run)
- Calculate time estimates before starting long jobs
