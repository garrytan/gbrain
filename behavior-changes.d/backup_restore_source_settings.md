---
kind: action
---
gbrain backup restore now keeps the owner_only setting (iMessage and Apple Contacts sources included) and an extract_atoms opt-out on every source it detaches. Earlier releases dropped both. If this brain was ever restored from a gbrain backup, including one later moved to Postgres, run gbrain sources check-restored on the brain host. It is read-only and prints no page content. If it lists a source that lost a setting, give nobody more access to this brain until its ownership and permissions have been checked independently, preview the repair with gbrain sources repair-restored, apply it with --apply, and run the check again. The repair reconnects nothing and leaves alone anything changed since the restore.
