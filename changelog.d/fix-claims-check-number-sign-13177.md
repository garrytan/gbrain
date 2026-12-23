**`gbrain claims check` no longer accepts a profit where the approved fact says a loss.**

### Fixed
- `gbrain claims check` and `check_claims` ignored a minus sign, so a draft saying "margin was 8%" was marked supported by an approved line saying -8%. A minus right before a number or its currency symbol (`-8%`, `−8%`, `-$2.1M`, `$-2.1M`) now counts, and the opposite sign is a conflict. Ranges such as `10-12` and `10%-12%`, names such as `B-8` and list bullets are read as before.
- Not covered yet: "minus 8%", "($2,100,000)" and "an operating loss of 8%" are still read as positive numbers (#13177). Contributed by @Barack-zero-to-one, reported by @DaCal90.

<!-- behavior-change: claims_check_number_sign_13177 -->
