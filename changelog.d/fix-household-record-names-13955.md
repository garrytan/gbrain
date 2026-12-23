**Household records with titles in any alphabet, or with a dot, are saved under their own name.**

### Fixed
- `household_add` and `gbrain household add` cut a record's page name down to the letters a to z. Every bill with a Russian, Hebrew or Japanese title got the name `record`, so the second one was refused as already recorded (`household_exists`). The letters of every script now stay, as in other page names (#13955).
- A title such as "Dr. Patel checkup" or "U.S. passport" was refused (`slug_hyphen_run`), because its page name got two hyphens in a row. It is now saved as `dr-patel-checkup` or `u-s-passport`.
- A record already saved as `record` keeps that name, so adding the same title again makes a second record. Contributed by @DaCal90.

<!-- behavior-change: household_record_names_13955 -->
