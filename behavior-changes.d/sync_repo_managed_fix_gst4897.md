---
kind: fix
---
Running gbrain sync --repo <path> on a managed brain now validates <path> before running managed sync instead of ignoring it and failing against default's content directory with a circular Fix: gbrain sync --source default hint. Unregistered paths refuse sync_not_applicable (reason unregistered_repo) with a first-try Fix (gbrain sources add for committed Git repos, or gbrain import for plain folders on a default content brain), paths belonging to another registered source redirect to that source, and gbrain --help and gbrain sync --help now document --source and --repo accurately.
