**Password-protected published pages now use 600,000-iteration PBKDF2-SHA256 key derivation and unbiased random passwords, Ubicloud SSH pins hybrid post-quantum key exchange and 256-bit AEAD ciphers, and fresh macOS helper installs mint ECDSA P-384 signing identities without legacy PKCS#12.**

<!-- behavior-change: publish_pbkdf2_600k_gst5005 -->

### Security
- `gbrain publish --password` now encrypts new pages with a version 2 envelope at 600,000 PBKDF2-SHA256 iterations while preserving decryption of legacy 100,000-iteration version 1 payloads, fixes empty-plaintext unlock and form-submit listener ordering in the embedded browser decryptor, and replaces modulo-biased password generation with `crypto.randomInt`.
- `scripts/ubicloud/ubi-runner.sh` now probes local OpenSSH capabilities and pins hybrid post-quantum key exchange (`mlkem768x25519-sha256` and `sntrup761x25519-sha512@openssh.com` as supported by the client) alongside 256-bit AEAD ciphers (`aes256-gcm@openssh.com`, `chacha20-poly1305@openssh.com`).
- `apple/helper/scripts/install.sh` and `apple/helper/scripts/signing-probe.sh` now mint `ECDSA P-384` (`SHA-384`) signing identities imported directly as PEM into the signing keychain (eliminating `RSA-2048` and legacy `RC2`/`3DES`/`SHA-1` PKCS#12 export) and verify the imported certificate's `SHA-256` digest and private key before finalizing minting, leaving already-installed helper identities untouched.
