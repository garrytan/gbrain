**`gbrain config set <setting> off` now really turns a setting off, and `on` turns it on, for every on/off setting.**

Four jobs that cost money stopped only for the exact word `false`: after `gbrain config set dream.synthesize.enabled off`, gbrain printed `Set` and paid for nightly synthesis as before. Other settings had the opposite problem: `gbrain config set search.reranker.enabled on` turned the reranker off.

### Fixed
- `true`, `on`, `yes` and `1` mean on, and `false`, `off`, `no` and `0` mean off, in any case, for every on/off setting. This includes nightly synthesis, pinned questions, imported conversations, automatic atom extraction, email open loops and the search switches (#13349).
- `gbrain config set` refuses any other word for an on/off setting and writes nothing. It used to store the word and print `Set`.
- `gbrain config set persistence.refresh_barrier true`, which the guides tell you to run, is accepted instead of refused as an unknown key.
- When you turn on something that costs money, `gbrain config set` says so and prints the command that turns it off.

### Changed
- `gbrain config set` stores one spelling, so `gbrain config get` can answer `true` after you typed `on`.
- **When you upgrade:** a setting stored earlier as `off`, `no` or `0` is now off. A stored `on` or `yes` that did nothing before still does nothing if the setting costs money or gives others access. `gbrain doctor` names each such setting under `config_switch_words`, with the command to turn it on. Other settings stored as `on` or `yes` are now on.

Nothing changes for a setting you never set, or set to `true` or `false`.

<!-- behavior-change: config_switch_words_13349 -->

Contributed by @DaCal90
