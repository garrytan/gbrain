**A page that quotes a block page or an error page no longer disappears from search.**

### Changed
- A page that contains text such as "Cloudflare Ray ID", a CAPTCHA notice or an error title is saved, searchable and marked `content_flag: junk_pattern`. Before, GBrain hid it, also when it was your own note about such a page.
- `gbrain post-upgrade` makes pages an older version hid for that reason searchable again. Their text was never lost.
- Your own junk list (`~/.gbrain/junk-substrings.txt`) still hides what it matches. To hide built-in matches as before, run `gbrain config set content_sanity.junk_disposition quarantine`. `reject` refuses them, and `flag` only marks them, also for your own list.
- `gbrain doctor` lists such pages without a warning.
- Making a hidden page searchable again, also with `gbrain quarantine clear`, keeps where the page came from and how far it is trusted. On a managed brain it used to reset both and to add `source_kind: put_page` to the file.

<!-- behavior-change: junk_pages_stay_searchable -->
