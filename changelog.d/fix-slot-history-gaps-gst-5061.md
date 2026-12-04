**Historical slot queries now keep leadership, role, and deal renewal price matches intact across date prepositions and paraphrases.**

### Fixed
- Stripping a named entity from historical leadership queries such as `Who led Project Heron on August 1, 2025?` now leaves a neutral token during dimension matching instead of collapsing adjacent words into phrasal verbs like `led on`, preventing project lead history from dropping out under distractor facts.
- Unslotted role history now matches present and progressive `works as`, `working as`, and `work as` phrasing while ignoring idiomatic phrases such as `works as expected`, and prevents generic `work` verb stems from promoting unrelated facts on role and employer queries.
- Deal and contract renewal price paraphrases such as `what did I think the Cinder Deal renewed for each year?` now route to pricing history, stem `renewal` with `renewed`, and strip adjacent `deal` kind words on deal pages without firing on renewal dates or multi-year duration clauses.
