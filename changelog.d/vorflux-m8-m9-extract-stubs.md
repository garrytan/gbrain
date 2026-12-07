**A member's new page from name extraction is now readable by that member and the owner, the same as a normal page save; before, every member could read it.**

<!-- behavior-change: extract_entities_member_stub_readers -->

### Fixed
- extract_entities no longer replaces a page that another writer saves at the same name while it runs. During such a race, a remote caller's name is now skipped as `page_not_found`, and a local call refuses with `revision_conflict`. The page keeps its text and its label, and running the call again adds the timeline entry. Before, the race overwrote the page and reported it as `created`.
- When the import refuses a new page from name extraction (for example, text over the page size limit), extract_entities now returns that refusal. Before, it reported the page as created although nothing was saved.
- A labelled-only member can now read back the new page that name extraction creates for it. On a source where no reader label applies, a labelled-only member gets the same `access_labelled_only_unnamed` refusal that put_page gives.
- A key limited to some slug prefixes or sources is now refused for a new page from name extraction outside its grant, as put_page refuses it.
- Name extraction on a source that is archived or not registered now refuses with `source_changed` and saves nothing. Before, it could save the new page without the reader and grant checks.
- If a key's grant is revoked, or its source is archived or replaced, while name extraction saves a new page, the call now refuses (`permission_denied` or `source_changed`) and saves nothing, as put_page checks the grant again when it saves.
- When the content check refuses a new page from name extraction (the write gate under `write_gate.external_mode: reject`, or junk text under `content_sanity.junk_disposition: reject`), extract_entities now returns that refusal. Before, it saved the same text another way. A junk refusal now reaches the client as `content_rejected`, as put_page reports it, not as an internal error.
- If the normal save of a new page from name extraction fails and the plain save runs instead, the page keeps its quarantine or flag mark and its review record, or nothing is saved. Before, the plain save could store a quarantined page without its mark, so it showed in search.
- If a source is removed and created again under the same id while name extraction runs, the call now refuses with `source_changed` and saves nothing. Before, it could save the new page in the new source.
- A folder rule can decide who reads a new page that a member saves with put_page or name extraction. If that rule is removed while the page is saved, the save now refuses and saves nothing. A labelled-only member gets `access_labelled_only_unnamed`. A member whose page the rule left without its own reader label gets `revision_conflict`. Before, the page could be saved with no reader limit, so every member of the source could read it.
- After name extraction saves a new page, its later steps (the lower trust level, the source links, the timeline entry and the backlink) now apply only to the page it saved. If the owner or another writer saves over that page before those steps run, the other page keeps its trust level and gets no timeline entry or backlink from the call. Before, those steps found the page again by its name and changed the other writer's page.
- Name extraction no longer brings back a deleted page that named readers as a page with no readers line. If a member's key would do that, the call is refused with `readable_by_invalid`, as put_page refuses removing the readers line, and the deleted page stays as it was.
- A labelled-only member whose agent uses a stdio server bound to that member, directly or through the brain's running server, now gets the same `access_labelled_only_unnamed` refusal from name extraction that put_page gives it. Before, name extraction saved the new page with no reader limit.
- If the normal save of a new page from name extraction fails and a deleted page holds that name, the plain save now keeps the deleted page's last text as a saved version first. Before, that text could be lost.
- If name extraction cannot read back the new page in the same save, it now saves nothing and reports the error. Before, it kept the page and still reported the error.
- If a key's grant is revoked, or its source is archived or replaced, after name extraction saves a new page, the call no longer adds the timeline entry or the backlink to that page. Before, those later steps still ran.
- Name extraction by a remote caller now runs the same secret check on its text that put_page runs (`secrets.on_write`). Under `block` the call is refused with `secret_in_write` and saves nothing. Under `redact` the new page and the timeline entry keep the `<REDACTED:pattern>` token instead of the value. The whole text is checked, so under `block` a secret anywhere in it refuses the call. Before, a credential near a name was stored on the page and could be sent to the embedding provider. (Needs owner review before the multi-user main branch change.)

### Known limit
- On a brain with managed persistence, a page saved at the same name while name extraction runs still stops the whole call with a refusal, as before.
- On a brain with managed persistence, name extraction still lowers the trust level of its new page by name in a second save. A page saved over it between the two saves can take that lower level.
- Still open, and fixed before this work reaches the main branch, in one change due Tue Dec 15:
  - If a source is federated while put_page or name extraction saves a member's new page, the page can stay with no reader limit, because both decide its readers only before the save.
  - If a source is made owner-only while put_page or name extraction saves a member's new page, the save is not checked again for that change.
  - When name extraction finds a page that already exists at the name, it adds the timeline entry and the backlink by name, without checking again that the page and the caller's grant are still the ones it checked.
  - The backlink step checks only one end of the link, and its result can tell the caller that a page it cannot read exists.
- A member who saves a new page under a folder rule that does not list the member gets the page saved but cannot read it back. Name extraction reports `created`, and put_page reports a normal save. The rule still decides who reads the page.
- A large upload that goes through the streamed path does not check again, at the save, the folder rule that decides its readers.
- If the normal save of a new page from name extraction fails, the plain save does not add a `page.published` row to the belief history.
- If the normal save of a new page from name extraction fails its read-back check, the plain save still runs and can report the page as created.
- If a deleted page at the name is purged while the plain save of name extraction runs, the whole call can stop with an internal error instead of skipping that name.
- If the belief history cannot be updated after a page from name extraction is saved, the call can report its own new page as a create race.
