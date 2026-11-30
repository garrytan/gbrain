**A skill marked deprecated drops out of the trigger index however its front matter spells it, as it already did in the resolver.**

### Fixed
- `deprecated: True`, `deprecated: "true"` and `deprecated: true # retired` hid a skill from the resolver's suggestions but left its trigger rows in place, because the trigger index (and check-resolvable, routing-eval and skillpack safe-update, which share its parser) only understood a lowercase `true`. Both now read the flag the same way. A `deprecated: true` line also still counts when another line in the front matter is invalid YAML, in both places.
