---
kind: fix
---
A whole-page save that leaves out part of the page's Timeline no longer deletes it: a remote one is refused (timeline_rows_would_be_removed), also when what is missing has no date or the new text holds one copied entry, and a local one, a repeat by gbrain repair failed-writes and a capture to POST /ingest keep that part below the timeline line. To delete on purpose, send an empty Timeline section, a timeline line of your own with only the entries that should stay, or drop_timeline: true.
