**Stop unrecognized inbox-folder files from saving raw local filesystem paths as page bodies.**

### Fixed
- Refuse unrecognized file extensions in place inside `InboxFolderSource` so `.docx`, `.xlsx`, `.pptx`, `.csv`, `.svg`, `.yaml`, `.xml`, and hidden or extensionless drops no longer emit raw local filesystem paths as page bodies while `.md`, `.txt`, `.html`, and `.json` files keep working identically.
- Reject `metadata.is_text` false payloads, `inbox-folder` or raw-path `unknown` pointers, and NUL-containing bodies inside `ingest_capture` so legacy queued path-pointer jobs never land as junk notes while preserving inline text `unknown` emitters under `gbrain-ingestion-source-v1`.
- Tighten `detectBinarySignature` to require the 16-byte `SQLite format 3` NUL terminator, non-printable RIFF size headers alongside `RIFF` plus `WEBP`/`WAVE`/`AVI `, and big-endian box-size prefixes on `ftyp` so ordinary English notes are never misclassified as binary containers.
