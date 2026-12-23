**History reads and page reads now follow one rule for withdrawn facts.**

### Changed
- `recall` with `include_expired`, `get_page`, `fetch`, `get_versions` and recorded-time reads return a withdrawn fact to the brain owner and to the trusted local command line. Other callers get replaced, lapsed and expired facts under their usual visibility.
- A page that another caller saves back keeps its withdrawn rows as stored, with their row numbers, the way it already keeps other rows that caller does not see.
<!-- behavior-change: withdrawn_history_readers -->
