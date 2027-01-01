**The 1Password token can come from a secret file of your host.**

### Added
- `gbrain creds 1password connect --token-file /etc/secrets/onepassword-token` takes the token from that file each time and saves none. For a connection that is already there, it checks the file, works with its token once, and only then removes the saved one; every key and the hourly sync go on as before. A missing or wrong file changes no key, and `gbrain creds 1password status` and `gbrain doctor` name it. [Guide](docs/guides/onepassword-sync.md#keep-the-token-in-a-file-of-your-host).
