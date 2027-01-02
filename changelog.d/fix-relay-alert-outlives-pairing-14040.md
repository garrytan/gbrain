---
important: data-loss
---
**A child's safety alert now reaches the parent after the device's 30-day token has run out, and `gbrain doctor` says when a device has to be paired again.**

### Fixed
- `gbrain relay` refused everything from a child's device once its token had expired, safety alerts included, and told nobody. The relay now still takes a safety alert from such a device, up to 20 an hour, and hands it to the parent. Everything else is refused until the device gets a new token. A revoked token can't send anything.
- A safety alert that couldn't be handed over was dropped after 7 days. It now stays saved and is tried until the parent's program takes it or the child cancels it. A new alert no longer waits behind older ones that keep failing, and the parent always has 7 days to answer from the moment an alert arrives.
- `gbrain doctor` (`relay_parent_cards`) said all was well. It now warns when a child device's token ends within 7 days and fails once it has ended, until the device uses a new token or the old one is revoked.
- `gbrain relay token list` and `gbrain relay grant list` show `expired` instead of `active`, and `gbrain relay status` counts expired tokens apart.
- The relay guide says how long device tokens and a canary pass last.

### Known limits
- The relay still refuses an alert, and `gbrain doctor` doesn't show it, when the child's devices sent 5,000 messages within a day or the device made more than 60 calls within a minute. The device has to send it again. This was already so.
