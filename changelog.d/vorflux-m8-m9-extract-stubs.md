**A member's new page from name extraction is now readable by that member and the owner, the same as a normal page save; before, every member could read it.**

<!-- behavior-change: extract_entities_member_stub_readers -->

### Fixed
- extract_entities no longer replaces a page that another writer saves at the same name while it runs. A page the caller cannot read keeps its text and its label, and that name is reported as skipped (`page_not_found`). A page the caller can read also keeps its body and its label, and that name is skipped the same way, with no timeline entry added; run the call again to add it. A local call refuses with `revision_conflict` instead.
- When the import refuses a new page from name extraction (for example, text over the page size limit), extract_entities now returns that refusal. Before, it reported the page as created although nothing was saved.
- A labelled-only member can now read back the new page that name extraction creates for it. On a source where no reader label applies, a labelled-only member gets the same `access_labelled_only_unnamed` refusal that put_page gives.
- A key limited to some slug prefixes or sources is now refused for a new page from name extraction outside its grant, as put_page refuses it.
- Name extraction on a source that is archived or not registered now refuses with `source_changed` and saves nothing. Before, it could save the new page without the reader and grant checks.
- If a key's grant is revoked, or its source is archived or replaced, while name extraction saves a new page, the call now refuses (`permission_denied` or `source_changed`) and saves nothing, as put_page checks the grant again when it saves.
- When the content check refuses a new page from name extraction (the write gate under `write_gate.external_mode: reject`, or junk text under `content_sanity.junk_disposition: reject`), extract_entities now returns that refusal. Before, it saved the same text another way. A junk refusal now reaches the client as `content_rejected`, as put_page reports it, not as an internal error.
- If the normal save of a new page from name extraction fails and the plain save runs instead, the page keeps its quarantine or flag mark and its review record, or nothing is saved. Before, the plain save could store a quarantined page without its mark, so it showed in search.
- If a source is removed and created again under the same id while name extraction runs, the call now refuses with `source_changed` and saves nothing. Before, it could save the new page in the new source.
- If the folder rule that decides who reads a member's new page is removed while name extraction saves it, the call now refuses with `revision_conflict` and saves nothing. Before, the page could be saved with no reader limit, so every member could read it.
- Name extraction no longer brings back a deleted page that named readers as a page with no readers line. If a member's key would do that, the call is refused with `readable_by_invalid`, as put_page refuses removing the readers line, and the deleted page stays as it was.

### Known limit
- On a brain with managed persistence, a page saved at the same name while name extraction runs still stops the whole call with a refusal, as before.
