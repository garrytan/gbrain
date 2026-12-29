---
kind: fix
---
A storage.db_only, db_tracked or keep_db folder in gbrain.yml now covers its pages when its name has a space, an ampersand, an accent or capitals, or is written with ./ or / in front. Before, such a folder protected nothing, and a managed sync deleted its pages when their files left Git. Pages under such a db_only folder are now database-only everywhere, so a save there no longer writes a file for Git. The same folder in both db_tracked and db_only, however each is spelled, is now refused as one listed twice already was. After a sync, gbrain also says when Git does not ignore such a folder, or already has files from it.
