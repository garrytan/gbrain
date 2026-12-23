**A big reference library no longer puts its pages into answers to everyday questions.**

<!-- behavior-change: library_quiet_on_ordinary_questions -->

### Fixed
- With a large archive attached, such as a month of newspapers, most everyday questions ("Who is coming to dinner on Friday?") came back with up to five unrelated archive pages, because common words meet on some page of any big archive. `query`, `search` and `recall` now quote a page unasked only when its words meet there far less often by chance. Otherwise the agent gets one notice per session that names the library and how to ask it (`libraries: ["<slug>"]`). Libraries with fewer than 200 passages, questions that name a library, and quoted phrases work as before.
