---
kind: breaking
exception: data-loss
---
GBrain now clears config.managed_clone whenever gbrain sources set-path, managed rebind, sources add --path attach, or sources set-path --clear updates a source path, and refuses to stamp managed_clone on sources add --url --clone-dir paths outside GBrain's managed clones directory ($GBRAIN_HOME/.gbrain/clones/). In addition, clone ownership checks in sync, sources restore, and managed reclone now strictly require canonicalized realpath containment inside $GBRAIN_HOME/.gbrain/clones/ with no symlink escapes, so pre-existing rows carrying managed_clone enabled on a user directory outside the managed clones directory are never deleted or replaced by auto-reclone. Custom --clone-dir checkouts outside $GBRAIN_HOME/.gbrain/clones/ no longer auto-reclone when missing or non-Git; recover them manually or re-add without --clone-dir to restore automatic re-clone recovery (#13013).
