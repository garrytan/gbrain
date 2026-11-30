---
important: security
---
**`gbrain export` no longer copies expiring signed storage links, and the credentials inside them, into exported files; it writes stable storage references instead.**

<!-- behavior-change: export_stable_storage_refs_gst4224 -->

### Fixed
- `gbrain export` wrote page bodies, frontmatter, timelines and `.raw` sidecars exactly as stored, so a signed storage link an agent had saved into a page (a Supabase `/object/sign/` or image-transform link with its `token=`, an S3, R2 or B2 presigned URL, a native B2 `?Authorization=` link, a Google Cloud Storage, Azure SAS or CDN signed URL) landed in the exported Markdown with its credential, and anything that later printed the export's links printed the credential too. Export now writes each such link as the object's stable reference (`supabase://<bucket>/<path>`, `s3://<bucket>/<key>` or `gs://<bucket>/<key>`, the form `gbrain files upload` records), or as the link without its query string when no bucket can be read from it, and says how many it replaced. Table cells and trailing punctuation stay outside the link. Where a link has no clean end (a relative link, a parenthesis or backslash escape inside it, a JSON-escaped `&`), each credential value is replaced with `REDACTED` and the rest stays as written. Tags and `.raw` sidecar values and keys are covered too. Ordinary links, including ones with their own `token=` or `sig=` parameter, are unchanged. `gbrain profile export` does the same. A fresh link still comes from `gbrain files signed-url <path>`. (GST-4224)
