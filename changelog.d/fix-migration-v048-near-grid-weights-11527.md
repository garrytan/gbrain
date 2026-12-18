**Schema step 48 now puts near-grid take weights such as 0.5005 on the 0.05 grid as well.**

### Fixed
- Step 48 rounds `takes.weight` to the 0.05 grid but skipped every weight within 0.001 of a grid point as float noise, so a real near-grid weight such as 0.5005 kept its false precision. Within that tolerance the step now compares the stored REAL with the exact REAL it would write: 0.5005 becomes 0.5, stored grid points such as 0.5 and 0.55 are not rewritten, 0.74 still becomes 0.75, and a second pass rewrites no row (#11527).
