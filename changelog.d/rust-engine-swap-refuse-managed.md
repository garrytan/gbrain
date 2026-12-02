**`gbrain engine swap` now refuses to move a brain in managed storage mode to the Rust engine, because the swap does not yet carry managed mode across.**

### Changed
- A swap plan or run refuses a managed brain with the code `managed_storage` unless the managed-swap switch is on. The switch is the config key `engine.swap.managed` or the shell variable `GBRAIN_SWAP_MANAGED=1`, and it is off by default. When the variable is set, it wins. A `.env` file cannot turn the switch on. Unmanaged brains swap as before, and their plan hashes do not change.
- A source that a writer has claimed counts as managed storage, even when managed mode is off. The refusal names the claimed sources.
- The refusals and the engine swap guide no longer suggest turning managed storage off to finish a swap. The swap does not carry the deletion review holds that managed storage keeps, so retention could then delete a page that waits for review. The brain stays on its current engine until a build whose swap copies the managed-mode tables.

### Fixed
- A brain that turns managed after its plan was approved is checked again at the write fence. The check inside the fence runs under the fence's locks, so a change that commits while the fence waits is seen. A refused fence rolls back with its custody row, and nothing is copied or switched.
- `--resume` of a run whose write fence is down or only partly up reruns the same checks as a new run, so a blocker that appeared after the stop, such as a new OAuth client, refuses the resume.
- `--resume` on a managed brain names the recorded run, its state and whether the write fence is up. A run approved before the brain used managed storage can be approved again with `--resume --expect <hash>`, which is accepted only with `--to rust`.
- `--resume` of a run that already succeeded says there is nothing to resume.
