**A page's Git commit no longer waits 30 seconds after GBrain is stopped, OpenClaw skill suggestions start on slow machines, and checks fail less often for reasons outside a pull request.**

### Fixed
- **For users:** when GBrain stops while it is committing a page's file to Git, the commit is ready to run again at once. It used to wait 30 seconds, so after a quick restart the file stayed uncommitted for that long.
- **For users of the OpenClaw plugin:** the plugin no longer restarts its skill worker while the worker is still loading. On a slow or busy machine, three turns in that time restarted it, the load began again, and skill suggestions could stay away. An installed plugin keeps the bug until you run `gbrain setup openclaw` once and restart the OpenClaw gateway; `gbrain doctor` now tells you to.
- When a changed test helper has many importers, the stress check samples ten of them. If nothing runs in a sampled file because its test switch is off, the check now says `nothing ran` and stresses the next importer instead. It never counts such a file as a pass, and it still fails when a changed test file runs nothing.
- The test that installs the packed Postgres driver now runs in CI. It sat behind a switch that no job set, so it had never run there.
- More tests that often made people rerun CI no longer depend on how fast the machine is: the Rust engine's private-read tests on macOS, the keyword-search timeout test on Postgres, the hook tests that check what a hook delivers, and the OpenClaw plugin's reload tests.
