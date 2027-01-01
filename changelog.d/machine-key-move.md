**Encrypted sign-ins can move to a key file of your host without the recovery key.**

### Added
- `gbrain custody machine-key new --machine-key <file>` needs no recovery key when that file is there already and the machine key in use works. Everything is encrypted again for the new key, so an older copy of the disk, with the old key in it, doesn't open what is saved after the move. The recovery key stays the same, and the old key file stays until you delete it.

### Fixed
- A machine key file of your host that belongs to root, on a read-only mount, also works when GBrain runs as another user.
- After a stopped setup, the note about an unused machine key no longer says that GBrain made the file when you or your host may have put it there.
- `gbrain custody status` and the doctor say that a credential is encrypted and only its backup isn't confirmed, and how to confirm it. Before, that was counted as "not protected", which sounded as if something were readable.
- When the machine key's file is gone and you name the same path for a new one, the refusal now says why: GBrain can't tell a lost key from a disk that isn't there.
