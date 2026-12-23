---
important: data-loss
---
**Saving a page from a connected agent no longer deletes its Facts table when one row in it is damaged.**

### Fixed
- If GBrain can't read one row of a page's Facts table, it leaves the whole table out of what a connected agent reads. When the agent then saved the page, GBrain deleted every row, private ones included, and answered as if nothing was wrong (#13956). Now that save is refused and the page and its file stay as they are. The agent isn't told what the table holds. The server log names the page, the row and the line, and `gbrain repair fences --slug <page>` shows how to repair it.
- A connected agent that sends a damaged Facts table of its own can no longer replace private rows with it. That save is refused too.
- Sending the table back repaired, with every claim in it, still works, and so does saving on the machine that runs the brain.

If you lost rows this way, `gbrain history <page>` lists the earlier versions of the page.
