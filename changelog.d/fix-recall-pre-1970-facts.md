**`gbrain recall` with no time window no longer drops facts dated before 1970.**

<!-- behavior-change: recall_pre_1970_facts -->

### Fixed

- `gbrain recall` with no filter, `gbrain recall --grep`, the one-word text fallback of `gbrain recall <word>`, and the `recall` operation with no filter now return facts dated before 1970. Before, those reads used the Unix epoch as their lower bound and silently left out a fact whose `valid_from` was earlier (a founding date, a birth), while `gbrain recall <entity>` still showed it. An explicit `--since` window is unchanged. Contributed by @Barack-zero-to-one.
