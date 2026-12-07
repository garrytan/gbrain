**Stop unrecognized inbox-folder files from saving raw local filesystem paths as page bodies.**

### Fixed
- Inspect unrecognized file extensions dropped into `InboxFolderSource` as bounded UTF-8 text (`PAGE_MAX_BYTES` cap, `O_NOFOLLOW`, binary magic-byte and NUL-byte checks) so valid text files like `.csv`, `.yaml`, `.xml`, and `.svg` emit their inline UTF-8 content as `text/plain` while binary, oversized, invalid UTF-8, or empty drops are refused in place instead of emitting raw local paths.
- Reject `unknown` content types, non-text `metadata.is_text` payloads, and binary-signature or NUL-containing bodies inside `ingest_capture` so legacy queued jobs or non-text events never land as junk path notes.
- Require the leading `RIFF` and big-endian box-size prefixes in `detectBinarySignature` so ordinary text notes mentioning `AVI`, `WAVE`, `WEBP`, or `ftyp` are never misclassified as binary containers.
