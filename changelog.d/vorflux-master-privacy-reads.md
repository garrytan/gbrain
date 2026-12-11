important: security
**Remote readers no longer see text of a page they cannot read when another page cites it.**

### Fixed
- Every remote read surface (get_page full and partial reads, windows, sections, grep, line anchors, as_of and known_as_of history, get_versions bodies, chunks, keyword search, recall and assemble_evidence) now drops citation blocks whose source page the caller cannot read; callers who can read the cited page keep their exact previous output.
- Keyword search answers only from text the caller may read, with the same answer for a query word that is hidden and one that does not exist.
- A segmented page with a hidden citation refuses its remote partial and fetch reads with `body_hidden_citation` instead of leaking cited text across segment cuts, and its tail digest is withheld, as is any page's tail when its region holds a hidden citation (also for append_page expected_tail_sha256).
- get_timeline and the Life Chronicle reads (chronicle_day, chronicle_since, chronicle_on_this_day) drop an entry whose free-text source names a page the caller cannot read. The member-access and privacy part of that check runs before the read's limit; an entry hidden only by the rest of the check (trust floor, quarantine, re-derive hold, a missing page path) still uses a slot of the limit, so a remote read can return fewer entries than its limit.
- The exact-phrase search's snippets and the image-similarity search answers filter hidden citation blocks too, and a search row whose page cannot even be resolved fails closed instead of crashing. The keyword search count no longer counts a page that matched only through hidden citation text.
- A whole-page replace that would delete a citation its writer cannot read is refused the same way for a streamed upload (begin_page_upload, upload_page_part, commit_page_upload) as for put_page.
- A soft-deleted quarantined page keeps hiding the citations and timeline entries that name it.
- Historical get_page reads (as_of, known_as_of) no longer mark a room as able to read a page whose body quotes a page the room's members cannot read, including a large, segmented or body: none recorded-time read.
- A large page whose citation follows a fenced code block with a blank line now refuses a remote partial read, like any other hidden citation. Pages stored before this change keep their old citation record until their body is rewritten.
- A remote CJK keyword search that times out still returns a degraded `keyword_candidates_incomplete` result instead of failing; its match count reads as unavailable, so it cannot count hidden pages.
- Remote keyword searches through a second-process brain owner keep working: the owner applies the caller's hidden-citation filter itself.
