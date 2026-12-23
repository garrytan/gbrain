---
kind: breaking
exception: security
---
Run gbrain doctor --only spend_caps once. Until now gbrain config set saved a spending cap exactly as typed, also when gbrain could not read it: 0,50 or $0.50 on dream.synthesize.budget_usd answered Set, and each run could spend the $5 default. The check lists every cap stored that way with the amount gbrain reads instead. Nothing is changed for you: set the cap again as a plain number with a dot, such as 0.50. From this version such a value is refused with exit code 2 and the earlier cap stays. That includes off on a cap that only knows unlimited, and 0 on a cap where 0 meant the default (embed.backfill_max_usd, embed.backfill_max_usd_per_source_24h, embed.max_usd_per_page, derive.max_usd_per_page, search.image_query.daily_budget_usd_per_client and the two cycle.skillopt caps), so a script that sets one of those needs a different value.
