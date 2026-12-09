Added regression checks for folder rules removed during a member page save and for extraction steps bound to the saved page id and revision. New-stub checks cover atomic trust and mention writes, including rollback on a mention failure.

Known limits remain:
- Timeline receipt lookup can attach audit attribution to a matching entry in another source when page, date, and summary match. This does not change page access.
- On an unmanaged brain, extraction skips a hidden page as `page_not_found`, but creates a missing page. The reply can distinguish those cases.
- Managed same-name extraction can refuse the whole call during a create race. The separate managed-race follow-up remains open.
