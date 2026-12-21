---
bump: patch
important: data-loss
---

**Preserve remote protected tails after quoted facts markers and unquote remote write-back round trips across uploads, edits, and appends.**

### Fixed
- Refused remote page replacements that would drop content hidden behind quoted facts markers, paired quoted facts examples, or cross-pair quoted facts and takes sequences across `put_page`, `put_pages`, `capture`, `commit_page_upload` (inline and streamed), `revert_version`, and remote `sync-prepare`, while keeping `edit_page` above quoted markers, remote `append_page`, trusted local writes, local `reconcile`, and live malformed-fence `target_fence_malformed` refusals working.
- Stripped target-page read quote fences and enforced read-summarized tool-call refusals across remote `commit_page_upload` (staged and streamed), `edit_page` (`section` and `edits`, inline and segmented), and `append_page` (direct and append-mode uploads, inline and segmented) without altering frontmatter on partial writes or stripping quotes referencing other pages.
