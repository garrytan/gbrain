---
kind: fix
---
remember without a visibility now saves a fact private when its source has no page for the entity but a private page about it is in another source the caller can read; it used to be saved for everyone who reads the source. The notice private_page_elsewhere names that page and says how to save facts there (source_id) or for everyone (visibility "world"). A caller who cannot read the page gets no notice, and the fact is saved as before. An explicit visibility and share: true are kept. To find facts saved open earlier, run gbrain repair visibility --class other-source; it lists facts opened on purpose too, changes nothing until you apply the preview, and never runs by itself.
