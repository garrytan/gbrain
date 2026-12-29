---
kind: fix
---
buildRecencyComponentSql now clamps days_old to zero, so the hyperbolic recency decay stays defined for a page whose effective_date is in the future. Before, such a page made the denominator (halflife + days_old) zero at exactly one halflife out (the whole get_recent_salience query threw division by zero) or negative just short of it (an inflated then negative recency score). A future-dated page now gets the maximum boost, aligning the SQL path with the Rust port's days_old.max(0.0).
