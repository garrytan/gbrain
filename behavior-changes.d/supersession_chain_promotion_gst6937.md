---
kind: default
---
Search and query now walk same-source supersedes chains up to 8 hops (capped at 64 traversed nodes across the top 15 fused score anchors plus up to 5 exact keyword anchors, with up to 6 promotions per query) and promote the active canonical page above a superseded match when the caller's read, privacy, trust, and safe-chunk filters permit it. Divergent forks retain the top two most recent canonical leaves and stamp supersession_fork on those rows, while mutual cycles neither demote nor promote. Uncurated manual links without matching origin or trust floors still downrank older pages but never promote a replacement. Set gbrain config set search.supersession_promote false to roll back cleanly to the prior single-hop downranking baseline with no canonical promotion.
