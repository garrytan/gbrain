---
kind: fix
---
A sync of Google, Apple Contacts or Meetings no longer writes on or deletes a page you wrote yourself, even if it has the id of a contact, event or meeting in its header. The item gets its own page beside yours, so there can be two. A GitHub sync leaves other pages in its folders alone too. Earlier versions could delete such a page without saying so. To get one back: gbrain restore <page> within 72 hours, later gbrain pages kept and gbrain pages kept restore <id>. If the service's text is on your page, gbrain history <page> and gbrain revert <page> <version> bring yours back.
