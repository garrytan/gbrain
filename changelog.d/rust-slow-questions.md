**On the opt-in Rust engine, no question to a very big brain takes half a minute anymore.**

### Changed
- A question that is a whole paragraph and names several people, such as a pasted mail, took 10 to 90 seconds in a made-up brain of 1,000,000 pages. Now it takes about half a second. Of 330 different questions, 99 in 100 are answered in about half a second or less and the slowest in about one, and half of them in a tenth of a second instead of two tenths. The answers are the same. The time of an embedding model or a reranker isn't in these numbers.
- Titles that very many pages have, and pages that very many others link to, no longer slow a question down.
- `scripts/rust-next-scale/ask.ts` asks 16 kinds of questions, says which were slow, and compares the answers of two engines.
