---
kind: default
---
search.evidence_date_header now defaults to on across fresh and upgraded brains, prepending a one-line [observed YYYY-MM-DD] or [observed unknown] header to search, query, and recall evidence blocks (including non-conversation pages and chunk-mode calls) and attaching date_header to recall facts. Observation dates come strictly from page observation sources (filename, date, published, created) and never from event_date or database row timestamps. Set search.evidence_date_header to false, off, 0, or no to opt out cleanly.
