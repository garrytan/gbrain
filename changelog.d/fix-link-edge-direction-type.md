**Inferred link extraction now keeps employment and investment edge direction accurate when a note describes a person working at a fund that invested in another company.**

### Fixed
- Wikilink, markdown-link, filesystem, and typed NER link extraction now enforce source-and-target role compatibility so organizations never emit `invested_in` or `works_at` edges pointing at people.
- Verb attachment now locates links by their exact offset, stops at sentence boundaries, recognizes `partner at`, `principal at`, and `associate at` as employment cues, avoids reversing passive `backed by` or `raised from` funding phrases, and leaves relative or appositive investment clauses attached to the fund rather than the person working there.
- Added synthetic regression tests covering wikilink, markdown-link, filesystem, database, and plain-prose NER extraction for person, fund, and portfolio company notes.
