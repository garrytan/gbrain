**Facts keep the readers they had when the page they came from is deleted for good.**

### Fixed
- When a page is deleted for good, a source is removed, or a page gives its slug to another page, GBrain first settles who reads the facts that came from it, in the same transaction. A fact from a page that not everyone may read gets the label `private`. The owner still reads it with `gbrain recall`. This also covers a fact saved with `gbrain remember` about a page that doesn't hold it. Restoring a backup, which repeats later purges, does the same. Reported in part by @DaCal90.
- A `private` fact whose source page is no longer there is read by the owner only, also when a token has the private-facts permission; a member still reads one on their own page if they could read the source page. `gbrain repair open-facts` leaves it private. To share one, save it again with `gbrain remember --visibility world`.
- Reading a page's `## Facts` table again keeps such a fact `private`.
- `gbrain forget` of such a fact, with or without `--purge`, covers every copy of the same claim about the same subject, private and shared. A purge's dry run lists them first.
- Deleting a page that not everyone may read stops with `facts_left_behind`, and changes nothing, when the database login cannot read and change every fact that came from it. Run the command as the owner of the database tables.

<!-- behavior-change: facts_keep_readers_after_page_delete -->
