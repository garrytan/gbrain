---
kind: fix
---
gbrain pages move marks a page visibility: private before it moves to a source that people or connections can read who could not read the old one: the new source is federated and the old one is not, the old one belongs to one member (gbrain access member source), or a connection may read only the new one. The brain owner's own connections don't count. If that changes between the preview and the move, the page stays where it is (source_changed). Until now that happened only when the old source was registered with gbrain sources set-private. The preview says who the new readers are (new_readers in --json, marks_private: more_readers per page). To move such a page without the mark, pass --open. Moves between sources with the same readers are unchanged.
