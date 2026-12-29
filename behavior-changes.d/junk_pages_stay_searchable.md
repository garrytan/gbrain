---
kind: default
---
A page that reads like a block page, CAPTCHA or error page (for example a note quoting "Cloudflare Ray ID") is no longer hidden from search. Pages an earlier version hid for that reason stay hidden until you bring them back: gbrain quarantine list shows them, and gbrain quarantine clear <slug> makes one searchable again. Your own junk list still hides what it matches. To hide such pages as before, run: gbrain config set content_sanity.junk_disposition quarantine
