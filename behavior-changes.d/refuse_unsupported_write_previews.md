---
kind: fix
---
Requests with dry_run set to true now return invalid_params instead of saving changes in household_add, household_mark, household_replace, questions_pin, questions_unpin, mute_notice, ontology_propose, sources_add, onboarding_off and propose_decide. These operations have no preview. If you tried a dry run on an older version, check the stored state before trying again.
