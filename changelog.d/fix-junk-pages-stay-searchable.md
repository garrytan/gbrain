**A page that quotes a block page or an error page no longer disappears from search.**

### Changed
- A page that contains text such as "Cloudflare Ray ID", a CAPTCHA notice or an error title is saved and searchable like any other. Before, GBrain hid it, also when it was your own note about such a page.
- Pages an older version hid for that reason stay hidden until you bring them back. `gbrain quarantine list` shows them, and `gbrain quarantine clear <slug>` makes one searchable again. Their text was never lost.
- Your own junk list (`~/.gbrain/junk-substrings.txt`) still hides what it matches. To hide such pages as before, run `gbrain config set content_sanity.junk_disposition quarantine`; `reject` refuses them.

<!-- behavior-change: junk_pages_stay_searchable -->
