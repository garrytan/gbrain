**Personal skill revocation leaves team catalogs alone, and direct share previews name the pack the proposal will use.**

### Fixed
- `gbrain skills personal-source --disable --revoke-source` refuses a team catalog without turning off local follow. Reported by @Masashi-Ono0611 in #11664.
- On a direct brain connection, `gbrain skills share` shows the selected pack in the dry run and confirmation. It uses `--pack` when supplied, the destination's current pack otherwise, and `shared-skills` for a new catalog. Reported by @Masashi-Ono0611 in #11667.
