---
kind: default
---
A page that reads like a block page, CAPTCHA or error page (for example a note quoting "Cloudflare Ray ID") is no longer hidden from search. It is marked content_flag junk_pattern and stays searchable, and the upgrade makes pages hidden for that reason searchable again. Your own junk list still hides what it matches. To hide built-in matches as before, run: gbrain config set content_sanity.junk_disposition quarantine
