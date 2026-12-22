---
kind: default
---
Imported transcript pages (source_kind transcript:* or frontmatter transcript_import) no longer populate wanted_links, shell expressions and non-note asset extensions are rejected as wanted targets, and Codex guardian_review approval rollouts are skipped by default during transcripts ingest and archive. Existing imported transcript pages are left untouched; running gbrain extract --stale (or gbrain extract --stale --catch-up on large brains) prunes stale transcript-origin wanted_links rows without mutating transcript pages. Pass --include-guardian or set transcripts.codex.include_guardian true to opt back into importing Codex guardian_review rollouts.
