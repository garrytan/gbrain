**Fix underscore CLI flag typos, doctor unknown-reader and drift reports, heading-scoped headcount claims, and Japanese quote grounding.**

### Fixed
- Rejected mistyped underscore long flags like `--dry_run` and `--json_output` in CLI argument validation instead of letting them silently pass, while preserving known underscore aliases such as `--dry_run` where supported and keeping prototype keys like `--__proto__` safely rejected.
- Ordered `gbrain doctor` member-access diagnostics so unknown-reader errors always appear before empty-group warnings when the displayed diagnostic list hits its display cap.
- Removed an off-by-one overcount in `gbrain doctor` maintenance-drift reporting when more than 100 older candidates exist, and labeled capped counts as lower bounds instead of exact totals.
- Preserved numeric unit claims such as headcount under a section heading when a sentence starts with a pronoun or telegraphic verb like "It has 36 employees." or "Has 36 employees.", while continuing to reject bare numbers and filler phrases like "It was 3 days ago." or "It has been 3 days.".
- Added targeted one-to-one folds for fullwidth ASCII characters, Japanese commas and periods, and halfwidth middle dots during quote grounding so Japanese evidence matches and repairs to verbatim source text, while keeping exponents, kana voicing, accents, and separate Japanese numbers intact.
