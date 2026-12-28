---
kind: default
---
gbrain publish --password now derives encryption keys with 600,000 PBKDF2-SHA256 iterations (version 2 envelope) and generates unbiased random passwords with crypto.randomInt. Previously published 100,000-iteration version 1 pages continue to decrypt normally. Fresh macOS GBrain Helper installs now mint ECDSA P-384 (SHA-384) signing identities via direct PEM import instead of RSA-2048 and legacy PKCS#12, while existing installations keep their current signing identity and macOS permissions unchanged.
