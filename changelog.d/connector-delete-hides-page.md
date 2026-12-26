---
important: data-loss
---
**What you added to a page from Google, GitHub, Slack, a meeting or iMessage is no longer lost when the item is deleted at its source.**

<!-- behavior-change: connector_delete_hides_page_13735 -->

### Fixed
- On a brain without managed writes, a sync erased the page at once, with the takes, timeline entries and tags you had added. Now the page is hidden, as after `gbrain delete`. It comes back with your additions when the item does, or with `gbrain restore <slug>` within 72 hours. After that you have a copy only you can read: `gbrain pages kept`.
- The text of the deleted item is in that copy too. To erase it for good: `gbrain delete <slug> --purge` while the page is hidden, or `gbrain pages kept erase <id>` afterwards.
- Facts saved on such a page are now hidden with it and come back with it. They used to stay searchable without their page.
- For those 72 hours, an agent that could read the page before can still read it when it asks for deleted pages, as after `gbrain delete`. Private pages stay closed. When a Slack channel becomes private, its hidden days become private too on a brain without managed writes.
- A sync that finds the item still gone may hide a restored page again.
