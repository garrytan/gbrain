---
kind: fix
---
gbrain skillify scaffold --dry-run no longer stops with skill_save_dir_unresolved when no skills folder is known, for example in a plain terminal outside an agent. It now lists the files it would write under the placeholder <skills folder>, says how to name a folder, and exits 0; with --json it reports skillsDir: null and a folder_unresolved field. A scaffold that writes files still needs a folder and still exits 2 without one. The first-unit brief from gbrain propose accept and propose_decide also gains a skill field naming the installed skill the listing recommended.
