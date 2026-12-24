# gbrain-steps

Finds the other names of people and things, for the opt-in native engine, and holds its rules for days and reranking. It has no storage of its own: it reads through the `View` trait, and `gbrain-query` puts that on the permission gate.

**Nothing here reads what a question asks for.** The agent does that. It passes types, dates and names as arguments, and searches again when it needs a second step.

| File | What it does |
|---|---|
| `names.rs` | Which page a name means. Exact names only, never the nearest spelling |
| `called.rs` | Which other names something goes by, from titles and `aliases` |
| `words.rs` | Splits text into words, for looking up names |
| `day.rs` | Calendar days, spans of days and time zones |
| `rerank.rs` | A new order from a model, or the old one if anything goes wrong |

## What it guarantees

- **Pages that use only another name are found, too.** For "What can't Lix eat?" search also looks among the pages that say "Alice Example", if a page the caller can read has both as title or `aliases`. Their words are compared with the question as if it had said "Alice Example", and every second result is the next of them. Which of the two names the answer uses can't be told beforehand, so the best five for each stay in the first ten, unless a token budget ends the reply sooner.
- **A handle in `aliases`, such as `"@alice"`, is a name like any other,** in the question and in the notes, with or without its `@` and in any capitals. An e-mail address isn't one.
- **Every other name comes with the page that has both,** in `_meta.retrieval.names`.
- **A page never comes first just because its name is inside a longer question.** Only a page whose other name is the whole question does. The rest is on the [list that stays out of the rewrite](../../../../docs/architecture/rust-roadmap.md).
- **Pages the caller can't read change nothing,** and a page closed or edited meanwhile makes the question start over.

## Limits

- Another name counts only if a page has it as title or in `aliases`. What a sentence says ("Alice Example, also known as Lix") isn't read: put `aliases: [Lix]` on her page, or search again with the name the first results show.
- A handle that is an ordinary word, such as `@jade`, also finds notes with that word ("the jade plant"), because people write handles without the `@` too.
- A name that several pages have brings all of them if it is the whole question. Inside a longer question it is left out.
