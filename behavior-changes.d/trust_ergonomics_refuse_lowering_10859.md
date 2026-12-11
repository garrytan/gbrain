---
kind: add
---
put_page, edit_page, append_page, and put_pages now accept an optional refuse_lowering flag (CLI --refuse-lowering) that rejects any write whose caller tier would lower a page's stored trust tier with trust_lowering_refused instead of writing or lowering the page. gbrain people promote also adds --into-source for cross-source merges and opt-in --visibility world on personal brains, and gbrain transcripts accept-fences now supports non-transcript and edited conversation pages via --include-reviewed, --type, and --slug with preview-first confirmation.
