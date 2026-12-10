# Preservation artifacts only

This branch is NEVER a PR base. It preserves local planning inputs and test evidence for the next machine.

The enclosing branch starts at bfa0e4d1f4ce3cbb8609d864020ce877bff7e882. Source-relative paths preserve the former /code layout. MANIFEST.json records copied file sizes and hashes. OMITTED.md lists size exclusions. The fixture patch is a historical snapshot; the handoff source contains a later corrected but unexecuted regression. Do not overwrite that source with an older patch.

Combined donor523573536e53599c01364dff31b531e00c80e1a3 is already reachable from origin/vorflux/part7-handoff at f90ae76aaf61516226a47d7534b69b1eafe839a3. No duplicate donor branch was necessary. Chronicle8ba9539e4a5ce6addfde6e4e9aea06e53fc97a71 had no confirmed live origin branch among locally inspectable tips; it is now preserved at vorflux/part7-r3-chronicle-src. Some remote tips were absent locally, so prior global non-reachability was not proven.

No tests or builds run for preservation. No PR opened.
