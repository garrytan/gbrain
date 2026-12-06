---
kind: fix
---
gbrain trust claim-sources --relower now lowers trust_backfill-classified and previously relowered takes, timeline entries, and fenced facts when their parent page is lowered (while leaving owner-confirmed and directly synced rows untouched), and gbrain trust backfill and trust claim-sources now cap tiers inherited from user_confirmed pages at operator_curated while surfacing trust_raise_refused trigger refusals as consent errors instead of internal_error.
