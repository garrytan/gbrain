---
kind: breaking
exception: security
---
Over MCP, saving a page without naming a source is now also refused when the page it names is limited to some people in another source that the caller can read: by its named readers, a folder rule, what it was made from, or because the source is the owner's alone. Until now only pages marked private counted, and the save made an open copy in the shared source. The refusal names the source: send the same call with source_id set to it, or pass the shared source as source_id for a separate page on purpose. A fact saved without a visibility about somebody whose page is limited in that way is saved private and says so, as for a private page. gbrain repair visibility --class other-source lists such facts saved open earlier; it changes nothing until you apply its preview.
