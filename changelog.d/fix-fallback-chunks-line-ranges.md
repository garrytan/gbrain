**Text-fallback code chunks now report accurate 1-based start and end line ranges instead of always starting at line 1 (#12063).**

### Fixed
- Replaced hardcoded `startLine: 1, endLine: countLines(chunk.text)` in `fallbackChunks` (`src/core/chunkers/code.ts`) with `chunkFallbackWithLines` (`src/core/chunkers/code-fallback.ts`), which maps recursive text chunk spans (`chunkProjectedText(..., { spans: true })`) through projected UTF-8 newline offsets to 1-based inclusive line ranges across HTML, JSON, YAML, Terraform, comment-only, masked component markup, and parse-fallback files while keeping `CHUNKER_VERSION` at 8 (Fixes #12063, reported by @bry-uips).
- Added regression tests in `test/chunkers/code-fallback-lines.test.ts` covering multi-chunk fallback formats, collapsed blank lines, repeated boilerplate blocks, hard-capped runs, CRLF and multi-byte UTF-8, masked `.svelte` markup, `capOversizedChunks` range inheritance, and PGLite `importCodeFile` persistence.
