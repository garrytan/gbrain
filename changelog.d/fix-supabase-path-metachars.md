**Supabase storage refuses an object path with `#`, `?` or `%` instead of storing the file under another name.**

### Fixed
- **Supabase object paths with URL metacharacters** — The Supabase backend put the object path into the request URL unescaped, so a file whose name holds `#`, `?` or `%` was stored under a cut or decoded name, and two attachments could end up in one object (with `files mirror`, `redirect` and `restore`, a file was lost). `upload` and `uploadFile` now refuse such a path before any request, with a hint to rename the file; reads are unchanged.
