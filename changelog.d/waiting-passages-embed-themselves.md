**Every saved page can be found by meaning without a command: long pages and archived conversations no longer wait for one.**

<!-- behavior-change: waiting_pages_embed_gbra2446 -->

### Fixed
- Long pages could stay without embeddings. An earlier GBrain marked pages over 500 KB as too large, and after the limit rose to 24 MB the mark stayed, or the upgrade held the page for an approval that nobody saw. The next embed run now takes the old mark off and embeds the page. A page you marked yourself, or one over your own size limit, stays as it is.
- Pages held by that upgrade, or by the conversation archive when it catches up on older days, now start by themselves when embedding all of them costs no more than $5, or than your own `sync.cost_gate_min_usd`. With `spend.posture tokenmax`, or a provider that bills nothing, they always start. Your limits for a run, a day, a source and a page stay in force. If it costs more, your agent asks once, with the amount, and all of them wait for your answer: approving one source doesn't start the rest. An imported call that was held still waits for your yes.
- They run in portions beside other work, short pages first, so one very long page doesn't hold up the rest. A page too long for one run keeps what that run finished; before, a long page stored in one piece lost it, and every run sent and paid for the same text again.
- `gbrain doctor` said "100% coverage, 0 missing" while such pages waited. It now says how many passages have waited more than two days, on how many pages and why. Its size check also counts pages stored in segments.
