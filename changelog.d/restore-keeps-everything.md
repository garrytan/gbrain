---
bump: patch
---

**A page you delete and restore is what it was, and stays that way at the next sync.**

### Fixed
- `gbrain restore` and `restore_page` marked a page you wrote as written by an agent, in the brain and in your own file, and left an item in `gbrain trust review`, though nothing in the page had changed. A restored page now keeps the trust it had. Contributed by @DaCal90.
- A page restored after its deletion was committed disappeared again at the next sync, until its file was committed. Its file stayed in the folder, but searches and questions no longer found the page. It now stays, also when an agent writes a new page over the name of a deleted one. Contributed by @DaCal90.
- When an older file from Git was at the page's path, a restore was refused without saying what was at stake: that file can lack facts you saved after its last commit. `gbrain restore`, `gbrain pages kept restore` and the preview of `gbrain repair file-drift` now say how many lines and saved facts the file lacks, and how to get the whole page back.
- `gbrain pages kept restore` brings the facts in a page's text back with the trust they had, a fact you confirmed or one read by a tool, instead of as new facts written by an agent.
- `gbrain pages kept restore` now counts what stayed in the copy (links from other pages, facts that aren't in the page's text, older versions, hidden entries) instead of printing the same sentence every time.

### To take advantage
- Pages restored before this version may still count as written by an agent. `gbrain trust review` lists them, with the command that takes the change back.

<!-- behavior-change: restore_keeps_page_trust_13829 -->
