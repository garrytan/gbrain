**Previewing repairs with `gbrain doctor --remediate --dry-run` no longer upgrades your database.**

### Fixed
- A dry run leaves pending migrations and retired workspace markers alone. On an empty database, it no longer creates the brain schema.
