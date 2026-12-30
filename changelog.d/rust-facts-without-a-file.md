**On the opt-in Rust engine, every fact you can find can also be put right and forgotten, also one that belongs to no page.**

### Fixed
- In a brain copied from Postgres or PGLite, `forget`, `correct` and `remember` with `replaces` refused a fact that is on no page, or on a page without a file such as `calendar:event-1`, as if it were gone already, while `recall` went on showing it. They work on it now. It stays forgotten or replaced after a restart and after `gbrain engine back`.
- `gbrain engine back` strikes a fact that was replaced on the Rust engine out of its page's text too. Before, the next save of that page would have made it valid again. A page that was deleted since, or whose file is in your own Git repository, stays as it is, and the command names the fact and says what to do.
- A private fact kept beside an open page can be replaced as well. A fact replaced this way ends, and names what took its place.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently -->
