# gbrain-steps

Answers questions that need more than one lookup, for the opt-in native engine. It has no storage of its own: it reads through the `View` trait, and `gbrain-query` puts that on the permission gate.

| File | What it does |
|---|---|
| `question.rs`, `when.rs` | Take a question apart: what is looked for, what must be true of it, and which time belongs to which part |
| `said.rs` | Reads who met, founded, funded or worked at what from plain sentences in notes |
| `names.rs` | Which page a name means. Exact names only, never the nearest spelling |
| `links.rs`, `beliefs.rs` | Which statements hold at a time, and which were replaced |
| `solve.rs` | Works through the parts and keeps the evidence for each |
| `list.rs` | Whether a question asks for a list, and which pages would be all of it |
| `rerank.rs` | A new order from a model, or the old one if anything goes wrong |

## What it guarantees

- **Every step cites the words it rests on.** A part without support gives `unsupported` with that part named, not a guess.
- **A question it doesn't understand gets ordinary search.** `not_needed` says why.
- **Pages the caller can't read change nothing,** and a page closed or edited meanwhile makes the question start over.
- **A limit that was reached is reported.** `finished` is then false.

## Limits

- The grammar covers English.
- "I" and "we" in a note are taken to be the caller, because pages have no author field. The trace says so.
- Sentences are read by rules. One that says something in other words is missed, so sentences never prove that a list is complete.
- The store has no permission-checked read of links and facts yet. Until it has, `links.rs` and `beliefs.rs` work only in tests.
- `Limits::alike`, the least similarity that counts as "something like", fits one embedding model and has to be set again for another.
