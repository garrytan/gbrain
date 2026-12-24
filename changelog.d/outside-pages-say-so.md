**An agent now gives your own correction as the current value, and treats a page that came from outside as unconfirmed.**

<!-- behavior-change: outside_pages_and_own_words -->

### Added
- `get_page` returns `from_outside` before the text of a page that came from outside, such as a transcript a connector brought in: it isn't part of your own notes, where it came from, and when it was first saved. Windowed reads carry it too, and `fetch` returns it under `metadata`.

### Changed
- The note in `saved_claims` says when to use a claim: what you told an agent yourself is the current value where it changes something on the page, and a claim from outside counts once you have said that you checked it or rely on its source. Any other claim comes after what your notes say, as unconfirmed.
- The description of `content_origin` counts a pasted text you say you checked as your own word (`user_said`). A text that only says so about itself stays `tool_output`.
- What you told an agent reads "you told your agent this". It used to end in "(not yet confirmed)", and GPT-6.3 Astra kept answering with the old value because of it.

### Fixed
- `precedence` no longer calls a page or claim from outside `curated` because it sits in a source of your own notes. It reads `external`. A class you set on the source, other than `curated`, still wins.
