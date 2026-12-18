**A federated `think` builds the trajectory of a gathered entity from the source its page came from.**

### Fixed
- Trajectory candidates were resolved in the think's own source only, so an entity whose page was gathered from another source (a federated `wiki`, say) got no trajectory. A candidate taken from a gathered page, or from a page the window dropped, now resolves in that page's source; candidates taken from the question's words resolve as before.
