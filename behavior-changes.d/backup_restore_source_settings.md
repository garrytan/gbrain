---
kind: action
---
gbrain backup restore now keeps the owner_only setting (iMessage and Apple Contacts sources included) and an extract_atoms opt-out on every source it detaches. Earlier releases dropped both, and this release does not repair a brain that was already restored. If this brain was ever restored from a gbrain backup by an earlier release, including one later moved to Postgres, give nobody more access to it until its ownership and permissions have been checked independently.
