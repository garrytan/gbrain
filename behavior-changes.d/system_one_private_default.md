---
kind: default
---
System One (`gbrain decide`) now sends a configured TypeSafe provider the text its slots score without holding back private pages, private facts, private takes or conversation text, like your chat and embedding providers. Before, an unset `decide.egress.private` meant deny, so those items were refused with `egress_private_denied` or left unjudged, and an unset `decide.egress.typesafe.<class>` meant deny too. Nothing runs that was off, and the daily cap (`decide.budget.daily_usd`) still applies. A `deny` you saved stays. To keep private text away from TypeSafe, run `gbrain config set decide.egress.private deny`; `decide.egress.deny_sources` still excludes whole sources from every decision provider.
