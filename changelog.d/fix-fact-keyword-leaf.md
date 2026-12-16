**Keyword recall now finds facts by the first word of a name filed in a folder.**

### Fixed
- Searching for `quartz` finds a fact saved under `catalog/quartz-beacon` even when the fact itself never mentions quartz. The folder name alone does not become a new keyword.
- PGLite and Postgres rebuild the fact keyword index once without rewriting facts. Allow space for both indexes during the rebuild and upgrade clients together.
- Reported by [@ArashNasrEsfahani](https://github.com/garrytan/gbrain/issues/11735).
