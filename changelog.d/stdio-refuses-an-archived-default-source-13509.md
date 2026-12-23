**Agents get an error when the brain's default source was archived, instead of empty searches and saves in `default`.**

### Fixed
- When the source set with `gbrain sources default`, a `.gbrain-source` file or the current folder was archived, `gbrain serve` over stdio kept answering in the source `default`: searches found nothing, and pages and memories were saved there without a word. It now refuses with `unknown_source`, as the command line does. `whoami`, `sources_list` and calls that name a source still work.
- That error, also on the command line, now says which setting names the source and how to bring the source back or choose another one.
- `gbrain sources default` refuses an archived source.

Contributed by @DaCal90 (#13509).

<!-- behavior-change: stdio_refuses_archived_default_13509 -->
