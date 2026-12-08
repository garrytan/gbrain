---
kind: add
---
Atom extraction can now use Anthropic's Message Batches API at half the per-token price, with atoms arriving on a later run (usually within an hour, at most a day). It is off until you run gbrain config set cycle.extract_atoms.route batch, needs an Anthropic API key and a native Anthropic extraction model, and sends only pages everyone in the brain can read unless you allow a private source with gbrain batch allow <source> --yes (Anthropic keeps batches up to 29 days; gbrain deletes each one once its answers are stored). gbrain batch status, pickup, cancel and revoke manage it, and gbrain doctor reports batches that need attention as model_batches_stuck.
