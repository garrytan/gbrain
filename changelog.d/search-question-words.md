**Search finds a page by the question's own words when no page holds all of them, and a page's folder no longer hides a better match.**

<!-- behavior-change: search_question_words -->

### Fixed
- On a brain with embeddings, a page that held every word of a question but one was dropped from the results unless its meaning was close too. Such a page now counts by how much of the question it holds, rare words weighing more. Pages that share only common words with the question still don't count.
- A lower-case "or" inside a question ("Which suppliers did Acme order timber or equipment from in May?") was read as the search operator, so every page about equipment in May came first. In a question of more than four words it is now a word. `OR` in upper case, quotes, exclusions and short searches work as before.
- The default folder weights put a poor match under `originals/`, `concepts/` or `people/` ahead of a good one elsewhere, and pushed pages in `daily/` out of the results. They now settle near-ties only. `archive/`, chat transcripts and machine-written pages stay lower, and weights you set yourself in `search.source_boosts` work as before.

On 277 practice questions over 75,000 notes, 10 results each, all needed pages came back for 91% instead of 88% with one embedding model and 88% instead of 84% with another; with the notes spread over the default folders it was 92% instead of 81%. The same 60 LongMemEval questions find all needed sessions in the first 10 as often as before (98%); in the first 3 it is 82% instead of 87%, because pages holding the question's words now stand among them. A search takes about 10 milliseconds longer: 116 instead of 108 at 75,000 notes, 185 instead of 168 at 600,000 (median, without a reranker).
