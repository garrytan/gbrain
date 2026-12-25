**A first `gbrain init` that was stopped or refused is finished by the next one.**

### Fixed
- When a first `gbrain init` was stopped, for example with Ctrl-C on Postgres, or refused, the next one said "Brain ready" but left managed writes off, and on Postgres agents then couldn't save pages. As long as nothing was saved in the brain, the next `gbrain init` now completes the setup, also on a brain an earlier version left in this state.
- `gbrain init --content-root` on a folder that already has files stops before it creates anything, and says how to use that folder.
- A first `gbrain init` works in a folder with a `.gbrain-source` file, or with `GBRAIN_SOURCE` set, for a source of another brain.
- On Postgres, running `gbrain init` again right after stopping it no longer fails with `duplicate key value violates unique constraint "pg_extension_name_index"`.
- `gbrain init` works again on a finished brain whose content folder got a new device number, which can happen after a restart.

### Changed
- On a brain that already holds data and has managed writes off, `gbrain init` says so and gives the command that turns them on.

<!-- behavior-change: init_finishes_stopped_first_setup_13995 -->
