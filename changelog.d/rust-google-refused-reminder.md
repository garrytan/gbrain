**The parts of a long answer keep one order, and the reranker is paid once for them; the opt-in Rust engine's reminder about a Google source says what helps.**

### Fixed
- **Asking for the next part of a search answer no longer pays the reranker again.** Each part asked it anew with the same passages, and since its scores differ a little each time, a result could come twice or not at all. Now the parts of an answer share its first order for up to ten minutes, for the same caller, question and passages. A question asked anew is ranked anew. On Postgres, PGLite and the Rust engine. Contributed by @DaCal90.
- After `gbrain engine move`, a Google source with ingest tiers, a list of private senders or access through gbrain.io was named with `gbrain sources add <name> --kind google`, which refuses such a source. The move, `gbrain sync` and `gbrain doctor` now say why it gets nothing new, and that `gbrain engine back` or `gbrain sources archive <name>` helps. Contributed by @DaCal90.
