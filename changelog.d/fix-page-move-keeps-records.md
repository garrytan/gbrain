**A page keeps its records when a rename moves it to another page's place.**

Takes with their outcomes and decisions, attached raw data, relationship answers, ratings, identity and version history now move along with the page. This applies to `gbrain repair rename-identity` and to sync on sources whose Git checkout GBrain doesn't manage.

### Fixed
- Every record of a page moves along when the page takes another page's place. If both pages hold the same record it stays one record, and if they differ both are kept.
