**Change an encrypted credential in your editor, and it locks again when you save.**

### Added
- `gbrain custody edit <name>` opens a credential in vim, nano or emacs and encrypts it again on save. The open text is only in memory, and it is deleted when the edit ends, also after a crash or a closed terminal. With `--type` it makes a new one.
- A credential that programs read from an ordinary file is still changed in that file. `edit` opens only its description, and gbrain never writes the file.
- `edit` needs a person at a terminal. An agent pipes a new value into `gbrain custody put` instead.
