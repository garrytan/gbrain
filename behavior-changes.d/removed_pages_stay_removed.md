---
kind: fix
---
A chat with a purged page is left out whole by gbrain transcripts ingest and gbrain connectors sync, also when the chat has grown since, until gbrain pages unpurge <slug>; the run counts it (sessionsSkippedPurged, or purged for a connector) and exits 0. gbrain import of a folder leaves a deleted page deleted after the nightly cleanup erased it: an unchanged file is skipped, a changed one is refused by name and the run exits 1, until gbrain pages kept restore <id> or gbrain put <slug>.
