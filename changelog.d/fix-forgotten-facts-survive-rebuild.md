**A fact you had GBrain forget stays forgotten when the brain is built again from Git.**

### Fixed
- Until now a forgotten fact was only struck in its page. A brain built again from its repository could save it once more, and nothing said so. Each forgotten fact now gets a small file under `.gbrain/withdrawals/` in the source's repository, and every sync reads those files before it imports a page. A file names the page and holds a fingerprint of the fact, never its text.
- Facts forgotten before this version get their files at the next sync, in one local commit. `gbrain sources git-gap <source>` shows beforehand how many that will be.
- If you forget a fact on one machine, a synced clone ends it as well.
- Some stay in the database only: on a `canonical: git` source those on or from private pages, and everything in folders or sources GBrain doesn't commit to. `git-gap` counts them by reason. Your database backup has them, so keep making one.
<!-- behavior-change: forgotten_facts_in_git -->
