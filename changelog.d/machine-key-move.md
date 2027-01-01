**Encrypted sign-ins can move to a key file of your host without the recovery key.**

### Added
- `gbrain custody machine-key new --machine-key <file>` needs no recovery key when that file is there already and the machine key in use works. Everything is encrypted again for the new key, so an older copy of the disk, with the old key in it, doesn't open what is saved after the move. The recovery key stays the same, and the old key file stays until you delete it.
